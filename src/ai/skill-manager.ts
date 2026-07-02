/**
 * SkillManager — persists and retrieves learned page patterns as JSON skill files.
 *
 * Skills are stored in ./agent-skills/<domain>.json (project-local).
 * No auto-expiry: skills persist until manually refreshed via the skill CLI.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { extractDomain, type PageMap } from "./page-analyzer.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PagePattern {
  /** URL glob/regex pattern, e.g. "vnexpress.net/tin-tuc-24h" */
  urlPattern: string;
  pageType: string;
  /** CSS selectors to extract main content */
  contentSelectors: string[];
  /** CSS selectors to remove as noise */
  noiseSelectors: string[];
  /** Field → CSS selector for structured data extraction */
  extractionHints: Record<string, string>;
  /** When this pattern was first learned */
  learnedAt?: string;
  /** Last time this pattern was refreshed */
  updatedAt?: string;
  /** Pattern-level success counter */
  successCount?: number;
  /** Pattern-level failure counter */
  failureCount?: number;
  /** Last time this pattern was validated successfully */
  lastValidatedAt?: string;
  /** Last time this pattern failed to extract content */
  lastFailedAt?: string;
  /** Quality score (0-1) — rolling average of evaluation scores. Default 0.5. */
  qualityScore?: number;
  /** Regex patterns of known junk URLs on this page (e.g. "^https?://example\.com/spotlight(/|$)") */
  junkUrlPatterns?: string[];
  /** Regex patterns of known article URLs on this page. */
  articleUrlPatterns?: string[];
  /** Deep-link shortcuts for common SPA workflows (e.g. direct to booking page). */
  deepLinkHints?: Array<{
    matchKeywords: string[];
    targetUrl: string;
    description: string;
  }>;
  /** Known interactive widget selectors for SPA navigation (e.g. dateTab, cinemaTab). */
  widgetSelectors?: Record<string, string>;
  /** AJAX endpoints fired on interactions (for monitoring network events). */
  ajaxEndpoints?: Array<{
    urlPattern: string;
    method: "GET" | "POST" | "PUT" | "DELETE";
    description: string;
  }>;
}

export interface DomainSkill {
  domain: string;
  patterns: PagePattern[];
  learnedAt: string;
  updatedAt?: string;
  lastValidatedAt?: string;
  version: number;
  /** Count of successful uses (incremented on each hit) */
  successCount: number;
  /** Count of failed uses (for stale detection) */
  failureCount?: number;
  /** Metadata for display */
  notes?: string;
  /** Domain-level junk URL patterns (learned from failed runs) */
  junkUrlPatterns?: string[];
  /** Domain-level article URL patterns (learned from successful runs) */
  articleUrlPatterns?: string[];
  /** Domain-level hard-reject URL patterns for news collection */
  hardRejectNewsUrlPatterns?: string[];
}

// ---------------------------------------------------------------------------
// SkillManager
// ---------------------------------------------------------------------------

export class SkillManager {
  private skillsDir: string;
  private readonly globalSkillDomain = "_global";

  constructor(skillsDir?: string) {
    const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
    this.skillsDir = skillsDir ?? path.join(repoRoot, "agent-skills");
    if (!fs.existsSync(this.skillsDir)) {
      fs.mkdirSync(this.skillsDir, { recursive: true });
    }
  }

  private skillPath(domain: string): string {
    const safeName = domain.replace(/[^a-z0-9.-]/gi, "_");
    return path.join(this.skillsDir, `${safeName}.json`);
  }

  private mergeUnique(values: Array<string[] | undefined>): string[] {
    return Array.from(new Set(values.flatMap((arr) => arr ?? []).filter(Boolean)));
  }

  private loadGlobalSkill(): DomainSkill | null {
    const filePath = this.skillPath(this.globalSkillDomain);
    if (!fs.existsSync(filePath)) return null;
    try {
      const raw = fs.readFileSync(filePath, "utf-8");
      return this.normalizeSkill(JSON.parse(raw) as DomainSkill);
    } catch {
      return null;
    }
  }

