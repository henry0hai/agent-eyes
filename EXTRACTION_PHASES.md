# LLM-Based DOM Extraction: Five-Phase Implementation Guide

Complete implementation of intelligent, multi-pass, cached DOM extraction with consensus voting and field-specific confidence thresholds.

## Architecture Overview

```
DOM HTML Input
    ↓
[Phase 1: Chunked Extraction] → Per-chunk LLM calls with candidates
    ↓
[Phase 2: Reconciliation] → Global LLM pass reconciles candidates
    ↓
[Phase 3: Consensus Voting] → Run phases 1+2 multiple times, vote on results
    ↓
[Phase 4: Cache Check] → Before extraction, check DOM fingerprint cache
    ↓
[Phase 5: Field Thresholds] → Apply per-field confidence requirements
    ↓
EnrichedExtractionResult with confidence scores, source tracking, consensus votes
```

## Phases 1–2: Multi-Pass Extraction (Foundation)

See `llm-dom-extractor.ts`:

- **Phase 1**: `extractFieldsFromDomWithLlm()` - Chunks HTML semantically, runs LLM per chunk
- **Phase 2**: `reconcileCandidatesWithLlm()` - Sends all candidates to LLM for global resolution

Result: Rich metadata with confidence scores and evidence tracking.

## Phase 3: Consensus Voting

### Function: `runConsensusExtraction(input: ConsensusExtractionInput)`

**Purpose**: Run extraction 3+ times and use majority voting to increase confidence in results.

**How it works**:

1. Configurable runs (default 3)
2. Each run: Phase 1 extraction → Phase 2 reconciliation
3. Vote aggregation per field (most votes wins, tie-break by confidence)
4. Track unanimous consensus (all N runs agree)

**Key Types**:

```typescript
export interface ConsensusVoteResult {
  field: string;
  value: string;
  confidence: number;
  voteCount: number; // How many runs returned this value
  totalRuns: number; // Total consensus runs
  agreedValue: boolean; // true if voteCount === totalRuns
}

export interface ConsensusExtractionInput extends ExtractFieldsFromDomInput {
  consensusRuns?: number; // Default: 3
  cache?: DomFingerprintCache;
}
```

**Example Usage**:

```typescript
const result = await runConsensusExtraction({
  html: pageContent,
  url: 'https://youtube.com/watch?v=abc',
  model: 'gemma4:e4b-it-q4_K_M',
  fields: [
    { key: 'view_count', description: 'View count' },
    { key: 'like_count', description: 'Like count' },
  ],
  client: ollamaClient,
  consensusRuns: 3,
});

// result.consensusVotes shows:
// [
//   { field: "view_count", value: "1,240", confidence: 0.92, voteCount: 3, totalRuns: 3, agreedValue: true },
//   { field: "like_count", value: "303", confidence: 0.88, voteCount: 3, totalRuns: 3, agreedValue: true },
// ]
```

**Benefits**:

- Reduces variance in LLM outputs (multiple runs smooth randomness)
- Unanimous consensus signals high reliability
- Can detect when consensus is split (2-1 votes vs 3-0)
- Natural way to increase confidence without changing LLM temperature

## Phase 4: DOM Fingerprint Caching

### Functions: `computeDomFingerprint()` and `createDomFingerprintCache()`

**Purpose**: Skip expensive extraction when page layout hasn't changed.

**How it works**:

1. Compute structural hash of DOM (tag tree + ids + classes, ignoring text)
2. Cache extraction results keyed by `url#fingerprint`
3. On subsequent requests with same URL + same DOM layout → use cached result
4. Different layout → new extraction (fingerprint mismatch)

**DOM Fingerprinting**:

```typescript
const fingerprint = computeDomFingerprint(html);
// "a1b2c3d4" - Deterministic hash of DOM structure
// Same HTML → Same fingerprint
// Different classes/ids → Different fingerprint
// Different text content → Same fingerprint (text ignored)
```

**Cache Creation**:

```typescript
const cache = createDomFingerprintCache();

// In extraction flow:
const cacheKey = `${url}#${computeDomFingerprint(html)}`;
const cached = cache.get(cacheKey);
if (cached) {
  // Skip extraction, return cached result
  return { ...cached, cacheHit: true };
}

