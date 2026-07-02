/**
 * Tests for run-evaluator.ts
 * - Heuristic scoring
 * - URL-shape heuristic for article detection
 * - Junk item detection
 */

import { describe, expect, it } from "vitest";
import {
  evaluateRunHeuristic,
  isLikelyArticleUrl,
  normalizeUrlForDistinctness,
  parseNumberedItemsWithUrl,
} from "../../src/ai/run-evaluator.js";

describe("isLikelyArticleUrl", () => {
  it("should accept URLs with numeric ID suffix", () => {
    expect(isLikelyArticleUrl("https://vnexpress.net/tin-tuc-12345.html")).toBe(true);
    expect(isLikelyArticleUrl("https://example.com/article/98765")).toBe(true);
    expect(isLikelyArticleUrl("https://tuoitre.vn/the-gioi/ban-tin-sang-1234567.htm")).toBe(true);
  });

  it("should accept URLs with date segments", () => {
    expect(isLikelyArticleUrl("https://example.com/2026/06/30/article")).toBe(true);
    expect(isLikelyArticleUrl("https://blog.example.com/2026/12/article-title")).toBe(true);
  });

  it("should accept URLs with long article slugs", () => {
    expect(isLikelyArticleUrl("https://example.com/this-is-a-long-article-title-here")).toBe(true);
    expect(isLikelyArticleUrl("https://example.com/another-very-long-slug-with-many-words")).toBe(true);
  });

  it("should reject single-segment hub URLs", () => {
    expect(isLikelyArticleUrl("https://vnexpress.net/spotlight")).toBe(false);
    expect(isLikelyArticleUrl("https://example.com/infographics")).toBe(false);
    expect(isLikelyArticleUrl("https://example.com/video")).toBe(false);
    expect(isLikelyArticleUrl("https://example.com/tips")).toBe(false);
  });

  it("should reject podcast and generic section-hub URLs", () => {
    expect(isLikelyArticleUrl("https://vnexpress.net/vne-go/podcast")).toBe(false);
    expect(isLikelyArticleUrl("https://vnexpress.net/podcast")).toBe(false);
    expect(isLikelyArticleUrl("https://vnexpress.net/tin-moi-nhat.htm")).toBe(false);
    expect(isLikelyArticleUrl("https://vnexpress.net/thoi-su")).toBe(false);
    expect(isLikelyArticleUrl("https://example.com/news")).toBe(false);
  });

  it("should accept URLs with two-segment paths (not hub-like)", () => {
    expect(isLikelyArticleUrl("https://example.com/news/world")).toBe(true);
    expect(isLikelyArticleUrl("https://example.com/articles/featured")).toBe(true);
  });
});

describe("parseNumberedItemsWithUrl", () => {
  it("should parse numbered items with URLs", () => {
    const answer = `1. First Item — Here's the text (https://example.com/1)
2. Second Item — More text (https://example.com/2)`;
    const items = parseNumberedItemsWithUrl(answer);
    expect(items.length).toBe(2);
    expect(items[0].url).toBe("https://example.com/1");
    expect(items[1].url).toBe("https://example.com/2");
  });

  it("should handle multi-line items", () => {
    const answer = `1. First Item — 
This is a long text
that spans multiple lines
(https://example.com/1)`;
    const items = parseNumberedItemsWithUrl(answer);
    expect(items.length).toBe(1);
    expect(items[0].url).toBe("https://example.com/1");
  });
});

describe("normalizeUrlForDistinctness", () => {
  it("should strip URL fragments and query parameters", () => {
    const url1 = "https://example.com/article#section";
    const url2 = "https://example.com/article?utm_source=social";
    const url3 = "https://example.com/article";
    expect(normalizeUrlForDistinctness(url1)).toBe(normalizeUrlForDistinctness(url3));
    expect(normalizeUrlForDistinctness(url2)).toBe(normalizeUrlForDistinctness(url3));
  });

  it("should treat URLs as equivalent regardless of trailing slash", () => {
    const url1 = "https://example.com/article/";
    const url2 = "https://example.com/article";
    expect(normalizeUrlForDistinctness(url1)).toBe(normalizeUrlForDistinctness(url2));
  });
});

