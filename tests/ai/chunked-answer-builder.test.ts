import { describe, expect, it, vi } from "vitest";
import {
  buildChunkedAnswer,
  extractFoundItems,
  parseFoundLine,
  parseRenderedEntries,
  reconcileRenderedChunk,
} from "../../src/ai/chunked-answer-builder.js";
import type { OllamaClient } from "../../src/ai/ollama-client.js";

describe("parseFoundLine", () => {
  it("parses headline + snippet + url", () => {
    const line = "Found: Iran tuyên bố — Bài viết đưa tin về việc Iran (https://vnexpress.net/iran-5090904.html)";
    const parsed = parseFoundLine(line);
    expect(parsed).not.toBeNull();
    expect(parsed!.headline).toBe("Iran tuyên bố");
    expect(parsed!.snippet).toBe("Bài viết đưa tin về việc Iran");
    expect(parsed!.url).toBe("https://vnexpress.net/iran-5090904.html");
  });

  it("parses headline + url only (no snippet)", () => {
    const line = "Found: Some Headline (https://example.com/a)";
    const parsed = parseFoundLine(line);
    expect(parsed).not.toBeNull();
    expect(parsed!.headline).toBe("Some Headline");
    expect(parsed!.snippet).toBe("");
    expect(parsed!.url).toBe("https://example.com/a");
  });

  it("parses headline only", () => {
    const line = "Found: Just a headline";
    const parsed = parseFoundLine(line);
    expect(parsed).not.toBeNull();
    expect(parsed!.headline).toBe("Just a headline");
    expect(parsed!.url).toBe("");
    expect(parsed!.snippet).toBe("");
  });

  it("returns null for non-Found lines", () => {
    expect(parseFoundLine("Page \"x\": summary text")).toBeNull();
    expect(parseFoundLine("some random fact")).toBeNull();
    expect(parseFoundLine("")).toBeNull();
  });
});

describe("extractFoundItems", () => {
  it("returns only parseable Found lines, preserving order", () => {
    const collected = [
      "Page \"https://x\": overall summary",
      "Found: First — desc one (https://x/1)",
      "some other fact",
      "Found: Second — desc two (https://x/2)",
    ];
    const items = extractFoundItems(collected);
    expect(items).toHaveLength(2);
    expect(items[0].headline).toBe("First");
    expect(items[1].headline).toBe("Second");
  });
});