// Run extraction...
const result = await extractFieldsFromDomWithLlm({...});
cache.set(cacheKey, result);
return result;
```

**Cache Interface**:

```typescript
export interface DomFingerprintCache {
  set(key: string, result: EnrichedExtractionResult): void;
  get(key: string): EnrichedExtractionResult | undefined;
  clear(): void;
  size(): number;
}
```

**Benefits**:

- Avoids re-running expensive multi-chunk extraction
- Detects layout changes automatically (fingerprint mismatch)
- In-memory only (fast, session-scoped)
- Text changes don't affect cache (layout matters, not content)

**Use Cases**:

- YouTube video metadata: Extract once, cache by (video_id, layout_fingerprint)
- Repeated page navigation: Cache intermediate results
- A/B testing: Different CSS → different fingerprint → separate cache entries

## Phase 5: Field-Specific Confidence Thresholds

### Function: `computeFieldSpecificHighConfidence()`

**Purpose**: Apply different confidence requirements to different fields based on criticality.

**How it works**:

1. Extend `ExtractionField` with optional `minConfidence` and `criticality`
2. Per-field validation: field.confidence >= field.minConfidence
3. Default threshold: 0.7 (when minConfidence not specified)
4. Always reject "unknown" values (even if confidence is high)

**Field Configuration**:

```typescript
export interface ExtractionField {
  key: string;
  description: string;
  minConfidence?: number; // Default: 0.7
  criticality?: 'high' | 'medium' | 'low';
}
```

**Example Configuration**:

```typescript
const fields: ExtractionField[] = [
  {
    key: 'view_count',
    description: 'View count',
    minConfidence: 0.95, // Critical: require very high confidence
    criticality: 'high',
  },
  {
    key: 'like_count',
    description: 'Like count',
    minConfidence: 0.8, // Important: standard threshold
    criticality: 'medium',
  },
  {
    key: 'upload_date',
    description: 'Upload date',
    minConfidence: 0.6, // Optional: can accept lower confidence
    criticality: 'low',
  },
];

const highConfidence = computeFieldSpecificHighConfidence(reconciled, fields);
// Returns true only if:
// - view_count confidence >= 0.95
// - like_count confidence >= 0.8
// - upload_date confidence >= 0.6
// AND all values are not "unknown"
```

**Benefits**:

- Different trust levels per field
- Critical fields get stricter validation
- Optional fields can accept uncertain results
- Makes early-stop decisions more nuanced
- Domain-specific threshold tuning

## Three-Phase Workflow Integration

### Typical Usage (All Phases Combined):

```typescript
import {
  createDomFingerprintCache,
  computeDomFingerprint,
  runConsensusExtraction,
  type ExtractionField,
} from '@/ai/index.js';

// Setup
const cache = createDomFingerprintCache();
const fields: ExtractionField[] = [
  {
    key: 'view_count',
    description: 'Video view count',
    minConfidence: 0.9,
    criticality: 'high',
  },
  {
    key: 'like_count',
    description: 'Video like count',
    minConfidence: 0.8,
    criticality: 'high',
  },
  {
    key: 'upload_date',
    description: 'Upload date',
    minConfidence: 0.7,
    criticality: 'medium',
  },
];

// Extraction with all phases
const cacheKey = `${url}#${computeDomFingerprint(html)}`;
const cached = cache.get(cacheKey);

if (cached) {
  return { ...cached, cacheHit: true };
}

const result = await runConsensusExtraction({
  html,
  url,
  model: 'gemma4',
  fields,
  client: ollamaClient,
  consensusRuns: 3, // Phase 3: 3 consensus runs
  cache, // Phase 4: Cache available
});

// Phase 5: Field thresholds already applied in Phase 3
if (result.hasHighConfidence) {
  // All fields met their individual thresholds + consensus unanimous
  return result; // Early-stop, skip fallbacks
}

