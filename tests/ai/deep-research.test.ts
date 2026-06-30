import { describe, expect, it, vi } from "vitest";
import {
  buildPageSummary,
  deriveGoalKeywords,
  pickCandidateUrls,
  runDeepResearch,
} from "../../src/ai/deep-research.js";
import type { OllamaClient } from "../../src/ai/ollama-client.js";

describe("pickCandidateUrls", () => {
  const items = [
    { raw: "", headline: "Octo", snippet: "x", url: "https://www.alphaus.cloud/en/octo" },
    { raw: "", headline: "Ripple", snippet: "y", url: "https://www.alphaus.cloud/en/ripple" },
    { raw: "", headline: "Privacy", snippet: "z", url: "https://www.alphaus.cloud/en/privacy" },
    { raw: "", headline: "Glossary", snippet: "z", url: "https://www.alphaus.cloud/en/glossary" },
    { raw: "", headline: "Career", snippet: "z", url: "https://www.alphaus.cloud/en/careers" },
    { raw: "", headline: "Blog post", snippet: "z", url: "https://www.alphaus.cloud/en/blog/some-post" },
    { raw: "", headline: "Other site", snippet: "z", url: "https://twitter.com/alphaus" },
    { raw: "", headline: "Same as current", snippet: "z", url: "https://www.alphaus.cloud/en" },
  ];

  it("prefers high-value paths and drops noise/off-host/current", () => {
    const picked = pickCandidateUrls({
      items,
      currentUrl: "https://www.alphaus.cloud/en",
      maxPages: 4,
    });
    expect(picked).toContain("https://www.alphaus.cloud/en/octo");
    expect(picked).toContain("https://www.alphaus.cloud/en/ripple");
    expect(picked).toContain("https://www.alphaus.cloud/en/careers");
    // Noise / off-host / current page dropped
    expect(picked).not.toContain("https://www.alphaus.cloud/en/privacy");
    expect(picked).not.toContain("https://www.alphaus.cloud/en/glossary");
    expect(picked).not.toContain("https://twitter.com/alphaus");
    expect(picked).not.toContain("https://www.alphaus.cloud/en");
  });

  it("respects maxPages", () => {
    const picked = pickCandidateUrls({
      items,
      currentUrl: "https://www.alphaus.cloud/en",
      maxPages: 2,
    });
    expect(picked.length).toBeLessThanOrEqual(2);
  });

  it("returns [] when no items are on the primary host", () => {
    const picked = pickCandidateUrls({
      items: [
        { raw: "", headline: "Twitter", snippet: "", url: "https://twitter.com/x" },
        { raw: "", headline: "YouTube", snippet: "", url: "https://www.youtube.com/" },
      ],
      currentUrl: "https://www.alphaus.cloud/en",
      maxPages: 4,
    });
    expect(picked).toEqual([]);
  });

  it("dedupes URLs that differ only by trailing slash / fragment", () => {
    const dupItems = [
      { raw: "", headline: "Octo", snippet: "", url: "https://www.alphaus.cloud/en/octo" },
      { raw: "", headline: "Octo dup", snippet: "", url: "https://www.alphaus.cloud/en/octo/" },
      { raw: "", headline: "Octo frag", snippet: "", url: "https://www.alphaus.cloud/en/octo#features" },
    ];
    const picked = pickCandidateUrls({
      items: dupItems,
      currentUrl: "https://www.alphaus.cloud/en",
      maxPages: 4,
    });
    expect(picked.length).toBe(1);
  });

  it("honors skipUrls (e.g. already analyzed pages)", () => {
    const picked = pickCandidateUrls({
      items,
      currentUrl: "https://www.alphaus.cloud/en",
      skipUrls: new Set(["https://www.alphaus.cloud/en/octo"]),
      maxPages: 4,
    });
    expect(picked).not.toContain("https://www.alphaus.cloud/en/octo");
    expect(picked).toContain("https://www.alphaus.cloud/en/ripple");
  });
});