describe("buildChunkedAnswer", () => {
  function makeMockOllama(responses: string[]): OllamaClient {
    let i = 0;
    return {
      generate: vi.fn(async () => {
        const r = responses[i] ?? responses[responses.length - 1];
        i += 1;
        return r;
      }),
    } as unknown as OllamaClient;
  }

  it("returns null when fewer than 2 Found items", async () => {
    const result = await buildChunkedAnswer({
      goal: "x",
      collectedData: ["Found: only one (https://a)"],
      model: "test",
      ollama: makeMockOllama(["unused"]),
    });
    expect(result).toBeNull();
  });

  it("formats items in batches and concatenates", async () => {
    const collected = [
      "Found: H1 — S1 (https://a/1)",
      "Found: H2 — S2 (https://a/2)",
      "Found: H3 — S3 (https://a/3)",
      "Found: H4 — S4 (https://a/4)",
    ];
    const ollama = makeMockOllama([
      "Here are 4 items:",          // intro
      "1. **H1**\n   S1\n   Source: https://a/1\n\n2. **H2**\n   S2\n   Source: https://a/2\n\n3. **H3**\n   S3\n   Source: https://a/3", // batch 1
      "4. **H4**\n   S4\n   Source: https://a/4", // batch 2
    ]);

    const result = await buildChunkedAnswer({
      goal: "List 4 items",
      collectedData: collected,
      model: "test",
      ollama,
      batchSize: 3,
      includeIntro: true,
    });

    expect(result).not.toBeNull();
    expect(result!.itemCount).toBe(4);
    expect(result!.llmCallCount).toBe(3); // intro + 2 batches
    expect(result!.answer).toContain("**H1**");
    expect(result!.answer).toContain("**H4**");
    expect(result!.answer).toContain("https://a/4");
  });

  it("falls back to deterministic formatting when LLM chunk fails", async () => {
    const collected = [
      "Found: A — descA (https://x/a)",
      "Found: B — descB (https://x/b)",
    ];
    const ollama = {
      generate: vi
        .fn()
        .mockResolvedValueOnce("Intro text")
        .mockRejectedValueOnce(new Error("LLM down")),
    } as unknown as OllamaClient;

    const result = await buildChunkedAnswer({
      goal: "List items",
      collectedData: collected,
      model: "test",
      ollama,
      batchSize: 3,
      includeIntro: true,
    });

    expect(result).not.toBeNull();
    expect(result!.itemCount).toBe(2);
    expect(result!.hadFallbacks).toBe(true);
    expect(result!.answer).toContain("**A**");
    expect(result!.answer).toContain("**B**");
    expect(result!.answer).toContain("Source: https://x/a");
  });

  it("truncates fallback snippets at a word boundary", async () => {
    const longSnippet = "This snippet is intentionally long so the deterministic fallback formatter must cut it cleanly at a word boundary instead of slicing through the middle of a word or sentence fragment while keeping the result readable for the final answer output.";
    const collected = [
      `Found: A — ${longSnippet} (https://x/a)`,
      "Found: B — descB (https://x/b)",
    ];
    const ollama = {
      generate: vi
        .fn()
        .mockResolvedValueOnce("Intro text")
        .mockRejectedValueOnce(new Error("LLM down")),
    } as unknown as OllamaClient;

    const result = await buildChunkedAnswer({
      goal: "List items",
      collectedData: collected,
      model: "test",
      ollama,
      batchSize: 3,
      includeIntro: true,
    });

    expect(result).not.toBeNull();
    expect(result!.answer).toContain("...");
    expect(result!.answer).not.toContain("fragm...");
  });

  it("does not depend on total item count fitting in num_predict (large input)", async () => {
    // 50 items — way beyond any single-call num_predict budget
    const collected = Array.from({ length: 50 }, (_, i) =>
      `Found: Headline${i + 1} — Snippet text ${i + 1} (https://site/${i + 1})`,
    );
    // Mock returns a short stub for every call — proves we're not asking for everything in one shot
    const ollama = {
      generate: vi.fn(async (opts: any) => {
        if (opts.system?.includes("opening sentence")) return "Here are 50 items.";
        // Echo back the item numbers extracted from the prompt
        const startMatch = opts.prompt.match(/formatting items (\d+)/);
        const start = startMatch ? Number(startMatch[1]) : 1;
        return `${start}. **stub**\n   stub\n   Source: stub`;
      }),
    } as unknown as OllamaClient;

    const result = await buildChunkedAnswer({
      goal: "List 50 items",
      collectedData: collected,
      model: "test",
      ollama,
      batchSize: 5,
      includeIntro: true,
    });

    expect(result).not.toBeNull();
    expect(result!.itemCount).toBe(50);
    // 1 intro + ceil(50/5) = 10 batches → 11 LLM calls
    expect(result!.llmCallCount).toBe(11);
  });

  it("dedupes items by URL before slicing to maxItems so a replacement gets pulled in", async () => {
    // 11 items where the FIRST and SEVENTH share the same URL. Without
    // dedup, slicing to maxItems=10 would render the duplicate at position 7
    // and drop item 11 (the post-run evaluator would then flag "1 duplicate").
    // With dedup, the duplicate is removed up front and item 11 fills the slot.
    const collected = [
      "Found: Dup-A — first occurrence (https://example.com/article-a)",
      "Found: Item 2 — s2 (https://example.com/article-2)",
      "Found: Item 3 — s3 (https://example.com/article-3)",
      "Found: Item 4 — s4 (https://example.com/article-4)",
      "Found: Item 5 — s5 (https://example.com/article-5)",
      "Found: Item 6 — s6 (https://example.com/article-6)",
      "Found: Dup-A again — second occurrence (https://example.com/article-a)",
      "Found: Item 8 — s8 (https://example.com/article-8)",
      "Found: Item 9 — s9 (https://example.com/article-9)",
      "Found: Item 10 — s10 (https://example.com/article-10)",
      "Found: Item 11 — s11 (https://example.com/article-11)",
    ];
    const progress: string[] = [];
    const ollama = {
      generate: vi.fn(async (opts: any) => {
        // Echo headlines + URLs as-is for verification.
        const lines = (opts.prompt.match(/Headline: .+/g) || []) as string[];
        const urls = (opts.prompt.match(/URL: \S+/g) || []) as string[];
        return lines
          .map((h, i) => `${i + 1}. **${h.replace("Headline: ", "")}**\n   stub\n   Source: ${(urls[i] ?? "URL: stub").replace("URL: ", "")}`)
          .join("\n\n");
      }),
    } as unknown as OllamaClient;

    const result = await buildChunkedAnswer({
      goal: "List 10 articles",
      collectedData: collected,
      model: "test",
      ollama,
      batchSize: 5,
      maxItems: 10,
      includeIntro: false,
      onProgress: (m) => progress.push(m),
    });

    expect(result).not.toBeNull();
    expect(result!.itemCount).toBe(10);
    // Item 11 should have been pulled in to replace the dropped duplicate.
    expect(result!.answer).toContain("https://example.com/article-11");
    // The duplicate URL should appear EXACTLY once in the final answer.
    const dupOccurrences = result!.answer.match(/article-a/g) || [];
    expect(dupOccurrences.length).toBe(1);
    // The dedup log line should be emitted.
    expect(progress.some((m) => m.includes("duplicate-URL"))).toBe(true);
  });

  it("URL dedup is case-insensitive", async () => {
    const collected = [
      "Found: First — s (https://example.com/Article)",
      "Found: Second — s (https://other.com/x)",
      "Found: Third dup — s (https://EXAMPLE.com/article)",
    ];
    const ollama = {
      generate: vi.fn(async () => "1. **stub**\n   stub\n   Source: stub"),
    } as unknown as OllamaClient;

    const result = await buildChunkedAnswer({
      goal: "List items",
      collectedData: collected,
      model: "test",
      ollama,
      batchSize: 5,
      includeIntro: false,
    });

    expect(result).not.toBeNull();
    // 3 inputs - 1 case-insensitive duplicate = 2 items rendered.
    expect(result!.itemCount).toBe(2);
  });
});

