import { load } from "cheerio";

export interface ExtractionField {
  key: string;
  description: string;
  minConfidence?: number;
  criticality?: "high" | "medium" | "low";
}

export interface ExtractionCandidate {
  field: string;
  value: string;
  confidence: number;
  evidence: string;
  chunkId: string;
}

export interface DomExtractionResult {
  values: Record<string, string>;
  candidates: ExtractionCandidate[];
  chunksAnalyzed: number;
}

export interface ReconciliationResult {
  field: string;
  value: string;
  confidence: number;
  evidence: string;
  sourceChunk: string;
  reasoning: string;
}

export interface EnrichedExtractionResult extends DomExtractionResult {
  reconciled: ReconciliationResult[];
  hasHighConfidence: boolean;
  consensusVotes?: ConsensusVoteResult[];
  cacheHit?: boolean;
}

export interface ConsensusVoteResult {
  field: string;
  value: string;
  confidence: number;
  voteCount: number;
  totalRuns: number;
  agreedValue: boolean;
}

export interface DomFingerprintCache {
  set(key: string, result: EnrichedExtractionResult): void;
  get(key: string): EnrichedExtractionResult | undefined;
  clear(): void;
  size(): number;
}

export interface ConsensusExtractionInput extends ExtractFieldsFromDomInput {
  consensusRuns?: number;
  cache?: DomFingerprintCache;
}

export interface LlmGenerateClient {
  generate: (options: {
    model: string;
    prompt: string;
    system?: string;
    temperature?: number;
  }) => Promise<string>;
}

export interface ExtractFieldsFromDomInput {
  html: string;
  url: string;
  model: string;
  fields: ExtractionField[];
  client: LlmGenerateClient;
  maxChunks?: number;
  chunkSizeChars?: number;
  chunkOverlapChars?: number;
  cache?: DomFingerprintCache;
}

interface DomChunk {
  id: string;
  sourceHint: string;
  content: string;
}

interface RawChunkResponse {
  candidates?: Array<{
    field?: unknown;
    value?: unknown;
    confidence?: unknown;
    evidence?: unknown;
  }>;
}

const EXTRACT_SYSTEM_PROMPT = `You extract structured information from HTML snippets.

Return JSON only in this exact shape:
{
  "candidates": [
    {
      "field": "field_key",
      "value": "string value or unknown",
      "confidence": 0.0,
      "evidence": "short evidence from the chunk"
    }
  ]
}

Rules:
- Do not return markdown or any extra text.
- confidence must be a number between 0 and 1.
- If a field is missing, return value "unknown" for that field.
- Evidence must quote text visible in the chunk.`;

const REMOVED_SELECTORS = [
  "script",
  "style",
  "svg",
  "noscript",
  "template",
  "iframe",
  "canvas",
  "img",
  "video",
  "source",
  "track",
];

const HIDDEN_SELECTORS = [
  "[hidden]",
  "[aria-hidden='true']",
  "[style*='display:none']",
  "[style*='display: none']",
  "[style*='visibility:hidden']",
  "[style*='visibility: hidden']",
];

const CONTENT_BLOCK_SELECTORS = [
  "ytd-watch-metadata",
  "#primary",
  "#info",
  "#meta",
  "main",
  "article",
  "section",
  "div",
];

const ATTR_KEEP = new Set([
  "id",
  "class",
  "href",
  "title",
  "aria-label",
  "datetime",
  "itemprop",
  "content",
]);

function sanitizeHtml(html: string): string {
  const $ = load(html);

  for (const sel of REMOVED_SELECTORS) {
    $(sel).remove();
  }
  for (const sel of HIDDEN_SELECTORS) {
    $(sel).remove();
  }

  for (const el of $("*").toArray()) {
    if (!("attribs" in el) || !el.attribs) {
      continue;
    }
    for (const key of Object.keys(el.attribs)) {
      if (!ATTR_KEEP.has(key)) {
        $(el).removeAttr(key);
      }
    }
  }

  return $.html();
}

