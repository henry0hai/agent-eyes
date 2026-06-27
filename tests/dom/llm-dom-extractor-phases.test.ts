import { describe, expect, it, vi } from "vitest";
import {
  computeDomFingerprint,
  createDomFingerprintCache,
  runConsensusExtraction,
  computeFieldSpecificHighConfidence,
  type DomFingerprintCache,
  type ExtractionCandidate,
  type ExtractionField,
} from "../../src/dom/llm-dom-extractor.js";

// ============================================================================
// Phase 4: DOM Fingerprinting & Caching Tests
// ============================================================================

describe("Phase 4: DOM Fingerprinting & Caching", () => {
  it("computes consistent fingerprint for same HTML", () => {
    const html = `
      <html>
        <head><title>Test</title></head>
        <body>
          <div id="main" class="container">
            <h1>Title</h1>
            <p>Content</p>
          </div>
        </body>
      </html>
    `;

    const fp1 = computeDomFingerprint(html);
    const fp2 = computeDomFingerprint(html);

    expect(fp1).toBe(fp2);
    expect(fp1).toMatch(/^[a-z0-9]+$/);
  });

  it("produces different fingerprints for different DOM structures", () => {
    const html1 = `
      <html>
        <body>
          <div id="main"><p>Content</p></div>
        </body>
      </html>
    `;

    const html2 = `
      <html>
        <body>
          <section id="main"><span>Content</span></section>
        </body>
      </html>
    `;

    const fp1 = computeDomFingerprint(html1);
    const fp2 = computeDomFingerprint(html2);

    expect(fp1).not.toBe(fp2);
  });

  it("ignores whitespace and text content changes", () => {
    const html1 = `<div id="main" class="box"><p>Hello</p></div>`;
    const html2 = `<div id="main" class="box"><p>Goodbye</p></div>`;

    const fp1 = computeDomFingerprint(html1);
    const fp2 = computeDomFingerprint(html2);

    expect(fp1).toBe(fp2);
  });

  it("detects class attribute changes", () => {
    const html1 = `<div id="main" class="box"><p>Content</p></div>`;
    const html2 = `<div id="main" class="container"><p>Content</p></div>`;

    const fp1 = computeDomFingerprint(html1);
    const fp2 = computeDomFingerprint(html2);

    expect(fp1).not.toBe(fp2);
  });

  it("creates and uses in-memory cache", () => {
    const cache: DomFingerprintCache = createDomFingerprintCache();

    const result1 = {
      values: { title: "Test" },
      candidates: [],
      chunksAnalyzed: 1,
      reconciled: [],
      hasHighConfidence: true,
    };

    cache.set("url#fingerprint1", result1);

    expect(cache.size()).toBe(1);
    expect(cache.get("url#fingerprint1")).toEqual(result1);
    expect(cache.get("url#fingerprint2")).toBeUndefined();

    cache.clear();
    expect(cache.size()).toBe(0);
  });

  it("stores and retrieves multiple cache entries", () => {
    const cache = createDomFingerprintCache();

    const result1 = {
      values: { title: "Video 1" },
      candidates: [],
      chunksAnalyzed: 1,
      reconciled: [],
      hasHighConfidence: true,
    };

    const result2 = {
      values: { title: "Video 2" },
      candidates: [],
      chunksAnalyzed: 1,
      reconciled: [],
      hasHighConfidence: false,
    };

    cache.set("https://youtube.com/watch?v=abc#fp1", result1);
    cache.set("https://youtube.com/watch?v=xyz#fp2", result2);

    expect(cache.size()).toBe(2);
    expect(cache.get("https://youtube.com/watch?v=abc#fp1")?.values.title).toBe("Video 1");
    expect(cache.get("https://youtube.com/watch?v=xyz#fp2")?.values.title).toBe("Video 2");
  });
});

// ============================================================================
// Phase 3: Consensus Voting Tests
// ============================================================================

