/**
 * Tests for SkillManager quality scoring and junk URL pattern updates
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SkillManager } from "../../src/ai/skill-manager.js";

const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const testSkillsDir = path.join(repoRoot, "test-skills-temp");

describe("SkillManager Quality Scoring", () => {
  let skillManager: SkillManager;

  beforeEach(() => {
    if (!fs.existsSync(testSkillsDir)) {
      fs.mkdirSync(testSkillsDir, { recursive: true });
    }
    skillManager = new SkillManager(testSkillsDir);
  });

  afterEach(() => {
    if (fs.existsSync(testSkillsDir)) {
      fs.rmSync(testSkillsDir, { recursive: true });
    }
  });

  it("should update pattern quality score with EMA", () => {
    // Create a domain skill with a pattern
    const skill = skillManager.learnFromPageMap(
      {
        domain: "example.com",
        pageType: "news",
        contentSelectors: [".article"],
        noiseSelectors: [".ads"],
        extractionHints: {},
      },
      "https://example.com/news"
    );

    // Initial quality should be 0.5 (default)
    let pattern = skill.patterns[0];
    expect(pattern.qualityScore ?? 0.5).toBe(0.5);

    // Update to 0.8
    skillManager.updatePatternQualityScore("example.com", "example.com/news", 0.8);
    const updated = skillManager.loadSkill("example.com");
    pattern = updated!.patterns[0];
    expect(pattern.qualityScore).toBeCloseTo(0.5 + 0.3 * (0.8 - 0.5), 2); // EMA formula

    // Update again to 0.9
    skillManager.updatePatternQualityScore("example.com", "example.com/news", 0.9);
    const updated2 = skillManager.loadSkill("example.com");
    pattern = updated2!.patterns[0];
    const prevScore = 0.5 + 0.3 * (0.8 - 0.5);
    const newScore = 0.3 * 0.9 + 0.7 * prevScore;
    expect(pattern.qualityScore).toBeCloseTo(newScore, 2);
  });

  it("should add junk URL patterns to skill", () => {
    skillManager.learnFromPageMap(
      {
        domain: "vnexpress.net",
        pageType: "news",
        contentSelectors: [".article"],
        noiseSelectors: [],
        extractionHints: {},
      },
      "https://vnexpress.net/"
    );

    // Add junk patterns
    skillManager.addJunkUrlPattern("vnexpress.net", "^https?://vnexpress\\.net/spotlight(/|$)");
    skillManager.addJunkUrlPattern("vnexpress.net", "^https?://vnexpress\\.net/infographics(/|$)");

    const skill = skillManager.loadSkill("vnexpress.net");
    expect(skill?.junkUrlPatterns?.length).toBe(2);
  });

  it("should deduplicate junk URL patterns", () => {
    skillManager.learnFromPageMap(
      {
        domain: "example.com",
        pageType: "news",
        contentSelectors: [".article"],
        noiseSelectors: [],
        extractionHints: {},
      },
      "https://example.com/"
    );

    const pattern = "^https?://example\\.com/ads(/|$)";

    skillManager.addJunkUrlPattern("example.com", pattern);
    skillManager.addJunkUrlPattern("example.com", pattern); // Add again
    skillManager.addJunkUrlPattern("example.com", pattern); // Add again

    const skill = skillManager.loadSkill("example.com");
    expect(skill?.junkUrlPatterns?.length).toBe(1);
  });

  it("should detect junk URLs via isJunkUrl", () => {
    skillManager.learnFromPageMap(
      {
        domain: "vnexpress.net",
        pageType: "news",
        contentSelectors: [".article"],
        noiseSelectors: [],
        extractionHints: {},
      },
      "https://vnexpress.net/"
    );

    skillManager.addJunkUrlPattern("vnexpress.net", "^https?://vnexpress\\.net/spotlight(/|$)");

    expect(skillManager.isJunkUrl("vnexpress.net", "https://vnexpress.net/spotlight")).toBe(true);
    expect(skillManager.isJunkUrl("vnexpress.net", "https://vnexpress.net/spotlight/")).toBe(true);
    expect(skillManager.isJunkUrl("vnexpress.net", "https://vnexpress.net/news-12345.html")).toBe(false);
  });

  it("should return false for domains without junk patterns", () => {
    expect(skillManager.isJunkUrl("unknown.com", "https://unknown.com/anything")).toBe(false);
  });

  it("should learn reusable article and junk URL patterns from run outcomes", () => {
    skillManager.learnFromPageMap(
      {
        domain: "tuoitre.vn",
        pageType: "news",
        contentSelectors: [".article"],
        noiseSelectors: [],
        extractionHints: {},
      },
      "https://tuoitre.vn/"
    );

    const learned = skillManager.recordRunUrlOutcomes("tuoitre.vn", {
      successfulUrls: [
        "https://tuoitre.vn/the-gioi/ban-tin-sang-1234567.htm",
        "https://tuoitre.vn/the-thao/tran-dau-noi-bat-2345678.htm",
      ],
      junkUrls: ["https://tuoitre.vn/spotlight"],
    });

    expect(learned.articlePatternsAdded).toBeGreaterThan(0);
    expect(learned.junkPatternsAdded).toBeGreaterThan(0);

    const skill = skillManager.loadSkill("tuoitre.vn");
    expect(skill?.articleUrlPatterns?.some((pattern) =>
      new RegExp(pattern, "i").test("https://tuoitre.vn/giao-duc/bai-viet-moi-3456789.htm")
    )).toBe(true);
    expect(skill?.junkUrlPatterns?.some((pattern) =>
      new RegExp(pattern, "i").test("https://tuoitre.vn/spotlight/")
    )).toBe(true);
  });

  it("should deduplicate inferred article URL patterns", () => {
    skillManager.learnFromPageMap(
      {
        domain: "example.com",
        pageType: "news",
        contentSelectors: [".article"],
        noiseSelectors: [],
        extractionHints: {},
      },
      "https://example.com/"
    );

    skillManager.recordRunUrlOutcomes("example.com", {
      successfulUrls: [
        "https://example.com/news/story-title-1234567.html",
        "https://example.com/world/another-story-7654321.html",
      ],
    });
    skillManager.recordRunUrlOutcomes("example.com", {
      successfulUrls: ["https://example.com/tech/new-story-8888888.html"],
    });

    const skill = skillManager.loadSkill("example.com");
    expect(skill?.articleUrlPatterns?.length).toBe(1);
  });

  it("should tie-break matching patterns by qualityScore", () => {
    const skill = skillManager.learnFromPageMap(
      {
        domain: "example.com",
        pageType: "news",
        contentSelectors: [".article"],
        noiseSelectors: [],
        extractionHints: {},
      },
      "https://example.com/"
    );

    // Add a second pattern for a sub-path
    skillManager.learnFromPageMap(
      {
        domain: "example.com",
        pageType: "category",
        contentSelectors: [".category"],
        noiseSelectors: [],
        extractionHints: {},
      },
      "https://example.com/news/world"
    );

    // Set different quality scores using alpha=1 to override (no EMA)
    skillManager.updatePatternQualityScore("example.com", "example.com", 0.6, 1);
    skillManager.updatePatternQualityScore("example.com", "example.com/news/world", 0.9, 1);

    // findMatchingPattern should prefer the higher quality score
    const match = skillManager.findMatchingPattern("https://example.com/news/world/article-123");
    expect(match?.pattern.qualityScore).toBeCloseTo(0.9, 1);
  });
});