function chunkText(content: string, chunkSizeChars: number, overlapChars: number): string[] {
  if (content.length <= chunkSizeChars) {
    return [content];
  }

  const chunks: string[] = [];
  const safeOverlap = Math.max(0, Math.min(overlapChars, Math.floor(chunkSizeChars / 3)));
  let start = 0;

  while (start < content.length) {
    const end = Math.min(content.length, start + chunkSizeChars);
    chunks.push(content.slice(start, end));

    if (end >= content.length) {
      break;
    }

    start = end - safeOverlap;
  }

  return chunks;
}

function buildDomChunks(
  html: string,
  maxChunks: number,
  chunkSizeChars: number,
  chunkOverlapChars: number,
): DomChunk[] {
  const $ = load(html);
  const chunks: DomChunk[] = [];
  const seen = new Set<string>();

  const titleText = $("title").first().text().trim();
  if (titleText) {
    chunks.push({
      id: "chunk-title-1",
      sourceHint: "title",
      content: `<title>${titleText}</title>`,
    });
  }

  const metas = $("meta[name],meta[property],meta[itemprop]")
    .toArray()
    .slice(0, 30)
    .map((el) => $.html(el))
    .join("\n");
  if (metas.trim()) {
    chunks.push({
      id: `chunk-meta-${chunks.length + 1}`,
      sourceHint: "meta",
      content: metas,
    });
  }

  for (const selector of CONTENT_BLOCK_SELECTORS) {
    for (const el of $(selector).toArray()) {
      const htmlSnippet = $.html(el)?.trim();
      if (!htmlSnippet || htmlSnippet.length < 120) {
        continue;
      }

      const textKey = htmlSnippet.slice(0, 300);
      if (seen.has(textKey)) {
        continue;
      }
      seen.add(textKey);

      const parts = chunkText(htmlSnippet, chunkSizeChars, chunkOverlapChars);
      for (let i = 0; i < parts.length; i += 1) {
        chunks.push({
          id: `chunk-${selector.replace(/[^a-z0-9]+/gi, "-")}-${i + 1}-${chunks.length + 1}`,
          sourceHint: selector,
          content: parts[i],
        });

        if (chunks.length >= maxChunks) {
          return chunks;
        }
      }
    }

    if (chunks.length >= maxChunks) {
      return chunks;
    }
  }

  if (chunks.length === 0) {
    const body = $("body").html() || $.html();
    const parts = chunkText(body, chunkSizeChars, chunkOverlapChars);
    for (let i = 0; i < parts.length && chunks.length < maxChunks; i += 1) {
      chunks.push({
        id: `chunk-body-${i + 1}`,
        sourceHint: "body",
        content: parts[i],
      });
    }
  }

  return chunks.slice(0, maxChunks);
}

const RECONCILE_SYSTEM_PROMPT = `You reconcile extraction candidates from multiple DOM chunks.

Given all candidates for each field, return JSON with final values:
{
  "reconciled": [
    {
      "field": "field_key",
      "value": "chosen value or unknown",
      "confidence": 0.0,
      "evidence": "key evidence from top candidates",
      "sourceChunk": "chunk_id with best candidate",
      "reasoning": "brief explanation of choice"
    }
  ]
}

Rules:
- Confidence must be 0.0 to 1.0.
- Prefer candidates with higher confidence and clearer evidence.
- If all candidates for a field are "unknown", return "unknown".
- Do not return markdown or extra text—JSON only.`;

interface RawReconcileResponse {
  reconciled?: Array<{
    field?: unknown;
    value?: unknown;
    confidence?: unknown;
    evidence?: unknown;
    sourceChunk?: unknown;
    reasoning?: unknown;
  }>;
}