describe("Phase 3: Consensus Voting", () => {
  it("runs consensus extraction with multiple reconciliation rounds", async () => {
    const html = `
      <div>
        <span class="view-count">1,240 views</span>
        <span class="like-count">303 likes</span>
        <span class="date">Jul 1, 2025</span>
      </div>
    `;

    let callCount = 0;
    const client = {
      generate: vi.fn(async (options) => {
        callCount++;

        if (options.system?.includes("extract structured")) {
          return JSON.stringify({
            candidates: [
              {
                field: "view_count",
                value: "1,240",
                confidence: 0.85,
                evidence: "1,240 views",
              },
              {
                field: "like_count",
                value: "303",
                confidence: 0.88,
                evidence: "303 likes",
              },
              {
                field: "upload_date",
                value: "Jul 1, 2025",
                confidence: 0.82,
                evidence: "Jul 1, 2025",
              },
            ],
          });
        } else {
          const offset = ((callCount - 1) % 3) * 0.02;
          return JSON.stringify({
            reconciled: [
              {
                field: "view_count",
                value: "1,240",
                confidence: 0.88 + offset,
                evidence: "1,240 views",
                sourceChunk: "chunk-1",
                reasoning: "views confirmed",
              },
              {
                field: "like_count",
                value: "303",
                confidence: 0.85 + offset,
                evidence: "303 likes",
                sourceChunk: "chunk-2",
                reasoning: "likes confirmed",
              },
              {
                field: "upload_date",
                value: "Jul 1, 2025",
                confidence: 0.83 + offset,
                evidence: "Jul 1, 2025",
                sourceChunk: "chunk-3",
                reasoning: "date confirmed",
              },
            ],
          });
        }
      }),
    };

    const input = {
      html,
      url: "https://example.test/video",
      model: "test-model",
      fields: [
        { key: "view_count", description: "View count" },
        { key: "like_count", description: "Like count" },
        { key: "upload_date", description: "Upload date" },
      ] as ExtractionField[],
      client: client as any,
      consensusRuns: 3,
    };

    const result = await runConsensusExtraction(input);

    expect(result.values.view_count).toBe("1,240");
    expect(result.values.like_count).toBe("303");
    expect(result.values.upload_date).toBe("Jul 1, 2025");
    expect(result.consensusVotes).toBeDefined();
    expect(result.consensusVotes?.length).toBe(3);
  });

  it("detects unanimous consensus", async () => {
    const html = "<div>Content</div>";

    const client = {
      generate: vi.fn(async (options) => {
        if (options.system?.includes("extract structured")) {
          return JSON.stringify({
            candidates: [
              {
                field: "title",
                value: "Test Title",
                confidence: 0.9,
                evidence: "Test Title",
              },
            ],
          });
        } else {
          return JSON.stringify({
            reconciled: [
              {
                field: "title",
                value: "Test Title",
                confidence: 0.95,
                evidence: "Test Title",
                sourceChunk: "chunk-1",
                reasoning: "confirmed",
              },
            ],
          });
        }
      }),
    };

    const input = {
      html,
      url: "https://example.test",
      model: "test-model",
      fields: [{ key: "title", description: "Title" }] as ExtractionField[],
      client: client as any,
      consensusRuns: 3,
    };

    const result = await runConsensusExtraction(input);

    const titleVote = result.consensusVotes?.find((v) => v.field === "title");
    expect(titleVote?.agreedValue).toBe(true);
    expect(titleVote?.voteCount).toBe(3);
    expect(titleVote?.totalRuns).toBe(3);
  });

  it("tracks vote counts for conflicting results", async () => {
    const html = "<div>Content</div>";

    let callCount = 0;
    const client = {
      generate: vi.fn(async (options) => {
        callCount++;
        if (options.system?.includes("extract structured")) {
          return JSON.stringify({
            candidates: [
              {
                field: "choice",
                value: callCount <= 2 ? "Option A" : "Option B",
                confidence: 0.8,
                evidence: "choice",
              },
            ],
          });
        } else {
          const value = callCount <= 2 ? "Option A" : "Option B";
          return JSON.stringify({
            reconciled: [
              {
                field: "choice",
                value,
                confidence: 0.8,
                evidence: "choice",
                sourceChunk: "chunk-1",
                reasoning: "selected",
              },
            ],
          });
        }
      }),
    };

    const input = {
      html,
      url: "https://example.test",
      model: "test-model",
      fields: [{ key: "choice", description: "Choice" }] as ExtractionField[],
      client: client as any,
      consensusRuns: 3,
    };

    const result = await runConsensusExtraction(input);

    const choice = result.consensusVotes?.find((v) => v.field === "choice");
    expect(choice?.voteCount).toBe(2);
    expect(choice?.totalRuns).toBe(3);
    expect(choice?.agreedValue).toBe(false);
  });
});

// ============================================================================
// Phase 5: Field-specific Confidence Thresholds Tests
// ============================================================================

