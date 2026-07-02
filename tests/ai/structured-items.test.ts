import { describe, expect, it } from "vitest";
import { extractInteractiveElements, extractStructuredItems } from "../../src/ai/page-analyzer.js";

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
    expect(items[0].urlConfidence).toBe("high");
    expect(items[0].image).toBe("https://www.cnn.com/cdn/venezuela.jpg");
    expect(items[0].text).toContain("Rescue teams");

    // Second item: already-absolute url preserved, srcset picks first url
    expect(items[1].url).toBe("https://www.cnn.com/2026/06/28/politics/biden-speech");
    expect(items[1].urlConfidence).toBe("high");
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

// CGV-cinema-like booking widget — date tabs use inline onclick + id-based selectors,
// NOT data-date or href. This is the exact pattern that defeated the LLM previously
// (it kept fabricating selectors like ".schedule-day" and "a[href*='07-Mon-06']").
const CGV_LIKE_HTML = `
<!doctype html>
<html><body>
  <div class="theatre-wrap">
    <ul class="schedule-day-list">
      <li class="day cgv-onlyone current" id="cgv20260706" onclick="getscheduledate('20260706',this)">
        <strong>06</strong><span>Mon</span>
      </li>
      <li class="day cgv-onlyone" id="cgv20260707" onclick="getscheduledate('20260707',this)">
        <strong>07</strong><span>Tue</span>
      </li>
      <li class="day cgv-onlyone" id="cgv20260708" onclick="getscheduledate('20260708',this)">
        <strong>08</strong><span>Wed</span>
      </li>
    </ul>
    <div class="showtimes-container">
      <a class="book-btn" href="/booking?film=supergirl&date=20260706" data-film="supergirl">Book 19:30</a>
      <button type="button" data-target="#trailer" aria-label="Watch trailer">Trailer</button>
    </div>
  </div>
  <script>var noise=true;</script>
</body></html>
`;

describe("extractInteractiveElements", () => {
  it("captures id, onclick, classes, and a usable cssSelector for inline-handler widgets", () => {
    const els = extractInteractiveElements(CGV_LIKE_HTML, "https://www.cgv.vn/", [".theatre-wrap"]);

    const day7 = els.find((e) => e.id === "cgv20260706");
    expect(day7).toBeDefined();
    expect(day7!.tag).toBe("li");
    expect(day7!.cssSelector).toBe("#cgv20260706");
    expect(day7!.onclick).toBe("getscheduledate('20260706',this)");
    expect(day7!.classes).toEqual(expect.arrayContaining(["day", "cgv-onlyone"]));
    expect(day7!.text).toContain("06");

    // All three date tabs surfaced
    const dayIds = els.filter((e) => e.id?.startsWith("cgv2026")).map((e) => e.id);
    expect(dayIds).toEqual(["cgv20260706", "cgv20260707", "cgv20260708"]);
  });

  it("resolves anchor hrefs to absolute URLs and exposes data-* attributes", () => {
    const els = extractInteractiveElements(CGV_LIKE_HTML, "https://www.cgv.vn/", [".showtimes-container"]);

    const bookBtn = els.find((e) => e.tag === "a");
    expect(bookBtn).toBeDefined();
    expect(bookBtn!.href).toBe("https://www.cgv.vn/booking?film=supergirl&date=20260706");
    expect(bookBtn!.dataAttrs).toEqual({ "data-film": "supergirl" });

    const trailerBtn = els.find((e) => e.tag === "button");
    expect(trailerBtn).toBeDefined();
    expect(trailerBtn!.dataAttrs).toEqual({ "data-target": "#trailer" });
    expect(trailerBtn!.ariaLabel).toBe("Watch trailer");
  });

  it("strips <script> noise and skips elements with no signal", () => {
    const html = `
      <div class="wrap">
        <span></span>
        <a href="javascript:void(0)"></a>
        <button>Real</button>
        <script>window.x=1;</script>
      </div>
    `;
    const els = extractInteractiveElements(html, "https://example.com/", [".wrap"]);
    // empty span, javascript: anchor (no text/href/onclick/data-* → no signal) are skipped
    expect(els.length).toBe(1);
    expect(els[0].tag).toBe("button");
    expect(els[0].text).toBe("Real");
  });

  it("returns [] when no selectors are provided", () => {
    expect(extractInteractiveElements(CGV_LIKE_HTML, "https://www.cgv.vn/", [])).toEqual([]);
  });

  it("dedupes identical widgets repeated across multiple parent selectors", () => {
    const els = extractInteractiveElements(
      CGV_LIKE_HTML,
      "https://www.cgv.vn/",
      [".theatre-wrap", ".schedule-day-list"], // both match the date list
    );
    const dayIds = els.filter((e) => e.id?.startsWith("cgv2026")).map((e) => e.id);
    // Each date appears exactly once despite two parent selectors
    expect(new Set(dayIds).size).toBe(dayIds.length);
    expect(dayIds).toContain("cgv20260706");
  });

  it("respects maxTotal limit", () => {
    const els = extractInteractiveElements(
      CGV_LIKE_HTML,
      "https://www.cgv.vn/",
      [".theatre-wrap"],
      { maxTotal: 2 },
    );
    expect(els.length).toBeLessThanOrEqual(2);
  });
});