describe("parseRenderedEntries", () => {
  it("splits a chunk on N. markers and keeps multiline entries together", () => {
    const text = `1. **Foo**\n   desc one\n   Source: https://a/1\n\n2. **Bar**\n   desc two\n   Source: https://a/2`;
    const parsed = parseRenderedEntries(text);
    expect(parsed.size).toBe(2);
    expect(parsed.get(1)).toContain("**Foo**");
    expect(parsed.get(1)).toContain("https://a/1");
    expect(parsed.get(2)).toContain("**Bar**");
  });

  it("preserves the first occurrence when the LLM duplicates a number", () => {
    const text = `3. **First**\n   x\n   Source: https://a/3\n\n3. **Dupe**\n   y\n   Source: https://a/3b`;
    const parsed = parseRenderedEntries(text);
    expect(parsed.size).toBe(1);
    expect(parsed.get(3)).toContain("**First**");
  });
});

describe("reconcileRenderedChunk", () => {
  const items = [
    { raw: "", headline: "H1", snippet: "S1", url: "https://a/1" },
    { raw: "", headline: "H2", snippet: "S2", url: "https://a/2" },
    { raw: "", headline: "H3", snippet: "S3", url: "https://a/3" },
  ];

  it("passes through a well-formed LLM chunk unchanged in spirit", () => {
    const raw = items
      .map((it, i) => `${i + 1}. **${it.headline}**\n   ${it.snippet}\n   Source: ${it.url}`)
      .join("\n\n");
    const out = reconcileRenderedChunk({ rawLlmOutput: raw, items, startNumber: 1 });
    expect(out.usedFallback).toBe(false);
    expect(out.text).toContain("**H1**");
    expect(out.text).toContain("**H2**");
    expect(out.text).toContain("**H3**");
    // Numbering is preserved 1..3 in order.
    expect(out.text.indexOf("1.")).toBeLessThan(out.text.indexOf("2."));
    expect(out.text.indexOf("2.")).toBeLessThan(out.text.indexOf("3."));
  });

  it("splices a deterministic entry when the LLM skips one", () => {
    // LLM emitted #1 and #3 but skipped #2 entirely.
    const raw =
      `1. **H1**\n   S1\n   Source: https://a/1\n\n` +
      `3. **H3**\n   S3\n   Source: https://a/3`;
    const out = reconcileRenderedChunk({ rawLlmOutput: raw, items, startNumber: 1 });
    expect(out.usedFallback).toBe(true);
    expect(out.text).toContain("2. **H2**");
    expect(out.text).toContain("https://a/2");
    // Order is enforced (1 → 2 → 3) even though LLM emitted out of order.
    expect(out.text.indexOf("1.")).toBeLessThan(out.text.indexOf("2."));
    expect(out.text.indexOf("2.")).toBeLessThan(out.text.indexOf("3."));
  });

  it("replaces an entry whose Source: URL doesn't match the source item", () => {
    // LLM hallucinated a wrong URL for #2 — caught by URL pairing check.
    const raw =
      `1. **H1**\n   S1\n   Source: https://a/1\n\n` +
      `2. **H2**\n   S2\n   Source: https://WRONG/zzz\n\n` +
      `3. **H3**\n   S3\n   Source: https://a/3`;
    const out = reconcileRenderedChunk({ rawLlmOutput: raw, items, startNumber: 1 });
    expect(out.usedFallback).toBe(true);
    expect(out.text).not.toContain("https://WRONG/zzz");
    expect(out.text).toContain("https://a/2");
  });

  it("falls back entirely when LLM emits zero recognizable entries", () => {
    const out = reconcileRenderedChunk({
      rawLlmOutput: "Here is a summary in prose without any numbering at all.",
      items,
      startNumber: 1,
    });
    expect(out.usedFallback).toBe(true);
    expect(out.text).toContain("1. **H1**");
    expect(out.text).toContain("2. **H2**");
    expect(out.text).toContain("3. **H3**");
  });

  it("renumbers correctly when startNumber > 1", () => {
    const raw = `6. **H1**\n   S1\n   Source: https://a/1\n\n7. **H2**\n   S2\n   Source: https://a/2`;
    const out = reconcileRenderedChunk({
      rawLlmOutput: raw,
      items: items.slice(0, 2),
      startNumber: 6,
    });
    expect(out.usedFallback).toBe(false);
    expect(out.text).toContain("6. **H1**");
    expect(out.text).toContain("7. **H2**");
    expect(out.text).not.toContain("1. **H1**");
  });
});