describe("buildPageSummary", () => {
  it("renders overall + items + clipped focused excerpt", () => {
    const out = buildPageSummary(
      "https://x/octo",
      {
        url: "https://x/octo",
        pageType: "product",
        overallSummary: "Octo is a FinOps platform.",
        focusedContent: "A".repeat(5000),
        items: [
          { headline: "Feature A", text: "alpha", url: "https://x/a" },
          { headline: "Feature B", text: "beta", url: "https://x/b" },
        ],
      },
      1500,
    );
    expect(out).toContain("Page: https://x/octo [type=product]");
    expect(out).toContain("Overall: Octo is a FinOps platform.");
    expect(out).toContain("Feature A: alpha (https://x/a)");
    expect(out).toContain("Feature B: beta (https://x/b)");
    // Focused content should be clipped at 1500 chars with the "..." marker.
    expect(out).toContain("...");
    // 5000 raw "A" chars must not be present in full.
    expect(out.length).toBeLessThan(3500);
  });

  it("returns a failure marker when payload is null", () => {
    const out = buildPageSummary("https://x/y", null, 500);
    expect(out).toContain("analysis failed");
  });
});

describe("runDeepResearch", () => {
  function makeMockOllama(answer: string): OllamaClient {
    return {
      generate: vi.fn(async () => answer),
    } as unknown as OllamaClient;
  }

  it("visits sub-pages and synthesizes a final answer", async () => {
    const collected = [
      "Found: Octo — product (https://www.alphaus.cloud/en/octo)",
      "Found: Ripple — billing (https://www.alphaus.cloud/en/ripple)",
      "Found: Privacy — legal (https://www.alphaus.cloud/en/privacy)",
    ];

    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      if (name === "browser_navigate") return JSON.stringify({ ok: true });
      if (name === "browser_analyze_page") {
        const url = (args as any).url ?? "(no url)";
        return JSON.stringify({
          url,
          pageType: "product",
          overallSummary: "Sample summary",
          focusedContent: "Sample focused content",
          items: [{ headline: "Item", text: "txt", url: "https://example/i" }],
        });
      }
      return "{}";
    });

    const result = await runDeepResearch({
      goal: "Find information about Alphaus Cloud",
      collectedData: collected,
      currentUrl: "https://www.alphaus.cloud/en",
      model: "test",
      ollama: makeMockOllama(
        "## Overview & mission\n- Alphaus Cloud focuses on cloud cost intelligence.\n- The platform centers on FinOps-driven optimization for AWS customers.\n\n## Products & services\n- Octo: cost visibility for cloud users.\n- Ripple: billing automation for resellers.",
      ),
      callTool,
      maxPages: 2,
    });

    expect(result).not.toBeNull();
    expect(result!.pagesVisited).toBe(2);
    expect(result!.llmCallCount).toBe(1);
    expect(result!.answer).toContain("Overview & mission");
    // Each page: 1 navigate + 1 analyze = 2 tool calls × 2 pages = 4 calls.
    const navs = calls.filter((c) => c.name === "browser_navigate");
    const analyses = calls.filter((c) => c.name === "browser_analyze_page");
    expect(navs.length).toBe(2);
    expect(analyses.length).toBe(2);
    // Privacy must not have been visited.
    expect(navs.some((c) => String(c.args.url).includes("privacy"))).toBe(false);
  });

  it("returns null when there are no high-value candidates", async () => {
    const result = await runDeepResearch({
      goal: "Find information",
      collectedData: ["Found: Off — x (https://twitter.com/x)"],
      currentUrl: "https://www.alphaus.cloud/en",
      model: "test",
      ollama: makeMockOllama("(unused)"),
      callTool: vi.fn(async () => "{}"),
      maxPages: 4,
    });
    expect(result).toBeNull();
  });

  it("falls back to a deterministic stitch when the synth LLM call fails", async () => {
    const collected = [
      "Found: Octo — x (https://www.alphaus.cloud/en/octo)",
    ];
    const callTool = vi.fn(async (name: string) => {
      if (name === "browser_navigate") return JSON.stringify({ ok: true });
      return JSON.stringify({
        pageType: "product",
        overallSummary: "Octo overview",
        focusedContent: "",
        items: [],
      });
    });

    const ollama = {
      generate: vi.fn(async () => {
        throw new Error("LLM down");
      }),
    } as unknown as OllamaClient;

    const result = await runDeepResearch({
      goal: "About Alphaus",
      collectedData: collected,
      currentUrl: "https://www.alphaus.cloud/en",
      model: "test",
      ollama,
      callTool,
      maxPages: 1,
    });

    expect(result).not.toBeNull();
    // Deterministic stitch leaves the per-page summary intact.
    expect(result!.answer).toContain("Octo overview");
    expect(result!.pagesVisited).toBe(1);
  });

  it("treats tool errors as failed visits without crashing", async () => {
    const collected = [
      "Found: Octo — x (https://www.alphaus.cloud/en/octo)",
      "Found: Ripple — y (https://www.alphaus.cloud/en/ripple)",
    ];
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === "browser_navigate" && String(args.url).includes("octo")) {
        return "Error: nav timeout";
      }
      if (name === "browser_navigate") return JSON.stringify({ ok: true });
      return JSON.stringify({
        pageType: "product",
        overallSummary: "Ripple overview",
        focusedContent: "",
        items: [],
      });
    });

    const result = await runDeepResearch({
      goal: "About Alphaus",
      collectedData: collected,
      currentUrl: "https://www.alphaus.cloud/en",
      model: "test",
      ollama: makeMockOllama(
        "## Overview & mission\n- The site offers cost management products.\n- It targets cloud-native finance teams.\n\n## Products & services\n- Ripple billing automation.\n- Octo cost visibility.",
      ),
      callTool,
      maxPages: 2,
    });

    expect(result).not.toBeNull();
    expect(result!.pagesVisited).toBe(1); // only Ripple succeeded
    expect(result!.visited.length).toBe(2);
    expect(result!.visited.find((v) => v.url.includes("octo"))!.ok).toBe(false);
  });

  // Regression: with the Lynk & Co log, every analyze response was junk so all
  // payloads parsed to null. The old code still pushed "(analysis failed)"
  // placeholders into pageSummaries, the LLM returned empty, and the
  // deterministic stitch emitted that failure marker as the user-facing
  // answer. New behavior: return null so the executor falls back to the
  // normal single-call LLM final answer.
  it("returns null when every analyze payload fails to parse", async () => {
    const collected = [
      "Found: Octo — x (https://www.alphaus.cloud/en/octo)",
      "Found: Ripple — y (https://www.alphaus.cloud/en/ripple)",
    ];
    const callTool = vi.fn(async (name: string) => {
      if (name === "browser_navigate") return JSON.stringify({ ok: true });
      // analyze returns an error string that parseAnalyzePayload can't parse.
      return "Error: analyze blew up";
    });
    const result = await runDeepResearch({
      goal: "About Alphaus",
      collectedData: collected,
      currentUrl: "https://www.alphaus.cloud/en",
      model: "test",
      ollama: makeMockOllama("(should never be called)"),
      callTool,
      maxPages: 2,
    });
    expect(result).toBeNull();
  });

  // Regression: even when one page parses but the synth LLM returns an empty
  // string (a common gemma4 failure mode), the answer must NOT pass through
  // as a one-liner "(analysis failed)" stitch.
  it("returns null when the synth LLM produces an empty / non-markdown answer", async () => {
    const collected = ["Found: Octo — x (https://www.alphaus.cloud/en/octo)"];
    const callTool = vi.fn(async (name: string) => {
      if (name === "browser_navigate") return JSON.stringify({ ok: true });
      return JSON.stringify({
        pageType: "product",
        overallSummary: "Octo overview",
        focusedContent: "",
        items: [],
      });
    });
    const ollama = {
      generate: vi.fn(async () => "  "), // empty after trim
    } as unknown as OllamaClient;
    const result = await runDeepResearch({
      goal: "About Alphaus",
      collectedData: collected,
      currentUrl: "https://www.alphaus.cloud/en",
      model: "test",
      ollama,
      callTool,
      maxPages: 1,
    });
    expect(result).toBeNull();
  });

  // Regression for the Lynk & Co URL-pick bug: a generic hub
  // (`/oto-xe-may`) used to be picked over the article slug that actually
  // mentions the entity in the URL. Goal-keyword scoring must flip that.
  it("biases toward URLs whose slug contains goal keywords", async () => {
    const items = [
      // Generic hub — short path, no keyword match.
      { raw: "", headline: "Oto Xe May", snippet: "", url: "https://vnexpress.net/oto-xe-may" },
      // Article that mentions the entity in its slug.
      {
        raw: "",
        headline: "Lynk & Co 08 review",
        snippet: "",
        url: "https://vnexpress.net/lynk-co-08-review-5091471.html",
      },
    ];
    const picked = pickCandidateUrls({
      items,
      currentUrl: "https://vnexpress.net/some-other-page",
      maxPages: 1,
      goalKeywords: deriveGoalKeywords("Find info about Lynk & Co 08 in Vietnam, price in Ho Chi Minh"),
    });
    expect(picked).toEqual(["https://vnexpress.net/lynk-co-08-review-5091471.html"]);
  });
});

