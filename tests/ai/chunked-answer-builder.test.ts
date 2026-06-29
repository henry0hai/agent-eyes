import { describe, it, expect, vi } from "vitest";
import {
  parseFoundLine,
  extractFoundItems,
  buildChunkedAnswer,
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
});
