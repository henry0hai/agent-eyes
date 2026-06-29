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
}

// ---------------------------------------------------------------------------
// SkillManager
// ---------------------------------------------------------------------------

export class SkillManager {
  private skillsDir: string;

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
   */
  findMatchingPattern(url: string): { skill: DomainSkill; pattern: PagePattern } | null {
    const domain = extractDomain(url);
    const skill = this.loadSkill(domain);
    if (!skill) return null;

    const exactMatch = skill.patterns.find((p) =>
      url.includes(p.urlPattern) && p.urlPattern !== domain
    );
    if (exactMatch) return { skill, pattern: exactMatch };

    // Domain-level fallback is only safe at site root.
    let isSiteRoot = false;
    try {
      const u = new URL(url);
      const segments = u.pathname.split("/").filter(Boolean);
      isSiteRoot = segments.length === 0;
    } catch {
      isSiteRoot = false;
    }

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
      // Use first 2 path segments as the pattern, or just the domain
      if (segments.length >= 1) {
        return `${domain}/${segments.slice(0, 2).join("/")}`;
      }
      return domain;
    } catch {
      return domain;
    }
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
        };
      }),
      learnedAt,
      updatedAt,
      lastValidatedAt: skill.lastValidatedAt,
      version: skill.version ?? 1,
      successCount: skill.successCount ?? 0,
      failureCount: skill.failureCount ?? 0,
      notes: skill.notes,
    };
  }
}