describe("deriveGoalKeywords", () => {
  it("lowercases, strips diacritics, drops stopwords, keeps numbers", () => {
    const out = deriveGoalKeywords(
      "Find information about Lynk & Co 08 in Vietnam, current price in Ho Chi Minh",
    );
    expect(out).toContain("lynk");
    expect(out).toContain("co");
    expect(out).toContain("08");
    expect(out).toContain("vietnam");
    expect(out).toContain("ho");
    expect(out).toContain("chi");
    expect(out).toContain("minh");
    // Stopwords filtered.
    expect(out).not.toContain("the");
    expect(out).not.toContain("information");
    expect(out).not.toContain("find");
    expect(out).not.toContain("price");
  });

  it("merges extra entity strings and dedupes", () => {
    const out = deriveGoalKeywords("watch the movie", ["Avatar", "Avatar", "Cinema CGV"]);
    expect(out).toContain("avatar");
    expect(out).toContain("cinema");
    expect(out).toContain("cgv");
    // No dup
    expect(out.filter((x) => x === "avatar").length).toBe(1);
  });

  it("filters short connectives like 'in' and 'its' that previously leaked through", () => {
    const out = deriveGoalKeywords("Lynk & Co 08 in Vietnam and its current price in Ho Chi Minh");
    expect(out).not.toContain("in");
    expect(out).not.toContain("its");
    expect(out).not.toContain("and");
    // Still keeps the actual goal tokens.
    expect(out).toContain("lynk");
    expect(out).toContain("co");
    expect(out).toContain("08");
  });
});

