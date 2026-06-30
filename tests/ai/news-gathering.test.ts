import { describe, expect, it } from "vitest";
import {
  filterUsefulItems,
  getFallbackNewsListingUrls,
  getNewsCollectionStatus,
  shouldEnforceNewsCollectionThreshold,
  truncateAtWordBoundary,
} from "../../src/ai/news-gathering.js";

describe("news-gathering helpers", () => {
  it("drops low-confidence URLs when enough high-confidence items exist (smart filtering)", () => {
    const items = filterUsefulItems(
      [
        { headline: "Article one", text: "Body", url: "https://example.com/section/article-one-1234567.htm" },
        { headline: "Article two", text: "Body", url: "https://example.com/section/article-two-2345678.htm" },
        { headline: "Article three", text: "Body", url: "https://example.com/section/article-three-3456789.htm" },
        { headline: "Hub page link", text: "Body", url: "https://example.com/photo.htm" },
        { headline: "Another hub", text: "Body", url: "https://example.com/can-biet.htm" },
        { headline: "No source URL item", text: "Body" },
      ],
      "https://example.com/",
      [],
      [],
      true,
    );

    // With 3 high-confidence items, low-confidence (photo.htm, can-biet.htm) are dropped
    expect(items).toHaveLength(3);
    expect(items.every((i) => i.urlConfidence === "high")).toBe(true);
  });

  it("keeps low-confidence URLs when fewer than 3 high-confidence items exist (fallback)", () => {
    const items = filterUsefulItems(
      [
        { headline: "Valid headline with URL", text: "Body", url: "https://example.com/section/real-story-1234567.htm" },
        { headline: "Ambiguous but article-like", text: "Body", url: "https://example.com/section/slug-without-id.html" },
        { headline: "No source URL item", text: "Body" },
      ],
      "https://example.com/",
      [],
      [],
      true,
    );

    // Only 1 high-confidence item — keep low-confidence as fallback
    expect(items).toHaveLength(2);
    expect(items[0].urlConfidence).toBe("high");
    expect(items[1].urlConfidence).toBe("low");
  });

  it("computes shortfall against the 80 percent threshold", () => {
    const shortfall = getNewsCollectionStatus({
      goalText: "summarize 10 news items",
      requestedItemCount: 10,
      foundItemCount: 4,
    });
    const satisfied = getNewsCollectionStatus({
      goalText: "summarize 10 news items",
      requestedItemCount: 10,
      foundItemCount: 8,
    });

    expect(shortfall.requiredThreshold).toBe(8);
    expect(shortfall.shortfall).toBe(true);
    expect(satisfied.shortfall).toBe(false);
  });

  it("derives fallback listing URLs from domain skill patterns", () => {
    const urls = getFallbackNewsListingUrls("https://tuoitre.vn/", {
      domain: "tuoitre.vn",
      patterns: [
        { urlPattern: "tuoitre.vn", pageType: "other", contentSelectors: [], noiseSelectors: [], extractionHints: {} },
        { urlPattern: "tuoitre.vn/tin-moi-nhat.htm", pageType: "other", contentSelectors: [], noiseSelectors: [], extractionHints: {} },
        { urlPattern: "tuoitre.vn/the-thao", pageType: "other", contentSelectors: [], noiseSelectors: [], extractionHints: {} },
      ],
    });

    expect(urls).toContain("https://tuoitre.vn/tin-moi-nhat.htm");
    expect(urls).toContain("https://tuoitre.vn/the-thao");
    expect(urls).not.toContain("https://tuoitre.vn/");
  });

  it("truncates at a word boundary", () => {
    const text = "This is a long sentence that should truncate cleanly without cutting a word in the middle.";
    const truncated = truncateAtWordBoundary(text, 35);
    expect(truncated).toContain("...");
    expect(truncated).not.toContain("midd...");
  });

  it("enforces the threshold only on collection subtasks, not navigation subtasks", () => {
    expect(shouldEnforceNewsCollectionThreshold({
      title: "Navigate to the target news website.",
      intent: "Open the homepage.",
      successCriteria: "The browser is loaded on tuoitre.vn.",
      suggestedTools: ["browser_navigate", "browser_analyze_page"],
    })).toBe(false);

    expect(shouldEnforceNewsCollectionThreshold({
      title: "Analyze the page to extract a list of news items.",
      intent: "Collect headlines and snippets.",
      successCriteria: "The collected data contains at least 10 news item summaries.",
      suggestedTools: ["browser_analyze_page", "browser_extract_section"],
    })).toBe(true);
  });
});