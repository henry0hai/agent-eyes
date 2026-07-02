import { describe, expect, it } from "vitest";
import {
  collectHardRejectedNewsUrls,
  filterUsefulItems,
  getFallbackNewsListingUrls,
  getNewsCollectionStatus,
  isGenericSectionDescription,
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

  it("hard-rejects podcast and generic section hubs for news goals", () => {
    const hardRejectRules = [
      "^https?://(?:www\\.)?vnexpress\\.net/vne-go/podcast(?:/|$)",
      "^https?://(?:www\\.)?vnexpress\\.net/podcast(?:/|$)",
      "^https?://(?:www\\.)?vnexpress\\.net/(?:video|videos|photo|photos|gallery)(?:/|$)",
      "^https?://(?:www\\.)?vnexpress\\.net/tin-moi-nhat(?:\\.html?|\\.htm)?(?:/|$)",
    ];
    const items = filterUsefulItems(
      [
        { headline: "Podcast showcase", text: "Body", url: "https://vnexpress.net/vne-go/podcast" },
        { headline: "Video hub", text: "Body", url: "https://vnexpress.net/video" },
        { headline: "Generic latest hub", text: "Body", url: "https://vnexpress.net/tin-moi-nhat.htm" },
        { headline: "Real article", text: "Body", url: "https://vnexpress.net/kinh-doanh/thi-truong-bat-dong-san-1234567.html" },
      ],
      "https://vnexpress.net/",
      [],
      [],
      true,
      hardRejectRules,
    );

    expect(items).toHaveLength(1);
    expect(items[0]?.url).toContain("1234567");
  });

  it("collects hard-rejected news URLs so skill manager can learn domain junk patterns", () => {
    const hardRejectRules = [
      "^https?://(?:www\\.)?vnexpress\\.net/vne-go/podcast(?:/|$)",
      "^https?://(?:www\\.)?vnexpress\\.net/(?:video|videos)(?:/|$)",
    ];
    const rejected = collectHardRejectedNewsUrls(
      [
        { headline: "Podcast", url: "https://vnexpress.net/vne-go/podcast" },
        { headline: "Video", url: "https://vnexpress.net/video" },
        { headline: "Article", url: "https://vnexpress.net/thoi-su/ban-tin-1234567.html" },
      ],
      true,
      hardRejectRules,
    );

    expect(rejected).toContain("https://vnexpress.net/vne-go/podcast");
    expect(rejected).toContain("https://vnexpress.net/video");
    expect(rejected).not.toContain("https://vnexpress.net/thoi-su/ban-tin-1234567.html");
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

describe("isGenericSectionDescription", () => {
  it("detects generic meta-description phrases in snippets", () => {
    expect(isGenericSectionDescription(
      "World Cup 2026",
      "This section provides information regarding the schedule, league standings, and predictions for the World Cup tournament.",
    )).toBe(true);

    expect(isGenericSectionDescription(
      "Technology News",
      "Stay updated with the latest technology news and reviews.",
    )).toBe(true);

    expect(isGenericSectionDescription(
      "Sports Hub",
      "Browse more sports articles and highlights.",
    )).toBe(true);

    expect(isGenericSectionDescription(
      "Kinh tế",
      "Cập nhật tin tức về kinh tế và thị trường tài chính.",
    )).toBe(true);

    expect(isGenericSectionDescription(
      "Tin tức tổng hợp",
      "Tổng hợp tin tức mới nhất trong ngày.",
    )).toBe(true);
  });

  it("detects ad and promo content", () => {
    expect(isGenericSectionDescription(
      "Special Offer",
      "This is a sponsored content piece by our partner.",
    )).toBe(true);

    expect(isGenericSectionDescription(
      "Quảng cáo",
      "Nội dung quảng cáo từ đối tác.",
    )).toBe(true);

    expect(isGenericSectionDescription(
      "Brand Partnership",
      "Promoted content about the latest product launch.",
    )).toBe(true);

    expect(isGenericSectionDescription(
      "Nội dung tài trợ",
      "Bài viết được tài trợ bởi công ty ABC.",
    )).toBe(true);
  });

  it("detects category-label headlines with short snippets", () => {
    expect(isGenericSectionDescription(
      "World Cup 2026 Schedule, Standings, and Predictions",
      "",
    )).toBe(true);

    expect(isGenericSectionDescription(
      "Politics, Economy, and Social Affairs",
      "Latest updates.",
    )).toBe(true);
  });

  it("does NOT filter real news articles with factual content", () => {
    expect(isGenericSectionDescription(
      "Vietnam Beats Indonesia 3-1 in World Cup Qualifier",
      "Vietnam secured a crucial win against Indonesia in the World Cup 2026 qualifying match, with goals from Nguyen Quang Hai and Pham Tuan Hai.",
    )).toBe(false);

    expect(isGenericSectionDescription(
      "Stock Market Drops 5% After Federal Reserve Announcement",
      "The S&P 500 fell sharply on Monday after the Federal Reserve signaled further rate hikes.",
    )).toBe(false);

    expect(isGenericSectionDescription(
      "New iPhone 16 Leaked Photos Reveal Design Changes",
      "Images circulating online show the upcoming iPhone with a larger camera module and USB-C port.",
    )).toBe(false);
  });

  it("does NOT filter items where 'information about' appears in genuine reporting", () => {
    expect(isGenericSectionDescription(
      "FBI Releases Information About Suspect",
      "The FBI said information about the suspect was released to help the investigation. Officials confirmed the search is ongoing.",
    )).toBe(false);
  });
});

describe("filterUsefulItems — generic content filtering", () => {
  it("drops generic section descriptions for news goals", () => {
    const items = filterUsefulItems(
      [
        {
          headline: "World Cup 2026 Schedule, Standings, and Predictions",
          text: "This section provides information regarding the schedule, league standings, and predictions.",
          url: "https://vnexpress.net/the-thao/world-cup-2026",
        },
        {
          headline: "Vietnam Beats Indonesia in World Cup Qualifier",
          text: "Vietnam secured a crucial 3-1 win against Indonesia.",
          url: "https://vnexpress.net/the-thao/viet-nam-thang-indonesia-1234567.html",
        },
      ],
      "https://vnexpress.net/",
      [],
      [],
      true,
    );

    expect(items).toHaveLength(1);
    expect(items[0].headline).toContain("Vietnam");
  });

  it("drops sponsored/ad items for news goals", () => {
    const items = filterUsefulItems(
      [
        {
          headline: "Special Brand Deal",
          text: "This is a sponsored content piece from our partner.",
          url: "https://example.com/sponsored/brand-deal-12345.html",
        },
        {
          headline: "Actual News Story",
          text: "The prime minister announced new policy changes.",
          url: "https://example.com/politics/pm-announces-12345.html",
        },
      ],
      "https://example.com/",
      [],
      [],
      true,
    );

    expect(items).toHaveLength(1);
    expect(items[0].headline).toContain("Actual News");
  });

  it("does NOT drop generic items for non-news goals", () => {
    const items = filterUsefulItems(
      [
        {
          headline: "World Cup 2026 Schedule, Standings, and Predictions",
          text: "This section provides information regarding the schedule.",
          url: "https://vnexpress.net/the-thao/world-cup-2026",
        },
      ],
      "https://vnexpress.net/",
      [],
      [],
      false,
    );

    // Non-news goals should keep all items
    expect(items).toHaveLength(1);
  });
});