describe("buildChunkedAnswer style-anchor wiring", () => {
  it("passes the previous chunk's last entry into the next chunk prompt", async () => {
    const collected = [
      "Found: A — descA (https://x/a)",
      "Found: B — descB (https://x/b)",
      "Found: C — descC (https://x/c)",
      "Found: D — descD (https://x/d)",
    ];
    const calls: Array<{ system?: string; prompt: string }> = [];
    const ollama = {
      generate: vi.fn(async (opts: any) => {
        calls.push({ system: opts.system, prompt: opts.prompt });
        const startMatch = opts.prompt.match(/formatting items (\d+)/);
        const start = startMatch ? Number(startMatch[1]) : 1;
        // Well-formed batch with a known last entry so the anchor is non-empty.
        if (start === 1) {
          return `1. **A**\n   descA\n   Source: https://x/a\n\n2. **B**\n   descB\n   Source: https://x/b`;
        }
        return `3. **C**\n   descC\n   Source: https://x/c\n\n4. **D**\n   descD\n   Source: https://x/d`;
      }),
    } as unknown as OllamaClient;

    const result = await buildChunkedAnswer({
      goal: "List 4 items",
      collectedData: collected,
      model: "test",
      ollama,
      batchSize: 2,
      includeIntro: false,
    });

    expect(result).not.toBeNull();
    expect(result!.itemCount).toBe(4);
    // First chunk: no style anchor yet.
    expect(calls[0].prompt).not.toContain("Reference for style");
    // Second chunk: must reference the last well-formed entry of chunk 1.
    expect(calls[1].prompt).toContain("Reference for style");
    expect(calls[1].prompt).toContain("**B**");
    expect(calls[1].prompt).toContain("https://x/b");
  });
});