  /**
   * Merge global skill config (agent-skills/_global.json) into a domain skill.
   * If no domain skill exists but global config exists, returns a lightweight
   * synthetic skill object so runtime filters can still use global patterns.
   */
  withGlobalConfig(domain: string, skill: DomainSkill | null): DomainSkill | null {
    const globalSkill = this.loadGlobalSkill();
    if (!globalSkill) return skill;

    const mergedHardReject = this.mergeUnique([
      globalSkill.hardRejectNewsUrlPatterns,
      skill?.hardRejectNewsUrlPatterns,
    ]);
    const mergedJunk = this.mergeUnique([
      globalSkill.junkUrlPatterns,
      skill?.junkUrlPatterns,
    ]);
    const mergedArticle = this.mergeUnique([
      globalSkill.articleUrlPatterns,
      skill?.articleUrlPatterns,
    ]);

    if (skill) {
      return {
        ...skill,
        hardRejectNewsUrlPatterns: mergedHardReject,
        junkUrlPatterns: mergedJunk,
        articleUrlPatterns: mergedArticle,
      };
    }

    if (mergedHardReject.length === 0 && mergedJunk.length === 0 && mergedArticle.length === 0) {
      return null;
    }

    const now = new Date().toISOString();
    return {
      domain,
      patterns: [],
      learnedAt: now,
      updatedAt: now,
      version: 1,
      successCount: 0,
      failureCount: 0,
      hardRejectNewsUrlPatterns: mergedHardReject,
      junkUrlPatterns: mergedJunk,
      articleUrlPatterns: mergedArticle,
      notes: "Synthetic runtime skill from global defaults",
    };
  }

  // ---------------------------------------------------------------------------
  // Load / Save
  // ---------------------------------------------------------------------------

  loadSkill(domain: string): DomainSkill | null {
    const filePath = this.skillPath(domain);
    if (!fs.existsSync(filePath)) return null;
    try {
      const raw = fs.readFileSync(filePath, "utf-8");
      return this.normalizeSkill(JSON.parse(raw) as DomainSkill);
    } catch {
      return null;
    }
  }

  saveSkill(skill: DomainSkill): void {
    const filePath = this.skillPath(skill.domain);
    fs.writeFileSync(filePath, JSON.stringify(this.normalizeSkill(skill), null, 2), "utf-8");
  }

  // ---------------------------------------------------------------------------
  // Lookup
  // ---------------------------------------------------------------------------

