import { describe, expect, it, vi } from "vitest";
import { reconcileCandidatesWithLlm, type ExtractionCandidate } from "../../src/dom/llm-dom-extractor.js";

describe("reconcileCandidatesWithLlm (two-pass reconciliation)", () => {
  it("reconciles candidates and picks best with confidence threshold", async () => {
    const candidates: ExtractionCandidate[] = [
      {
        field: "view_count",
        value: "120",
        confidence: 0.3,
        evidence: "120 views",
        chunkId: "chunk-1",
      },
      {
        field: "view_count",
        value: "1,240",
        confidence: 0.92,
        evidence: "1,240 views",
        chunkId: "chunk-2",
      },
      {
        field: "like_count",
        value: "303",
        confidence: 0.85,
        evidence: "303 likes",
        chunkId: "chunk-3",
      },
      {
        field: "upload_date",
        value: "unknown",
        confidence: 0.1,
        evidence: "none",
        chunkId: "chunk-4",
      },
    ];

    const client = {
      generate: vi.fn(async () =>
        JSON.stringify({
          reconciled: [
            {
              field: "view_count",
              value: "1,240",
              confidence: 0.93,
              evidence: "1,240 views visible in primary section",
              sourceChunk: "chunk-2",
              reasoning: "highest confidence candidate from chunk-2",
            },
            {
              field: "like_count",
              value: "303",
              confidence: 0.86,
              evidence: "303 likes visible",
              sourceChunk: "chunk-3",
              reasoning: "consistent high-confidence extraction",
            },
            {
              field: "upload_date",
              value: "unknown",
              confidence: 0.2,
              evidence: "no date found",
              sourceChunk: "none",
              reasoning: "all candidates were unknown",
            },
          ],
        })
      ),
    };

    const result = await reconcileCandidatesWithLlm(
      candidates,
      [
        { key: "view_count", description: "View count" },
        { key: "like_count", description: "Like count" },
        { key: "upload_date", description: "Upload date" },
      ],
      "https://example.test/video",
      client,
      "test-model"
    );

    expect(result.values.view_count).toBe("1,240");
    expect(result.values.like_count).toBe("303");
    expect(result.values.upload_date).toBe("unknown");
    expect(result.reconciled.length).toBe(3);
    expect(result.hasHighConfidence).toBe(false);
  });

  it("detects high confidence when all fields >= 0.7 and known", async () => {
    const candidates: ExtractionCandidate[] = [
      {
        field: "view_count",
        value: "1,240",
        confidence: 0.95,
        evidence: "1,240 views",
        chunkId: "chunk-1",
      },
      {
        field: "like_count",
        value: "303",
        confidence: 0.88,
        evidence: "303 likes",
        chunkId: "chunk-2",
      },
      {
        field: "upload_date",
        value: "Jul 1, 2025",
        confidence: 0.92,
        evidence: "Jul 1, 2025",
        chunkId: "chunk-3",
      },
    ];

    const client = {
      generate: vi.fn(async () =>
        JSON.stringify({
          reconciled: [
            {
              field: "view_count",
              value: "1,240",
              confidence: 0.95,
              evidence: "1,240 views",
              sourceChunk: "chunk-1",
              reasoning: "confirmed",
            },
            {
              field: "like_count",
              value: "303",
              confidence: 0.88,
              evidence: "303 likes",
              sourceChunk: "chunk-2",
              reasoning: "confirmed",
            },
            {
              field: "upload_date",
              value: "Jul 1, 2025",
              confidence: 0.92,
              evidence: "Jul 1, 2025",
              sourceChunk: "chunk-3",
              reasoning: "confirmed",
            },
          ],
        })
      ),
    };

    const result = await reconcileCandidatesWithLlm(
      candidates,
      [
        { key: "view_count", description: "View count" },
        { key: "like_count", description: "Like count" },
        { key: "upload_date", description: "Upload date" },
      ],
      "https://example.test/video",
      client,
      "test-model"
    );

    expect(result.hasHighConfidence).toBe(true);
    expect(result.reconciled.every((r) => r.confidence >= 0.7)).toBe(true);
  });

  it("falls back to deterministic selection on LLM failure", async () => {
    const candidates: ExtractionCandidate[] = [
      {
        field: "view_count",
        value: "1,240",
        confidence: 0.9,
        evidence: "1,240 views",
        chunkId: "chunk-1",
      },
      {
        field: "like_count",
        value: "303",
        confidence: 0.85,
        evidence: "303 likes",
        chunkId: "chunk-2",
      },
    ];

    const client = {
      generate: vi.fn(async () => {
        throw new Error("LLM offline");
      }),
    };

    const result = await reconcileCandidatesWithLlm(
      candidates,
      [
        { key: "view_count", description: "View count" },
        { key: "like_count", description: "Like count" },
      ],
      "https://example.test/video",
      client,
      "test-model"
    );

    expect(result.values.view_count).toBe("1,240");
    expect(result.values.like_count).toBe("303");
    expect(result.reconciled.length).toBe(0);
  });
});