describe("deep-research current-page anchoring (regression: Lynk & Co 08)", () => {
  function makeMockOllama(answer: string): OllamaClient {
    return { generate: vi.fn(async () => answer) } as unknown as OllamaClient;
  }

  // Regression for the bug where the executor analyzed the right page
  // (vnexpress /lynk-co-08-311) but deep-research ignored it, fanned out to
  // the parent listing (/oto-xe-may), and synthesized an answer from the
  // wrong page. The fix: when `currentPagePayload` is provided, it MUST be
  // the first page in the synth evidence.
  it("uses currentPagePayload as primary evidence even when no candidates exist", async () => {
    const callTool = vi.fn(async () => "{}"); // should never be called
    const ollama = {
      generate: vi.fn(async () => "## Summary\n- The car has a price of 1.469 tỷ VND.\n- Available in 3 trims with notable specs.\n\n## Key facts\n- Price: 1.469 tỷ.\n- Manufactured by Lynk & Co.\n- Available in Ho Chi Minh."),
    } as unknown as OllamaClient;

    const result = await runDeepResearch({
      goal: "Find Lynk & Co 08 price in Ho Chi Minh",
      collectedData: [], // no Found items → no candidates
      currentUrl: "https://vnexpress.net/lynk-co-08-311",
      model: "test",
      ollama,
      callTool,
      maxPages: 4,
      currentPagePayload: {
        pageType: "product",
        overallSummary: "Lynk & Co 08 specs and pricing page",
        focusedContent: "Lynk & Co 08 starts at 1.469 tỷ VND in Vietnam.",
        items: [
          { headline: "Price", text: "1.469 tỷ", url: "https://vnexpress.net/lynk-co-08-311#price" },
        ],
      },
    });

    expect(result).not.toBeNull();
    expect(result!.pagesVisited).toBe(1);
    // Synth LLM was called once, and the prompt MUST have included the
    // current page's content as the anchor.
    expect((ollama.generate as any).mock.calls.length).toBe(1);
    const prompt = (ollama.generate as any).mock.calls[0][0].prompt as string;
    expect(prompt).toContain("https://vnexpress.net/lynk-co-08-311");
    expect(prompt).toContain("Lynk & Co 08 starts at 1.469 tỷ VND");
    // The "anchor" hint in the prompt instructs the LLM about the first
    // block being the current page.
    expect(prompt).toContain("currently on");
    // Tool layer was never invoked because there were no candidates.
    expect(callTool).not.toHaveBeenCalled();
  });

  // Hardening: even when fan-out finds extra pages, the current page must
  // appear FIRST in the prompt so direct factual answers come from it.
  it("prepends currentPagePayload before any fanned-out pages", async () => {
    const collected = [
      "Found: Sub-page — extra info (https://vnexpress.net/lynk-co-08-review-9999.html)",
    ];
    const callTool = vi.fn(async (name: string) => {
      if (name === "browser_navigate") return JSON.stringify({ ok: true });
      return JSON.stringify({
        pageType: "article",
        overallSummary: "Review article overview",
        focusedContent: "Review content here.",
        items: [],
      });
    });
    const ollama = {
      generate: vi.fn(async () => "## Summary\n- Direct facts from the anchor page.\n- Plus extras from the review.\n\n## Key facts\n- Price stated as 1.469 tỷ on the spec page."),
    } as unknown as OllamaClient;

    const result = await runDeepResearch({
      goal: "Find Lynk & Co 08 price",
      collectedData: collected,
      currentUrl: "https://vnexpress.net/lynk-co-08-311",
      model: "test",
      ollama,
      callTool,
      maxPages: 2,
      goalKeywords: ["lynk", "co", "08"],
      currentPagePayload: {
        pageType: "product",
        overallSummary: "Spec page overview",
        focusedContent: "ANCHOR_PAGE_TOKEN — Lynk & Co 08 specs.",
        items: [],
      },
    });

    expect(result).not.toBeNull();
    const prompt = (ollama.generate as any).mock.calls[0][0].prompt as string;
    const anchorIdx = prompt.indexOf("ANCHOR_PAGE_TOKEN");
    const reviewIdx = prompt.indexOf("Review content here");
    expect(anchorIdx).toBeGreaterThan(-1);
    expect(reviewIdx).toBeGreaterThan(-1);
    expect(anchorIdx).toBeLessThan(reviewIdx); // current page comes first
    expect(result!.pagesVisited).toBe(2); // anchor + 1 fanned-out
  });
});

