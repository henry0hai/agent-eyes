/**
 * SkillManager.findMatchingPattern — URL-path-aware matching.
 *
 * Regression: previously a bare-domain pattern (learned on the homepage)
 * was returned as a fallback for ANY URL on the domain, causing wrong
 * selectors to be applied to deep pages and triggering analyze loops.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SkillManager, type DomainSkill } from "../../src/ai/skill-manager.js";

function writeSkill(dir: string, skill: DomainSkill): void {
  const file = path.join(dir, `${skill.domain}.json`);
  fs.writeFileSync(file, JSON.stringify(skill, null, 2), "utf-8");
}

describe("SkillManager.findMatchingPattern", () => {
  let tmpDir: string;
  let manager: SkillManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-test-"));
    manager = new SkillManager(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns domain-only pattern for site root URLs", () => {
    writeSkill(tmpDir, {
      domain: "cgv.vn",
      patterns: [
        {
          urlPattern: "cgv.vn",
          pageType: "other",
          contentSelectors: ["li.poster-film"],
          noiseSelectors: [],
          extractionHints: {},
        },
      ],
      learnedAt: new Date().toISOString(),
      version: 1,
      successCount: 0,
    });

    const matchRoot = manager.findMatchingPattern("https://www.cgv.vn/");
    expect(matchRoot?.pattern.contentSelectors).toEqual(["li.poster-film"]);
  });

  it("does NOT fall back to the bare-domain pattern for deep pages", () => {
    writeSkill(tmpDir, {
      domain: "cgv.vn",
      patterns: [
        {
          urlPattern: "cgv.vn",
          pageType: "other",
          contentSelectors: ["li.poster-film"],
          noiseSelectors: [],
          extractionHints: {},
        },
      ],
      learnedAt: new Date().toISOString(),
      version: 1,
      successCount: 0,
    });

    const deep = manager.findMatchingPattern(
      "https://www.cgv.vn/en/cinox/site/cgv-celadon-tan-phu",
    );
    expect(deep).toBeNull();
  });

  it("returns exact substring match before considering domain fallback", () => {
    writeSkill(tmpDir, {
      domain: "cgv.vn",
      patterns: [
        {
          urlPattern: "cgv.vn",
          pageType: "other",
          contentSelectors: ["li.poster-film"],
          noiseSelectors: [],
          extractionHints: {},
        },
        {
          urlPattern: "cgv.vn/default/minions-monsters.html",
          pageType: "article",
          contentSelectors: ["div.product-view"],
          noiseSelectors: [],
          extractionHints: {},
        },
      ],
      learnedAt: new Date().toISOString(),
      version: 1,
      successCount: 0,
    });

    const exact = manager.findMatchingPattern(
      "https://www.cgv.vn/default/minions-monsters.html",
    );
    expect(exact?.pattern.contentSelectors).toEqual(["div.product-view"]);
  });

  it("returns null when no pattern exists for the domain", () => {
    const noSkill = manager.findMatchingPattern("https://novel-site.test/some/path");
    expect(noSkill).toBeNull();
  });
});