function buildReconcilePrompt(candidates: ExtractionCandidate[], fields: ExtractionField[], url: string): string {
  const byField: Record<string, ExtractionCandidate[]> = {};
  for (const c of candidates) {
    if (!byField[c.field]) {
      byField[c.field] = [];
    }
    byField[c.field].push(c);
  }

  const fieldBlocks = fields.map((f) => {
    const cands = byField[f.key] || [];
    const candidateText = cands
      .sort((a, b) => b.confidence - a.confidence)
      .slice(0, 3)
      .map(
        (c, i) => `  [${i + 1}] value: "${c.value}" | confidence: ${c.confidence} | evidence: "${c.evidence}" | chunk: ${c.chunkId}`,
      )
      .join("\n");

    return [`Field: ${f.key}`, `Description: ${f.description}`, `Candidates:`, candidateText].join("\n");
  });

  return [
    `Page URL: ${url}`,
    "All extraction candidates from per-chunk passes:",
    "",
    fieldBlocks.join("\n\n"),
    "",
    "Reconcile and return final values with reasoning.",
  ].join("\n");
}

function parseReconciled(raw: string): ReconciliationResult[] | null {
  const cleaned = raw
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();

  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    return null;
  }

  const jsonText = cleaned.slice(firstBrace, lastBrace + 1);
  try {
    const parsed = JSON.parse(jsonText) as RawReconcileResponse;
    if (!parsed.reconciled || !Array.isArray(parsed.reconciled)) {
      return null;
    }

    return parsed.reconciled
      .map((r) => ({
        field: String(r.field ?? ""),
        value: String(r.value ?? "unknown"),
        confidence: Number.isFinite(Number(r.confidence)) ? Math.max(0, Math.min(1, Number(r.confidence))) : 0,
        evidence: String(r.evidence ?? ""),
        sourceChunk: String(r.sourceChunk ?? ""),
        reasoning: String(r.reasoning ?? ""),
      }))
      .filter((r) => r.field.length > 0);
  } catch {
    return null;
  }
}

function extractJson(raw: string): RawChunkResponse | null {
  const cleaned = raw
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();

  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    return null;
  }

  const jsonText = cleaned.slice(firstBrace, lastBrace + 1);
  try {
    return JSON.parse(jsonText) as RawChunkResponse;
  } catch {
    return null;
  }
}

function normalizeCandidate(
  raw: NonNullable<RawChunkResponse["candidates"]>[number],
  fieldSet: Set<string>,
  chunkId: string,
): ExtractionCandidate | null {
  const field = typeof raw.field === "string" ? raw.field.trim() : "";
  if (!field || !fieldSet.has(field)) {
    return null;
  }

  const value = typeof raw.value === "string" ? raw.value.trim() : "unknown";
  const evidence = typeof raw.evidence === "string" ? raw.evidence.trim() : "";
  const confidenceRaw = typeof raw.confidence === "number" ? raw.confidence : Number(raw.confidence ?? 0);
  const confidence = Number.isFinite(confidenceRaw)
    ? Math.max(0, Math.min(1, confidenceRaw))
    : 0;

  return {
    field,
    value: value || "unknown",
    confidence,
    evidence,
    chunkId,
  };
}

function chooseBestValue(field: string, candidates: ExtractionCandidate[]): string {
  const relevant = candidates.filter((c) => c.field === field);
  if (relevant.length === 0) {
    return "unknown";
  }

  const sorted = relevant.sort((a, b) => {
    const aKnown = a.value.toLowerCase() !== "unknown";
    const bKnown = b.value.toLowerCase() !== "unknown";
    if (aKnown !== bKnown) {
      return aKnown ? -1 : 1;
    }

    if (b.confidence !== a.confidence) {
      return b.confidence - a.confidence;
    }

    return b.evidence.length - a.evidence.length;
  });

  return sorted[0].value;
}

function buildChunkPrompt(url: string, chunk: DomChunk, fields: ExtractionField[]): string {
  const fieldSpec = fields
    .map((f) => `- ${f.key}: ${f.description}`)
    .join("\n");

  return [
    `Page URL: ${url}`,
    `Chunk ID: ${chunk.id}`,
    `Chunk Source: ${chunk.sourceHint}`,
    "Target fields:",
    fieldSpec,
    "",
    "Return candidates for every target field.",
    "HTML chunk:",
    chunk.content,
  ].join("\n");
}

