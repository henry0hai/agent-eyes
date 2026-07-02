import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PageMap } from "../../src/ai/page-analyzer.js";
import { SkillManager, type DomainSkill } from "../../src/ai/skill-manager.js";

const tempDirs: string[] = [];

function createTempSkillsDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-eyes-skill-manager-"));
  tempDirs.push(dir);
  return dir;
}

function createPageMap(url: string): PageMap {
  return {
    url,
    domain: "example.com",
    title: "Example",
    pageType: "news-feed",
    sections: [],
    contentSelectors: ["article", ".headline"],
    noiseSelectors: ["nav", "footer"],
    overallSummary: "Example page",
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("SkillManager", () => {
  it("tracks pattern success/failure metrics", () => {
    const skillsDir = createTempSkillsDir();
    const manager = new SkillManager(skillsDir);
    const pageMap = createPageMap("https://example.com/news");

    const learned = manager.learnFromPageMap(pageMap, pageMap.url);
    const pattern = learned.patterns[0];

    manager.recordPatternFailure("example.com", pattern.urlPattern);
    manager.recordPatternSuccess("example.com", pattern.urlPattern);

    const loaded = manager.loadSkill("example.com");
    expect(loaded).not.toBeNull();
    expect(loaded?.failureCount).toBeGreaterThanOrEqual(1);
    expect(loaded?.successCount).toBeGreaterThanOrEqual(1);
    expect(loaded?.updatedAt).toBeDefined();

    const refreshedPattern = loaded?.patterns.find((p) => p.urlPattern === pattern.urlPattern);
    expect(refreshedPattern?.failureCount).toBeGreaterThanOrEqual(1);
    expect(refreshedPattern?.successCount).toBeGreaterThanOrEqual(1);
    expect(refreshedPattern?.lastFailedAt).toBeDefined();
    expect(refreshedPattern?.lastValidatedAt).toBeDefined();
  });

  it("loads legacy skill files with backward-compatible defaults", () => {
    const skillsDir = createTempSkillsDir();
    const legacySkill: DomainSkill = {
      domain: "example.com",
      patterns: [
        {
          urlPattern: "example.com/news",
          pageType: "news-feed",
          contentSelectors: ["article"],
          noiseSelectors: ["nav"],
          extractionHints: {},
        },
      ],
      learnedAt: "2026-01-01T00:00:00.000Z",
      version: 1,
      successCount: 0,
    };

    fs.writeFileSync(
      path.join(skillsDir, "example.com.json"),
      JSON.stringify(legacySkill, null, 2),
      "utf-8",
    );

    const manager = new SkillManager(skillsDir);
    const loaded = manager.loadSkill("example.com");

    expect(loaded).not.toBeNull();
    expect(loaded?.failureCount).toBe(0);
    expect(loaded?.updatedAt).toBeDefined();
    expect(loaded?.patterns[0].failureCount).toBe(0);
    expect(loaded?.patterns[0].successCount).toBe(0);
    expect(loaded?.patterns[0].learnedAt).toBeDefined();
  });

  it("merges _global hard-reject rules into an existing domain skill", () => {
    const skillsDir = createTempSkillsDir();
    const manager = new SkillManager(skillsDir);

    const globalSkill: DomainSkill = {
      domain: "_global",
      patterns: [],
      learnedAt: "2026-01-01T00:00:00.000Z",
      version: 1,
      successCount: 0,
      hardRejectNewsUrlPatterns: [
        "(^|\\.)podcast\\.",
        "\\/(podcast|video)(\\/|$)",
      ],
    };
    fs.writeFileSync(path.join(skillsDir, "_global.json"), JSON.stringify(globalSkill, null, 2), "utf-8");

    manager.learnFromPageMap(createPageMap("https://example.com/news"), "https://example.com/news");
    manager.addJunkUrlPattern("example.com", "^https?://example\\.com/spotlight(/|$)");

    const merged = manager.withGlobalConfig("example.com", manager.loadSkill("example.com"));
    expect(merged).not.toBeNull();
    expect(merged?.hardRejectNewsUrlPatterns).toContain("(^|\\.)podcast\\.");
    expect(merged?.junkUrlPatterns).toContain("^https?://example\\.com/spotlight(/|$)");
  });

  it("provides synthetic runtime skill from _global when domain skill is missing", () => {
    const skillsDir = createTempSkillsDir();
    const manager = new SkillManager(skillsDir);

    const globalSkill: DomainSkill = {
      domain: "_global",
      patterns: [],
      learnedAt: "2026-01-01T00:00:00.000Z",
      version: 1,
      successCount: 0,
      hardRejectNewsUrlPatterns: ["\\/(podcast|video)(\\/|$)"],
    };
    fs.writeFileSync(path.join(skillsDir, "_global.json"), JSON.stringify(globalSkill, null, 2), "utf-8");

    const merged = manager.withGlobalConfig("unknown.com", manager.loadSkill("unknown.com"));
    expect(merged).not.toBeNull();
    expect(merged?.domain).toBe("unknown.com");
    expect(merged?.patterns).toHaveLength(0);
    expect(merged?.hardRejectNewsUrlPatterns).toContain("\\/(podcast|video)(\\/|$)");
  });
});