describe("evaluateRunHeuristic", () => {
  it("should score a clean answer with 10 distinct items and URLs high", () => {
    const answer = `1. News 1 — Brief description (https://vnexpress.net/news-1-12345.html)
2. News 2 — Brief description (https://vnexpress.net/news-2-12346.html)
3. News 3 — Brief description (https://vnexpress.net/news-3-12347.html)
4. News 4 — Brief description (https://vnexpress.net/news-4-12348.html)
5. News 5 — Brief description (https://vnexpress.net/news-5-12349.html)
6. News 6 — Brief description (https://vnexpress.net/news-6-12350.html)
7. News 7 — Brief description (https://vnexpress.net/news-7-12351.html)
8. News 8 — Brief description (https://vnexpress.net/news-8-12352.html)
9. News 9 — Brief description (https://vnexpress.net/news-9-12353.html)
10. News 10 — Brief description (https://vnexpress.net/news-10-12354.html)`;

    const report = evaluateRunHeuristic({
      answer,
      goal: "Get 10 news articles from vnexpress",
      expectedItemCount: 10,
      currentUrl: "https://vnexpress.net/",
    });

    expect(report.score).toBeGreaterThan(0.8);
    expect(report.itemCount).toBe(10);
    expect(report.junkItems.length).toBe(0);
    expect(report.duplicateUrls.size).toBe(0);
  });

  it("should detect items with no URLs as junk", () => {
    const answer = `1. Spotlight — Category hub (no URL)
2. Real News — Actual article (https://vnexpress.net/news-12345.html)`;

    const report = evaluateRunHeuristic({
      answer,
      goal: "Summarize 2 news articles",
      expectedItemCount: 2,
      currentUrl: "https://vnexpress.net/",
    });

    // The item without a URL is flagged as junk
    expect(report.junkItems.length).toBeGreaterThan(0);
  });

  it("should detect missing URLs and score lower", () => {
    const answer = `1. Item with URL — Description (https://example.com/1)
2. Item without URL — Description`;

    const report = evaluateRunHeuristic({
      answer,
      goal: "Get 2 items",
      expectedItemCount: 2,
      currentUrl: "https://example.com/",
    });

    expect(report.missingUrlCount).toBe(1);
    expect(report.score).toBeLessThan(1.0);
  });

  it("should keep low-confidence news URLs out of junk while reducing score", () => {
    const answer = `1. Real article — Summary (https://example.com/news/world)
2. Ambiguous article — Summary (https://example.com/section/slug-without-id.html)`;

    const report = evaluateRunHeuristic({
      answer,
      goal: "Summarize 2 news articles",
      expectedItemCount: 2,
      currentUrl: "https://example.com/",
    });

    expect(report.junkItems.length).toBe(0);
    expect(report.score).toBeLessThan(1.0);
    expect(report.notes.some((note) => note.includes("Low-confidence article URL"))).toBe(true);
  });

  it("should flag hallucination markers but still count items", () => {
    const answer = `1. Item 1 — Will be generated here (https://example.com/1)
2. Item 2 — Not available at this time (https://example.com/2)`;

    const report = evaluateRunHeuristic({
      answer,
      goal: "Get 2 items",
      expectedItemCount: 2,
      currentUrl: "https://example.com/",
    });

    expect(report.hasHallucinations).toBe(true);
    expect(report.itemCount).toBe(2);
  });

  it("should detect duplicate URLs and flag them", () => {
    const answer = `1. Item 1 — Description (https://example.com/same)
2. Item 2 — Different description (https://example.com/same?ref=social)`;

    const report = evaluateRunHeuristic({
      answer,
      goal: "Get 2 items",
      expectedItemCount: 2,
      currentUrl: "https://example.com/",
    });

    // After normalization, both URLs are the same
    expect(report.duplicateUrls.size).toBe(1);
  });

  it("should penalize when coverage is below expected count", () => {
    const answer = `1. Item 1 — Description (https://example.com/1)
2. Item 2 — Description (https://example.com/2)`;

    const report = evaluateRunHeuristic({
      answer,
      goal: "Get 10 items",
      expectedItemCount: 10,
      currentUrl: "https://example.com/",
    });

    // Score should be reduced due to low coverage (2/10 = 0.2)
    expect(report.score).toBeLessThan(0.8);
    expect(report.itemCount).toBe(2);
  });

  it("should flag generic section meta-descriptions as junk for news goals", () => {
    const answer = `1. **World Cup 2026 Schedule, Standings, and Predictions**
   This section provides information regarding the schedule, league standings, and predictions for the World Cup tournament.
   Source: https://vnexpress.net/the-thao/world-cup-2026
2. **Vietnam Beats Indonesia 3-1 in World Cup Qualifier**
   Vietnam secured a crucial win with goals from Nguyen Quang Hai.
   Source: https://vnexpress.net/viet-nam-thang-indo-1234567.html`;

    const report = evaluateRunHeuristic({
      answer,
      goal: "Summarize 2 news articles about world cup",
      expectedItemCount: 2,
      currentUrl: "https://vnexpress.net/",
    });

    expect(report.junkItems.length).toBe(1);
    expect(report.junkItems[0].text).toContain("This section provides");
  });

  it("should flag sponsored/ad content as junk", () => {
    const answer = `1. **Great Product Deal**
   This is a sponsored content piece about the latest brand partnership.
   Source: https://example.com/sponsored-content-12345.html
2. **Real News Article**
   The president announced new economic policies today.
   Source: https://example.com/news/president-policies-12345.html`;

    const report = evaluateRunHeuristic({
      answer,
      goal: "Summarize 2 news articles",
      expectedItemCount: 2,
      currentUrl: "https://example.com/",
    });

    expect(report.junkItems.length).toBe(1);
    expect(report.junkItems[0].text).toContain("sponsored");
  });

  it("should NOT flag genuine articles that mention 'information about'", () => {
    const answer = `1. **FBI Releases New Information About Suspect**
   The FBI said new information about the suspect was released to help the public. Officials confirmed the manhunt is ongoing.
   Source: https://example.com/fbi-suspect-info-12345.html`;

    const report = evaluateRunHeuristic({
      answer,
      goal: "Summarize 1 news article",
      expectedItemCount: 1,
      currentUrl: "https://example.com/",
    });

    // "information about" appears in genuine reporting context (with "said"),
    // so it should NOT be flagged as junk
    expect(report.junkItems.length).toBe(0);
  });
});