describe("pickCandidateUrls parent-path penalty", () => {
  // Regression: from /oto-xe-may/v-car/dong-xe/lynk-co-08-311 the scorer used
  // to pick /oto-xe-may (the parent listing) over actual entity articles. A
  // parent path is always shorter and vaguer than the page we already analyzed
  // — going back up the path tree is never the right drill-in.
  it("rejects candidates whose path is a strict prefix of the current URL's path", () => {
    const items = [
      // Parent listing — should be heavily penalized.
      { raw: "", headline: "Parent listing", snippet: "", url: "https://vnexpress.net/oto-xe-may" },
      // Sibling article on a different sub-path — should win.
      {
        raw: "",
        headline: "Lynk & Co 08 review",
        snippet: "",
        url: "https://vnexpress.net/oto-xe-may/danh-gia/lynk-co-08-5091471.html",
      },
    ];
    const picked = pickCandidateUrls({
      items,
      currentUrl: "https://vnexpress.net/oto-xe-may/v-car/dong-xe/lynk-co-08-311",
      maxPages: 4,
      goalKeywords: ["lynk", "co", "08"],
    });
    expect(picked).not.toContain("https://vnexpress.net/oto-xe-may");
    expect(picked).toContain("https://vnexpress.net/oto-xe-may/danh-gia/lynk-co-08-5091471.html");
  });
});
