import { describe, it, expect } from "vitest";
import {
  extractDomCandidateSelectors,
  validateSelectors,
  buildResilientSelectorSet,
} from "../../src/ai/page-analyzer.js";

// Minimal CNN-like card list — what the analyzer must learn to surface.
const CNN_LIKE_HTML = `
<!doctype html>
<html><head><title>CNN test</title></head>
<body>
  <header class="header"><nav class="nav-bar">Top nav junk</nav></header>
  <main>
    <ul class="container__list">
      <li class="card container__item">
        <a class="container__link" href="/2024/01/01/story-one">
          <span class="container__headline-text">Breaking: Story one with substantial headline text that makes it look real</span>
        </a>
      </li>
      <li class="card container__item">
        <a class="container__link" href="/2024/01/02/story-two">
          <span class="container__headline-text">Another headline that is long enough to register as actual content for our heuristics</span>
        </a>
      </li>
      <li class="card container__item">
        <a class="container__link" href="/2024/01/03/story-three">
          <span class="container__headline-text">Third headline with plenty of textual substance to be picked up</span>
        </a>
      </li>
      <li class="card container__item">
        <a class="container__link" href="/2024/01/04/story-four">
          <span class="container__headline-text">Fourth headline — confirms repeating pattern in DOM signature extraction</span>
        </a>
      </li>
    </ul>
  </main>
  <footer class="footer">cookie consent ads banner social</footer>
  <div class="ad-slot">advertisement</div>
</body></html>
`;

describe("page-analyzer DOM signature extraction", () => {
  it("discovers repeating content containers from real HTML class names", () => {
    const candidates = extractDomCandidateSelectors(CNN_LIKE_HTML);
    const selectors = candidates.map((c) => c.selector);

    // Must surface CNN's actual card selector, not generic .content/.post
    expect(selectors).toContain("li.card");
    expect(candidates.find((c) => c.selector === "li.card")!.matchCount).toBe(4);
  });

  it("filters out obvious noise (nav, footer, ads)", () => {
    const candidates = extractDomCandidateSelectors(CNN_LIKE_HTML);
    const selectors = candidates.map((c) => c.selector);

    expect(selectors.every((s) => !/nav|footer|ad-slot|header/i.test(s))).toBe(true);
  });

  it("validateSelectors drops zero-match selectors and keeps real ones", () => {
    const result = validateSelectors(CNN_LIKE_HTML, [
      "article",       // 0 matches in this HTML
      ".content",      // 0 matches
      "li.card",       // 4 matches
      "span.container__headline-text", // 4 matches
    ]);

    const sels = result.map((r) => r.selector);
    expect(sels).not.toContain("article");
    expect(sels).not.toContain(".content");
    expect(sels).toContain("li.card");
    expect(sels).toContain("span.container__headline-text");
  });

  it("buildResilientSelectorSet merges validated LLM output with DOM candidates", () => {
    // Simulate an LLM that hallucinates generic selectors AND one good one
    const llmGuesses = ["article", ".content", "main", "li.card"];
    const result = buildResilientSelectorSet(CNN_LIKE_HTML, llmGuesses);

    // article and .content match nothing here — should be dropped
    expect(result.selectors).not.toContain("article");
    expect(result.selectors).not.toContain(".content");

    // li.card (the real CNN selector) must survive
    expect(result.selectors).toContain("li.card");

    // DOM candidates should also augment the set
    expect(result.selectors.length).toBeGreaterThan(1);
    expect(result.domCandidates.length).toBeGreaterThan(0);
  });

  it("falls back gracefully on a page with no class names", () => {
    const minimal = `<html><body><p>Just text</p></body></html>`;
    const candidates = extractDomCandidateSelectors(minimal);
    // Either empty or only structural tags — no crashes
    expect(Array.isArray(candidates)).toBe(true);
  });
});
