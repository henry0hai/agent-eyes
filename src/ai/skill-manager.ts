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
}

export interface DomainSkill {
  domain: string;
  patterns: PagePattern[];
  learnedAt: string;
  version: number;
  /** Count of successful uses (incremented on each hit) */
  successCount: number;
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
      return JSON.parse(raw) as DomainSkill;
    } catch {
      return null;
    }
  }

  saveSkill(skill: DomainSkill): void {
    const filePath = this.skillPath(skill.domain);
    fs.writeFileSync(filePath, JSON.stringify(skill, null, 2), "utf-8");
  }

  // ---------------------------------------------------------------------------
  // Lookup
  // ---------------------------------------------------------------------------

  /**
   * Find a pattern that matches the given URL within a domain skill.
   * Matching is done by checking if the URL contains the urlPattern substring.
   */
  findMatchingPattern(url: string): { skill: DomainSkill; pattern: PagePattern } | null {
    const domain = extractDomain(url);
    const skill = this.loadSkill(domain);
    if (!skill) return null;

    // Exact path match first, then domain-level fallback
    const exactMatch = skill.patterns.find((p) =>
      url.includes(p.urlPattern) && p.urlPattern !== domain
    );
    const domainFallback = skill.patterns.find((p) => p.urlPattern === domain);

    const pattern = exactMatch ?? domainFallback;
    if (!pattern) return null;

    return { skill, pattern };
  }

  // ---------------------------------------------------------------------------
  // Learn from PageMap
  // ---------------------------------------------------------------------------

  /**
   * Update (or create) a domain skill from a freshly built PageMap.
   */
  learnFromPageMap(pageMap: PageMap, url: string, hints: Record<string, string> = {}): DomainSkill {
    const domain = pageMap.domain;
    const existing = this.loadSkill(domain) ?? {
      domain,
      patterns: [],
      learnedAt: new Date().toISOString(),
      version: 1,
      successCount: 0,
    };

    const urlPattern = this.toUrlPattern(url, domain);

    const newPattern: PagePattern = {
      urlPattern,
      pageType: pageMap.pageType,
      contentSelectors: pageMap.contentSelectors,
      noiseSelectors: pageMap.noiseSelectors,
      extractionHints: hints,
    };

    // Replace existing pattern for same urlPattern, or append
    const idx = existing.patterns.findIndex((p) => p.urlPattern === urlPattern);
    if (idx >= 0) {
      existing.patterns[idx] = newPattern;
    } else {
      existing.patterns.push(newPattern);
    }

    existing.learnedAt = new Date().toISOString();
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
}