export async function extractFieldsFromDomWithLlm(input: ExtractFieldsFromDomInput): Promise<DomExtractionResult> {
  const fields = input.fields;
  const fieldSet = new Set(fields.map((f) => f.key));

  if (fields.length === 0) {
    return { values: {}, candidates: [], chunksAnalyzed: 0 };
  }

  const maxChunks = input.maxChunks ?? 8;
  const chunkSizeChars = input.chunkSizeChars ?? 3500;
  const chunkOverlapChars = input.chunkOverlapChars ?? 300;

  const sanitizedHtml = sanitizeHtml(input.html);
  const chunks = buildDomChunks(sanitizedHtml, maxChunks, chunkSizeChars, chunkOverlapChars);
  const allCandidates: ExtractionCandidate[] = [];

  for (const chunk of chunks) {
    try {
      const raw = await input.client.generate({
        model: input.model,
        system: EXTRACT_SYSTEM_PROMPT,
        temperature: 0.1,
        prompt: buildChunkPrompt(input.url, chunk, fields),
      });

      const parsed = extractJson(raw);
      if (!parsed?.candidates || !Array.isArray(parsed.candidates)) {
        continue;
      }

      for (const c of parsed.candidates) {
        const normalized = normalizeCandidate(c, fieldSet, chunk.id);
        if (normalized) {
          allCandidates.push(normalized);
        }
      }
    } catch {
      // Ignore single chunk failures and continue extracting from other chunks.
    }
  }

  const values: Record<string, string> = {};
  for (const f of fields) {
    values[f.key] = chooseBestValue(f.key, allCandidates);
  }

  return {
    values,
    candidates: allCandidates,
    chunksAnalyzed: chunks.length,
  };
}

export async function reconcileCandidatesWithLlm(
  candidates: ExtractionCandidate[],
  fields: ExtractionField[],
  url: string,
  client: LlmGenerateClient,
  model: string,
): Promise<EnrichedExtractionResult> {
  const baseResult: DomExtractionResult = {
    values: {},
    candidates,
    chunksAnalyzed: -1,
  };

  if (fields.length === 0 || candidates.length === 0) {
    for (const f of fields) {
      baseResult.values[f.key] = "unknown";
    }
    return {
      ...baseResult,
      reconciled: [],
      hasHighConfidence: false,
    };
  }

  let reconciled: ReconciliationResult[] = [];

  try {
    const prompt = buildReconcilePrompt(candidates, fields, url);
    const raw = await client.generate({
      model,
      system: RECONCILE_SYSTEM_PROMPT,
      temperature: 0.1,
      prompt,
    });

    const parsed = parseReconciled(raw);
    if (parsed && parsed.length > 0) {
      reconciled = parsed;
    }
  } catch {
    // Fall back to deterministic selection if LLM reconciliation fails
  }

  if (reconciled.length === 0) {
    for (const f of fields) {
      baseResult.values[f.key] = chooseBestValue(f.key, candidates);
    }
  } else {
    for (const r of reconciled) {
      baseResult.values[r.field] = r.value;
    }
  }

  const allHighConfidence = computeFieldSpecificHighConfidence(
    reconciled,
    fields
  );

  return {
    ...baseResult,
    reconciled,
    hasHighConfidence: allHighConfidence,
  };
}

