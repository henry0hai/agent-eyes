import { describe, expect, it, vi } from "vitest";
import { extractFieldsFromDomWithLlm } from "../../src/dom/llm-dom-extractor.js";

function makeBlock(marker: string): string {
  const filler = " lorem ipsum dolor sit amet ".repeat(12);
  return `<div>${marker}${filler}</div>`;
}

describe("extractFieldsFromDomWithLlm", () => {
  it("merges chunk candidates and picks highest-confidence known value", async () => {
    const html = `
      <html>
        <head><title>Video Page</title></head>
        <body>
          ${makeBlock("VIEW_MARKER_LOW")}
          ${makeBlock("VIEW_MARKER_HIGH")}
          ${makeBlock("LIKE_MARKER")}
          ${makeBlock("DATE_MARKER")}
        </body>
      </html>
    `;

    const client = {
      generate: vi.fn(async ({ prompt }: { prompt: string }) => {
        if (prompt.includes("VIEW_MARKER_LOW")) {
          return JSON.stringify({
            candidates: [
              { field: "view_count", value: "120", confidence: 0.31, evidence: "120 views" },
              { field: "like_count", value: "unknown", confidence: 0.2, evidence: "none" },
              { field: "upload_date", value: "unknown", confidence: 0.2, evidence: "none" },
            ],
          });
        }

        if (prompt.includes("VIEW_MARKER_HIGH")) {
          return JSON.stringify({
            candidates: [
              { field: "view_count", value: "1,240", confidence: 0.92, evidence: "1,240 views" },
              { field: "like_count", value: "unknown", confidence: 0.2, evidence: "none" },
              { field: "upload_date", value: "unknown", confidence: 0.2, evidence: "none" },
            ],
          });
        }

        if (prompt.includes("LIKE_MARKER")) {
          return JSON.stringify({
            candidates: [
              { field: "view_count", value: "unknown", confidence: 0.2, evidence: "none" },
              { field: "like_count", value: "303", confidence: 0.86, evidence: "303 likes" },
              { field: "upload_date", value: "unknown", confidence: 0.2, evidence: "none" },
            ],
          });
        }

        if (prompt.includes("DATE_MARKER")) {
          return JSON.stringify({
            candidates: [
              { field: "view_count", value: "unknown", confidence: 0.2, evidence: "none" },
              { field: "like_count", value: "unknown", confidence: 0.2, evidence: "none" },
              { field: "upload_date", value: "Jul 1, 2025", confidence: 0.79, evidence: "Jul 1, 2025" },
            ],
          });
        }

        return JSON.stringify({
          candidates: [
            { field: "view_count", value: "unknown", confidence: 0, evidence: "none" },
            { field: "like_count", value: "unknown", confidence: 0, evidence: "none" },
            { field: "upload_date", value: "unknown", confidence: 0, evidence: "none" },
          ],
        });
      }),
    };

    const result = await extractFieldsFromDomWithLlm({
      html,
      url: "https://example.test/watch?v=abc",
      model: "test-model",
      client,
      fields: [
        { key: "view_count", description: "View count" },
        { key: "like_count", description: "Like count" },
        { key: "upload_date", description: "Upload date" },
      ],
      maxChunks: 8,
      chunkSizeChars: 260,
      chunkOverlapChars: 40,
    });

    expect(result.values.view_count).toBe("1,240");
    expect(result.values.like_count).toBe("303");
    expect(result.values.upload_date).toBe("Jul 1, 2025");
    expect(result.candidates.length).toBeGreaterThan(0);
    expect(result.chunksAnalyzed).toBeGreaterThan(0);
  });

  it("returns unknown values when model output is invalid", async () => {
    const client = {
      generate: vi.fn(async () => "not-json"),
    };

    const result = await extractFieldsFromDomWithLlm({
      html: "<html><body><div>hello</div></body></html>",
      url: "https://example.test",
      model: "test-model",
      client,
      fields: [
        { key: "view_count", description: "View count" },
        { key: "like_count", description: "Like count" },
      ],
      maxChunks: 2,
      chunkSizeChars: 120,
      chunkOverlapChars: 20,
    });

    expect(result.values.view_count).toBe("unknown");
    expect(result.values.like_count).toBe("unknown");
  });

  it("respects maxChunks to control token usage", async () => {
    const html = `
      <html><body>
        ${makeBlock("CHUNK_A")}
        ${makeBlock("CHUNK_B")}
        ${makeBlock("CHUNK_C")}
        ${makeBlock("CHUNK_D")}
      </body></html>
    `;

    const client = {
      generate: vi.fn(async () => JSON.stringify({ candidates: [] })),
    };

    await extractFieldsFromDomWithLlm({
      html,
      url: "https://example.test",
      model: "test-model",
      client,
      fields: [{ key: "view_count", description: "View count" }],
      maxChunks: 2,
      chunkSizeChars: 240,
      chunkOverlapChars: 30,
    });

    expect(client.generate).toHaveBeenCalledTimes(2);
  });
});