  /**
   * Find a pattern that matches the given URL within a domain skill.
   *
   * Matching rules:
   * 1. Prefer an exact substring match against a non-domain-only pattern
   *    (e.g. "cgv.vn/default/minions-monsters.html").
   * 2. Otherwise allow the bare-domain pattern ONLY when the URL is at the
   *    site root (path is "/" or empty). This prevents a homepage-learned
   *    skill from being incorrectly applied to deep pages like
   *    /en/cinox/site/<slug> or /<lang>/booking/* where the DOM is totally
   *    different — which previously caused the agent to extract junk and
   *    loop on analyze_page calls.
   * 3. Tie-break multiple matches by qualityScore (descending).
   */
  findMatchingPattern(url: string): { skill: DomainSkill; pattern: PagePattern } | null {
    const domain = extractDomain(url);
    const skill = this.loadSkill(domain);
    if (!skill) return null;

    let cleanUrl = url.replace(/#.*$/, "").replace(/\?.*$/, "");
    let parsed: URL;
    try {
      parsed = new URL(cleanUrl);
    } catch {
      return null;
    }
    
    const hostAndPath = `${parsed.hostname.replace(/^www\./i, "")}${parsed.pathname}`.replace(/\/$/, "");

    // 1. Strict match: pattern converted to regex with segment-level matching
    const strictMatches = skill.patterns.filter((p) => {
      if (p.urlPattern === domain) return false;
      const escapedPattern = this.escapeRegex(p.urlPattern).replace(/\\\*/g, "[^/]+");
      const re = new RegExp(`^${escapedPattern}/?$`, "i");
      return re.test(hostAndPath);
    });

    if (strictMatches.length > 0) {
      strictMatches.sort((a, b) => {
        const lenDiff = b.urlPattern.length - a.urlPattern.length;
        if (lenDiff !== 0) return lenDiff;
        return (b.qualityScore ?? 0.5) - (a.qualityScore ?? 0.5);
      });
      return { skill, pattern: strictMatches[0] };
    }

    // 2. Fallback: substring match (for backward compatibility with legacy patterns)
    const exactMatches = skill.patterns.filter(
      (p) => url.includes(p.urlPattern) && p.urlPattern !== domain
    );
    if (exactMatches.length > 0) {
      exactMatches.sort((a, b) => (b.qualityScore ?? 0.5) - (a.qualityScore ?? 0.5));
      return { skill, pattern: exactMatches[0] };
    }

    // 3. Domain fallback at site root
    let isSiteRoot = false;
    const segments = parsed.pathname.split("/").filter(Boolean);
    isSiteRoot = segments.length === 0;

    if (!isSiteRoot) return null;

    const domainFallback = skill.patterns.find((p) => p.urlPattern === domain);
    return domainFallback ? { skill, pattern: domainFallback } : null;
  }

  // ---------------------------------------------------------------------------
  // Learn from PageMap
  // ---------------------------------------------------------------------------

  /**
   * Update (or create) a domain skill from a freshly built PageMap.
   */
  learnFromPageMap(pageMap: PageMap, url: string, hints: Record<string, string> = {}): DomainSkill {
    const now = new Date().toISOString();
    const domain = pageMap.domain;
    const existing = this.loadSkill(domain) ?? {
      domain,
      patterns: [],
      learnedAt: now,
      version: 1,
      successCount: 0,
      failureCount: 0,
      updatedAt: now,
    };

    const urlPattern = this.toUrlPattern(url, domain);

    const newPattern: PagePattern = {
      urlPattern,
      pageType: pageMap.pageType,
      contentSelectors: pageMap.contentSelectors,
      noiseSelectors: pageMap.noiseSelectors,
      extractionHints: hints,
      learnedAt: now,
      updatedAt: now,
      successCount: 0,
      failureCount: 0,
    };

    // Replace existing pattern for same urlPattern, or append
    const idx = existing.patterns.findIndex((p) => p.urlPattern === urlPattern);
    if (idx >= 0) {
      existing.patterns[idx] = {
        ...existing.patterns[idx],
        ...newPattern,
        learnedAt: existing.patterns[idx].learnedAt ?? now,
      };
    } else {
      existing.patterns.push(newPattern);
    }

    existing.learnedAt = now;
    existing.updatedAt = now;
    existing.version = (existing.version ?? 0) + 1;

    this.saveSkill(existing);
    return existing;
  }

  // ---------------------------------------------------------------------------
  // Success tracking
  // ---------------------------------------------------------------------------

  incrementSuccess(domain: string): void {
    const skill = this.loadSkill(domain);
    if (!skill) return;
    skill.successCount = (skill.successCount ?? 0) + 1;
    skill.lastValidatedAt = new Date().toISOString();
    skill.updatedAt = new Date().toISOString();
    this.saveSkill(skill);
  }

  recordPatternSuccess(domain: string, urlPattern: string): void {
    const skill = this.loadSkill(domain);
    if (!skill) return;
    const pattern = skill.patterns.find((p) => p.urlPattern === urlPattern);
    if (!pattern) return;

    const now = new Date().toISOString();
    skill.successCount = (skill.successCount ?? 0) + 1;
    skill.lastValidatedAt = now;
    skill.updatedAt = now;

    pattern.successCount = (pattern.successCount ?? 0) + 1;
    pattern.lastValidatedAt = now;
    pattern.updatedAt = now;

    this.saveSkill(skill);
  }

  recordPatternFailure(domain: string, urlPattern: string): void {
    const skill = this.loadSkill(domain);
    if (!skill) return;
    const pattern = skill.patterns.find((p) => p.urlPattern === urlPattern);
    if (!pattern) return;

    const now = new Date().toISOString();
    skill.failureCount = (skill.failureCount ?? 0) + 1;
    skill.updatedAt = now;

    pattern.failureCount = (pattern.failureCount ?? 0) + 1;
    pattern.lastFailedAt = now;
    pattern.updatedAt = now;

    this.saveSkill(skill);
  }

  // ---------------------------------------------------------------------------
  // Quality scoring (EMA-based)
  // ---------------------------------------------------------------------------

  /**
   * Update pattern quality score using exponential moving average.
   * @param domain Domain name
   * @param urlPattern The specific URL pattern to update
   * @param score Evaluation score (0-1)
   * @param alpha EMA smoothing factor (default 0.3)
   */
  updatePatternQualityScore(domain: string, urlPattern: string, score: number, alpha: number = 0.3): void {
    const skill = this.loadSkill(domain);
    if (!skill) return;
    const pattern = skill.patterns.find((p) => p.urlPattern === urlPattern);
    if (!pattern) return;

    const clampedScore = Math.max(0, Math.min(1, score));
    const oldScore = pattern.qualityScore ?? 0.5;
    const newScore = alpha * clampedScore + (1 - alpha) * oldScore;

    pattern.qualityScore = newScore;
    pattern.updatedAt = new Date().toISOString();

    this.saveSkill(skill);
  }

  /**
   * Add a junk URL pattern to the domain skill.
   * Deduplicates if the pattern already exists.
   * @param domain Domain name
   * @param pattern Regex pattern string (e.g. "^https?://example\.com/spotlight(/|$)")
   */
  addJunkUrlPattern(domain: string, pattern: string): void {
    const skill = this.loadSkill(domain) ?? {
      domain,
      patterns: [],
      learnedAt: new Date().toISOString(),
      version: 1,
      successCount: 0,
      failureCount: 0,
      updatedAt: new Date().toISOString(),
    };

    if (!skill.junkUrlPatterns) {
      skill.junkUrlPatterns = [];
    }

    // Deduplicate
    if (!skill.junkUrlPatterns.includes(pattern)) {
      skill.junkUrlPatterns.push(pattern);
      skill.updatedAt = new Date().toISOString();
      this.saveSkill(skill);
    }
  }

  addArticleUrlPattern(domain: string, pattern: string): void {
    const skill = this.loadSkill(domain) ?? {
      domain,
      patterns: [],
      learnedAt: new Date().toISOString(),
      version: 1,
      successCount: 0,
      failureCount: 0,
      updatedAt: new Date().toISOString(),
    };

    if (!skill.articleUrlPatterns) {
      skill.articleUrlPatterns = [];
    }

    if (!skill.articleUrlPatterns.includes(pattern)) {
      skill.articleUrlPatterns.push(pattern);
      skill.updatedAt = new Date().toISOString();
      this.saveSkill(skill);
    }
  }

  recordRunUrlOutcomes(
    domain: string,
    input: { successfulUrls?: string[]; junkUrls?: string[] },
  ): { articlePatternsAdded: number; junkPatternsAdded: number } {
    const successfulUrls = Array.from(new Set((input.successfulUrls ?? []).filter(Boolean)));
    const junkUrls = Array.from(new Set((input.junkUrls ?? []).filter(Boolean)));

    let articlePatternsAdded = 0;
    let junkPatternsAdded = 0;

    for (const url of successfulUrls) {
      const pattern = this.inferArticleUrlPattern(url, domain);
      if (!pattern) continue;
      const before = this.loadSkill(domain)?.articleUrlPatterns?.length ?? 0;
      this.addArticleUrlPattern(domain, pattern);
      const after = this.loadSkill(domain)?.articleUrlPatterns?.length ?? 0;
      if (after > before) articlePatternsAdded += after - before;
    }

    for (const url of junkUrls) {
      const pattern = this.inferJunkUrlPattern(url, domain);
      if (!pattern) continue;
      const before = this.loadSkill(domain)?.junkUrlPatterns?.length ?? 0;
      this.addJunkUrlPattern(domain, pattern);
      const after = this.loadSkill(domain)?.junkUrlPatterns?.length ?? 0;
      if (after > before) junkPatternsAdded += after - before;
    }

    return { articlePatternsAdded, junkPatternsAdded };
  }

  /**
   * Check if a URL matches any junk pattern in the domain skill.
   * @param domain Domain name
   * @param url URL to check
   * @returns true if the URL matches a known junk pattern
   */
  isJunkUrl(domain: string, url: string): boolean {
    const skill = this.loadSkill(domain);
    if (!skill || !skill.junkUrlPatterns || skill.junkUrlPatterns.length === 0) {
      return false;
    }

    for (const pattern of skill.junkUrlPatterns) {
      try {
        const re = new RegExp(pattern, "i");
        if (re.test(url)) {
          return true;
        }
      } catch {
        // Ignore invalid regex patterns
      }
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // CLI helpers
  // ---------------------------------------------------------------------------

  listSkills(): DomainSkill[] {
    if (!fs.existsSync(this.skillsDir)) return [];
    return fs
      .readdirSync(this.skillsDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        try {
          const raw = fs.readFileSync(path.join(this.skillsDir, f), "utf-8");
          return JSON.parse(raw) as DomainSkill;
        } catch {
          return null;
        }
      })
      .filter(Boolean) as DomainSkill[];
  }

  deleteSkill(domain: string): boolean {
    const filePath = this.skillPath(domain);
    if (!fs.existsSync(filePath)) return false;
    fs.unlinkSync(filePath);
    return true;
  }

  showSkill(domain: string): DomainSkill | null {
    return this.loadSkill(domain);
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private toUrlPattern(url: string, domain: string): string {
    try {
      const u = new URL(url);
      const segments = u.pathname.split("/").filter(Boolean);
      if (segments.length === 0) return domain;

      // Map segments to detect dynamic ones
      const mapped = segments.map((seg, idx) => {
        const isLast = idx === segments.length - 1;
        const hasDigits = /\d/.test(seg);
        const hasHyphens = /-/.test(seg);
        const isHtml = /\.html?$/i.test(seg);

        if (isLast && segments.length >= 3 && (hasDigits || hasHyphens || isHtml)) {
          return "*";
        }
        return seg;
      });

      // Keep up to 4 segments in pattern to prevent excessive path nesting
      const sliceLimit = mapped.includes("*") ? Math.min(mapped.indexOf("*") + 1, 4) : 3;
      const sliced = mapped.slice(0, sliceLimit);

      return `${domain}/${sliced.join("/")}`;
    } catch {
      return domain;
    }
  }

  private inferArticleUrlPattern(url: string, domain: string): string | null {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }

    const hostname = parsed.hostname.replace(/^www\./i, "");
    if (hostname !== domain && !hostname.endsWith(`.${domain}`)) {
      return null;
    }

    const hostPattern = `(?:www\\.)?${this.escapeRegex(domain)}`;
    const path = parsed.pathname;
    const segments = path.split("/").filter(Boolean);
    if (segments.length === 0) return null;

    if (/\/(19|20)\d{2}\/\d{1,2}\//.test(path)) {
      return `^https?://${hostPattern}/(?:19|20)\\d{2}/\\d{1,2}/[a-z0-9\\-./]+$`;
    }

    const lastSegment = segments[segments.length - 1];
    const prefixPattern = segments.length > 1
      ? `${segments.slice(0, -1).map(() => "[a-z0-9\\-]+").join("/")}/`
      : "";

    if (/^[a-z0-9\-]{8,}-\d{4,}\.(?:html?|htm)$/i.test(lastSegment)) {
      return `^https?://${hostPattern}/${prefixPattern}[a-z0-9\\-]{8,}-\\d{4,}\\.(?:html?|htm)$`;
    }

    if (/\d{4,}\.(?:html?|htm)$/i.test(lastSegment)) {
      return `^https?://${hostPattern}/${prefixPattern}[a-z0-9\\-]*\\d{4,}[a-z0-9\\-]*\\.(?:html?|htm)$`;
    }

    if (/^\d{5,}$/.test(lastSegment)) {
      return `^https?://${hostPattern}/${prefixPattern}\\d{5,}(?:/)?$`;
    }

    return null;
  }

  private inferJunkUrlPattern(url: string, domain: string): string | null {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }

    const hostname = parsed.hostname.replace(/^www\./i, "");
    if (hostname !== domain && !hostname.endsWith(`.${domain}`)) {
      return null;
    }

    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length === 0) return null;

    const hostPattern = `(?:www\\.)?${this.escapeRegex(domain)}`;
    if (segments.length === 1 && !/\d{4,}/.test(segments[0])) {
      return `^https?://${hostPattern}/${this.escapeRegex(segments[0])}(?:/|$)`;
    }

    if (/\.html?$/i.test(parsed.pathname) && !/\d{4,}/.test(parsed.pathname)) {
      return `^https?://${hostPattern}${this.escapeRegex(parsed.pathname)}$`;
    }

    return null;
  }

