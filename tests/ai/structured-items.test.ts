import { describe, it, expect } from "vitest";
import { extractStructuredItems } from "../../src/ai/page-analyzer.js";

// CNN-like card list — same shape as production HTML
const CNN_LIKE_HTML = `
<!doctype html>
<html><body>
  <main>
    <ul class="container__list">
      <li class="card container__item">
        <a class="container__link" href="/2026/06/28/world/venezuela-earthquake">
          <img src="/img/spacer.gif" data-src="/cdn/venezuela.jpg" alt="Venezuela earthquake" />
          <span class="container__headline-text">Venezuela earthquake death toll climbs past 1,400</span>
          <p>Rescue teams continue digging through rubble across the capital.</p>
        </a>
      </li>
      <li class="card container__item">
        <a class="container__link" href="https://www.cnn.com/2026/06/28/politics/biden-speech">
          <img srcset="/cdn/biden-1x.jpg 1x, /cdn/biden-2x.jpg 2x" alt="Biden" />
          <span class="container__headline-text">Biden delivers speech: 'What a loser'</span>
        </a>
      </li>
      <li class="card container__item">
        <h3>Strait of Hormuz remains chaotic despite agreement</h3>
        <a href="/2026/06/28/middleeast/hormuz">Read more</a>
        <img data-lazy-src="/cdn/hormuz.webp" alt="Hormuz" />
      </li>
    </ul>
  </main>
</body></html>
`;

describe("extractStructuredItems", () => {
  it("returns items with headline, absolute url, and image per matched element", () => {
    const items = extractStructuredItems(
      CNN_LIKE_HTML,
      "https://www.cnn.com/",
      ["li.card"],
    );

    expect(items.length).toBe(3);

    // First item: relative href resolved, lazy-load image picked up over spacer
    expect(items[0].headline).toBe("Venezuela earthquake death toll climbs past 1,400");
    expect(items[0].url).toBe("https://www.cnn.com/2026/06/28/world/venezuela-earthquake");
    expect(items[0].image).toBe("https://www.cnn.com/cdn/venezuela.jpg");
    expect(items[0].text).toContain("Rescue teams");

    // Second item: already-absolute url preserved, srcset picks first url
    expect(items[1].url).toBe("https://www.cnn.com/2026/06/28/politics/biden-speech");
    expect(items[1].image).toBe("https://www.cnn.com/cdn/biden-1x.jpg");

    // Third item: headline from h3, data-lazy-src used
    expect(items[2].headline).toBe("Strait of Hormuz remains chaotic despite agreement");
    expect(items[2].url).toBe("https://www.cnn.com/2026/06/28/middleeast/hormuz");
    expect(items[2].image).toBe("https://www.cnn.com/cdn/hormuz.webp");
  });

  it("skips tracking pixels and javascript:/data: URLs", () => {
    const html = `
      <div class="card">
        <a href="javascript:void(0)">bad</a>
        <a href="https://example.com/real">Real link</a>
        <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="pixel" />
        <img src="https://example.com/real.jpg" alt="real" />
      </div>
    `;
    const items = extractStructuredItems(html, "https://example.com/", [".card"]);
    expect(items[0].url).toBe("https://example.com/real");
    expect(items[0].image).toBe("https://example.com/real.jpg");
  });

  it("deduplicates items by URL across selectors", () => {
    const items = extractStructuredItems(
      CNN_LIKE_HTML,
      "https://www.cnn.com/",
      ["li.card", "li.container__item"], // both match the same elements
    );
    // Should still only be 3 unique items (dedup by URL)
    expect(items.length).toBe(3);
  });

  it("respects maxItemsPerSelector and maxTotalItems", () => {
    const items = extractStructuredItems(
      CNN_LIKE_HTML,
      "https://www.cnn.com/",
      ["li.card"],
      { maxItemsPerSelector: 2 },
    );
    expect(items.length).toBe(2);
  });

  it("returns links[] with additional unique URLs inside an item", () => {
    const html = `
      <article class="story">
        <a href="/main">Main story</a>
        <a href="/related-1">Related 1</a>
        <a href="/related-2">Related 2</a>
        <a href="/related-1">Duplicate of related 1</a>
      </article>
    `;
    const items = extractStructuredItems(html, "https://example.com/", ["article.story"]);
    expect(items[0].url).toBe("https://example.com/main");
    expect(items[0].links).toEqual([
      "https://example.com/related-1",
      "https://example.com/related-2",
    ]);
  });

  it("skips items with no signal at all", () => {
    const html = `<div class="empty"></div><div class="empty"><span></span></div>`;
    const items = extractStructuredItems(html, "https://example.com/", [".empty"]);
    expect(items.length).toBe(0);
  });
});