// Phase 4: DOM Fingerprinting for Caching
export function computeDomFingerprint(html: string): string {
  const $ = load(html);
  const tagTree: string[] = [];

  function traverse(el: any, depth: number) {
    if (!el || depth > 10) return;
    if (el.type === "text") return;

    const tag = el.name || "";
    const id = el.attribs?.["id"] || "";
    const classes = el.attribs?.["class"] || "";
    const key = `${tag}:${id}:${classes}`.replace(/\s+/g, " ");
    tagTree.push(key);

    if (el.children) {
      for (const child of el.children) {
        traverse(child, depth + 1);
      }
    }
  }

  for (const el of $.root().contents().toArray()) {
    traverse(el, 0);
  }

  const fingerprint = tagTree.join("|").substring(0, 2000);
  let hash = 0;
  for (let i = 0; i < fingerprint.length; i++) {
    const char = fingerprint.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(36);
}

// Phase 4: Create in-memory cache for extraction results
export function createDomFingerprintCache(): DomFingerprintCache {
  const cache = new Map<string, EnrichedExtractionResult>();
  return {
    set(key: string, result: EnrichedExtractionResult): void {
      cache.set(key, result);
    },
    get(key: string): EnrichedExtractionResult | undefined {
      return cache.get(key);
    },
    clear(): void {
      cache.clear();
    },
    size(): number {
      return cache.size;
    },
  };
}

// Phase 3: Consensus voting extraction
export async function runConsensusExtraction(
  input: ConsensusExtractionInput
): Promise<EnrichedExtractionResult> {
  const runs = input.consensusRuns ?? 3;
  const allReconciliations: ReconciliationResult[][] = [];
  let baseResult: DomExtractionResult | null = null;

  // Run reconciliation multiple times with varying requests to LLM
  for (let i = 0; i < runs; i++) {
    const pass1Result = await extractFieldsFromDomWithLlm({
      ...input,
      maxChunks: input.maxChunks,
    });

    if (!baseResult) {
      baseResult = pass1Result;
    }

    const enrichedResult = await reconcileCandidatesWithLlm(
      pass1Result.candidates,
      input.fields,
      input.url,
      input.client,
      input.model
    );

    allReconciliations.push(enrichedResult.reconciled);
  }

  // Consensus voting: determine best value per field
  const voteMap: Record<
    string,
    { value: string; count: number; confidence: number }[]
  > = {};

  for (const field of input.fields) {
    voteMap[field.key] = [];
  }

  for (const reconciled of allReconciliations) {
    for (const result of reconciled) {
      const value = result.value;
      let found = voteMap[result.field].find((v) => v.value === value);
      if (!found) {
        found = { value, count: 0, confidence: 0 };
        voteMap[result.field].push(found);
      }
      found.count += 1;
      found.confidence = Math.max(found.confidence, result.confidence);
    }
  }

  // Pick winner for each field (most votes, tie-break by confidence)
  const consensusValues: Record<string, string> = {};
  const consensusVotes: ConsensusVoteResult[] = [];

  for (const field of input.fields) {
    const votes = voteMap[field.key].sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return b.confidence - a.confidence;
    });

    const winner = votes[0];
    consensusValues[field.key] = winner.value;
    consensusVotes.push({
      field: field.key,
      value: winner.value,
      confidence: winner.confidence,
      voteCount: winner.count,
      totalRuns: runs,
      agreedValue: winner.count === runs,
    });
  }

  const allHighConfidence = computeFieldSpecificHighConfidence(
    consensusVotes as any,
    input.fields
  );

  return {
    values: consensusValues,
    candidates: baseResult?.candidates ?? [],
    chunksAnalyzed: baseResult?.chunksAnalyzed ?? 0,
    reconciled: consensusVotes as any,
    hasHighConfidence: allHighConfidence && consensusVotes.every((v) => v.agreedValue),
    consensusVotes,
  };
}

// Phase 5: Field-specific confidence threshold checking
export function computeFieldSpecificHighConfidence(
  reconciled: Array<{ field?: string; confidence?: number; value?: string }>,
  fields: ExtractionField[]
): boolean {
  return fields.every((f) => {
    const minConfidence = f.minConfidence ?? 0.7;
    const relevant = reconciled.find((r) => r.field === f.key);
    return (
      relevant && 
      relevant.confidence && relevant.confidence >= minConfidence && 
      relevant.value !== "unknown"
    );
  });
}