  private escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  private normalizeSkill(skill: DomainSkill): DomainSkill {
    const now = new Date().toISOString();
    const learnedAt = skill.learnedAt ?? now;
    const updatedAt = skill.updatedAt ?? learnedAt;

    return {
      domain: skill.domain,
      patterns: (skill.patterns ?? []).map((pattern) => {
        const patternLearnedAt = pattern.learnedAt ?? learnedAt;
        return {
          ...pattern,
          learnedAt: patternLearnedAt,
          updatedAt: pattern.updatedAt ?? patternLearnedAt,
          successCount: pattern.successCount ?? 0,
          failureCount: pattern.failureCount ?? 0,
          qualityScore: pattern.qualityScore ?? 0.5,
          junkUrlPatterns: pattern.junkUrlPatterns ?? [],
          articleUrlPatterns: pattern.articleUrlPatterns ?? [],
        };
      }),
      learnedAt,
      updatedAt,
      lastValidatedAt: skill.lastValidatedAt,
      version: skill.version ?? 1,
      successCount: skill.successCount ?? 0,
      failureCount: skill.failureCount ?? 0,
      notes: skill.notes,
      junkUrlPatterns: skill.junkUrlPatterns ?? [],
      articleUrlPatterns: skill.articleUrlPatterns ?? [],
      hardRejectNewsUrlPatterns: skill.hardRejectNewsUrlPatterns ?? [],
    };
  }
}