describe("Phase 5: Field-specific Confidence Thresholds", () => {
  it("applies field-specific minimum confidence", () => {
    const reconciled = [
      {
        field: "view_count",
        confidence: 0.8,
        value: "1,240",
      },
      {
        field: "upload_date",
        confidence: 0.65,
        value: "Jul 1, 2025",
      },
    ];

    const fields: ExtractionField[] = [
      {
        key: "view_count",
        description: "View count",
        minConfidence: 0.9,
        criticality: "high",
      },
      {
        key: "upload_date",
        description: "Upload date",
        minConfidence: 0.6,
        criticality: "low",
      },
    ];

    const highConfidence = computeFieldSpecificHighConfidence(
      reconciled as any,
      fields
    );

    expect(highConfidence).toBe(false);
  });

  it("meets high confidence when all fields exceed thresholds", () => {
    const reconciled = [
      {
        field: "view_count",
        confidence: 0.95,
        value: "1,240",
      },
      {
        field: "like_count",
        confidence: 0.88,
        value: "303",
      },
      {
        field: "upload_date",
        confidence: 0.92,
        value: "Jul 1, 2025",
      },
    ];

    const fields: ExtractionField[] = [
      {
        key: "view_count",
        description: "View count",
        minConfidence: 0.9,
        criticality: "high",
      },
      {
        key: "like_count",
        description: "Like count",
        minConfidence: 0.7,
        criticality: "medium",
      },
      {
        key: "upload_date",
        description: "Upload date",
        minConfidence: 0.8,
        criticality: "high",
      },
    ];

    const highConfidence = computeFieldSpecificHighConfidence(
      reconciled as any,
      fields
    );

    expect(highConfidence).toBe(true);
  });

  it("rejects unknown values even with high confidence score", () => {
    const reconciled = [
      {
        field: "title",
        confidence: 0.99,
        value: "unknown",
      },
    ];

    const fields: ExtractionField[] = [
      {
        key: "title",
        description: "Title",
        minConfidence: 0.7,
        criticality: "high",
      },
    ];

    const highConfidence = computeFieldSpecificHighConfidence(
      reconciled as any,
      fields
    );

    expect(highConfidence).toBe(false);
  });

  it("uses default 0.7 threshold when minConfidence not specified", () => {
    const reconciled = [
      {
        field: "field1",
        confidence: 0.65,
        value: "value1",
      },
      {
        field: "field2",
        confidence: 0.75,
        value: "value2",
      },
    ];

    const fields: ExtractionField[] = [
      {
        key: "field1",
        description: "Field 1",
      },
      {
        key: "field2",
        description: "Field 2",
      },
    ];

    const highConfidence = computeFieldSpecificHighConfidence(
      reconciled as any,
      fields
    );

    expect(highConfidence).toBe(false);
  });

  it("correctly handles mixed criticality levels", () => {
    const reconciled = [
      {
        field: "critical_field",
        confidence: 0.95,
        value: "important",
      },
      {
        field: "optional_field",
        confidence: 0.5,
        value: "extra",
      },
    ];

    const fields: ExtractionField[] = [
      {
        key: "critical_field",
        description: "Critical",
        minConfidence: 0.9,
        criticality: "high",
      },
      {
        key: "optional_field",
        description: "Optional",
        minConfidence: 0.3,
        criticality: "low",
      },
    ];

    const highConfidence = computeFieldSpecificHighConfidence(
      reconciled as any,
      fields
    );

    expect(highConfidence).toBe(true);
  });
});

// ============================================================================
// Integration Tests: Phase 3 + Phase 4 + Phase 5 Combined
// ============================================================================

describe("Phase 3+4+5 Integration", () => {
  it("uses cache to skip re-extraction when fingerprint matches", () => {
    const html = `
      <html>
        <body id="body1" class="yt">
          <div>Content</div>
        </body>
      </html>
    `;

    const cache = createDomFingerprintCache();
    const fingerprint = computeDomFingerprint(html);
    const cacheKey = `https://example.test#${fingerprint}`;

    const cachedResult = {
      values: { title: "Cached" },
      candidates: [],
      chunksAnalyzed: 1,
      reconciled: [],
      hasHighConfidence: true,
    };

    cache.set(cacheKey, cachedResult);

    const retrieved = cache.get(cacheKey);
    expect(retrieved?.values.title).toBe("Cached");
  });

  it("applies field-specific thresholds in consensus voting", () => {
    const reconciled = [
      {
        field: "view_count",
        confidence: 0.85,
        value: "1,240",
        voteCount: 3,
        totalRuns: 3,
        agreedValue: true,
      },
      {
        field: "like_count",
        confidence: 0.92,
        value: "303",
        voteCount: 3,
        totalRuns: 3,
        agreedValue: true,
      },
    ];

    const fields: ExtractionField[] = [
      {
        key: "view_count",
        description: "View count",
        minConfidence: 0.9,
        criticality: "high",
      },
      {
        key: "like_count",
        description: "Like count",
        minConfidence: 0.85,
        criticality: "high",
      },
    ];

    const highConfidence = computeFieldSpecificHighConfidence(
      reconciled as any,
      fields
    );

    expect(highConfidence).toBe(false);
  });
});