// Fallback to other extraction methods if needed
```

## Test Coverage

All three phases have comprehensive test coverage:

**Phase 3 Tests** (Consensus Voting):

- Multiple reconciliation rounds
- Unanimous consensus detection
- Vote tracking for conflicting results

**Phase 4 Tests** (DOM Caching):

- Consistent fingerprints for same HTML
- Different fingerprints for different DOM
- Ignoring whitespace and text content
- Detecting class/id changes
- Multi-entry storage and retrieval

**Phase 5 Tests** (Field Thresholds):

- Per-field minimum confidence
- High confidence detection with mixed thresholds
- Rejection of unknown values
- Default 0.7 threshold
- Mixed criticality handling

**Integration Tests**:

- Cache skip on fingerprint match
- Field thresholds applied in consensus voting

## Performance Characteristics

| Phase                    | Complexity            | Speed Impact            | Notes                        |
| ------------------------ | --------------------- | ----------------------- | ---------------------------- |
| Phase 1 (Chunked)        | O(chunks × LLM_calls) | ~2-5s per extraction    | Chunking reduces token usage |
| Phase 2 (Reconciliation) | O(1) + LLM_call       | ~1-2s additional        | One final LLM call           |
| Phase 3 (Consensus)      | O(runs) × (Phase 1+2) | 3× slower (for 3 runs)  | Trade speed for reliability  |
| Phase 4 (Cache)          | O(1) + fingerprint    | ~100ms (with cache hit) | Fingerprinting is cheap      |
| Phase 5 (Thresholds)     | O(fields)             | Negligible              | Simple numeric comparison    |

**Optimization Strategy**:

- Use Phase 4 caching to skip redundant extractions
- Use Phase 3 consensus when uncertainty is high (fallback mode)
- Use Phase 5 thresholds to control which fields trigger early-stop
- Combine for best reliability: Cache → Extraction (with consensus if needed) → Threshold check

## Real-World Integration Example

```typescript
async extractYouTubeMetadata(videoUrl: string, pageContent: string) {
  const cache = createDomFingerprintCache();

  // Check cache first (Phase 4)
  const cacheKey = `${videoUrl}#${computeDomFingerprint(pageContent)}`;
  const cached = cache.get(cacheKey);
  if (cached) return { ...cached, cacheHit: true };

  // Extract with consensus voting (Phase 3) and field thresholds (Phase 5)
  const result = await runConsensusExtraction({
    html: pageContent,
    url: videoUrl,
    model: this.model,
    fields: [
      {
        key: "title",
        description: "Video title",
        minConfidence: 0.95,
        criticality: "high",
      },
      {
        key: "view_count",
        description: "View count",
        minConfidence: 0.9,
        criticality: "high",
      },
      {
        key: "like_count",
        description: "Like count",
        minConfidence: 0.8,
        criticality: "medium",
      },
      {
        key: "upload_date",
        description: "Upload date",
        minConfidence: 0.75,
        criticality: "medium",
      },
      {
        key: "description",
        description: "Video description",
        minConfidence: 0.6,
        criticality: "low",
      },
    ],
    client: this.ollamaClient,
    consensusRuns: 3,  // Multiple runs for reliability
  });

  // Cache result for next time
  cache.set(cacheKey, result);

  // Check if all critical fields met thresholds
  if (result.hasHighConfidence) {
    console.log("High confidence extraction - using results directly");
    return result;
  }

  // Otherwise, fall back to secondary extraction methods
  console.warn(`Low confidence on some fields: ${
    result.consensusVotes
      ?.filter(v => v.confidence < 0.7)
      .map(v => `${v.field}=${v.confidence}`)
      .join(", ")
  }`);

  // Try fallback extraction (JavaScript injection, hardcoded selectors, etc.)
  return this.fallbackExtraction(videoUrl, pageContent, result);
}
```

## Future Enhancements

Possible improvements (not yet implemented):

1. **Persistent Caching**: SQLite cache that survives process restarts
2. **Confidence-Based Voting**: Weight votes by confidence instead of simple majority
3. **Adaptive Consensus**: Automatically decide number of runs based on field variance
4. **Cross-Domain Thresholds**: Learn optimal thresholds from extraction success/failure patterns
5. **Timeout-Based Early-Stop**: Stop extraction if time budget exceeded
6. **Observability Logging**: Structured logs with field→confidence→evidence tracking for debugging

## Summary

The five-phase extraction system provides:

- **Phase 1**: Chunked per-field extraction with LLM confidence scoring
- **Phase 2**: Global reconciliation pass for conflict resolution
- **Phase 3**: Consensus voting for reliable multi-run results
- **Phase 4**: DOM fingerprint caching to skip redundant extraction
- **Phase 5**: Field-specific confidence thresholds for domain-aware validation

Together, these phases create a robust, observable, and efficient extraction pipeline suitable for production use on dynamic web pages.
