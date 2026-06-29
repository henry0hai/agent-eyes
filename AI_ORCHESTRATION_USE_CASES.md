# AI Orchestration Use Cases

This guide is for other services that want to use `ai_orchestrate_workflow` as a browser-aware task runner.

The tool uses an intelligent 5-phase LLM extraction system to reliably extract structured data from dynamic web pages:

- **Phase 1**: Chunked HTML extraction with per-field confidence scoring
- **Phase 2**: Global reconciliation pass for conflict resolution
- **Phase 3**: Consensus voting (run multiple times, aggregate by majority)
- **Phase 4**: DOM fingerprint caching (skip extraction if layout unchanged)
- **Phase 5**: Field-specific confidence thresholds (custom per-field requirements)

## What the Tool Is Good For

Use `ai_orchestrate_workflow` when a service needs a single high-level goal handled end to end, rather than manually chaining browser actions.

Typical outcomes:

- Search for content on the web and extract structured fields
- Visit a page, wait for it to hydrate, and collect metadata
- Navigate around bot friction with fallbacks and retries
- Return a JSON payload with confidence scores and source evidence
- Leverage multi-pass consensus for unreliable page layouts
- Reuse cached extractions when DOM layout hasn't changed

## When Another Service Should Call It

Call the tool when your service can express the task as a goal plus a target output schema.

Good fits:

- Content discovery pipelines
- SEO or research assistants
- Social or video metadata enrichment
- QA flows that need live browser verification
- Lightweight agents that should not own browser logic directly

Poor fits:

- Pure data APIs that do not need a browser
- Repeated low-level clicks that are already deterministic in code
- Jobs that require custom authentication flows you can already automate more reliably in your own service

## Recommended Input Shape

Send one concise goal and include the expected output keys in the prompt.

Example:

```text
1. Navigate to google.com
2. Search for "huntrix golden lyrics"
3. Open the first YouTube result
4. Extract view_count, like_count, upload_date
5. Return JSON with keys view_count, like_count, upload_date
If a value is missing, return "unknown" for that field.
```

If your service already knows the target page or query, pass that in `context` or embed it into the `goal`.

## Extraction Confidence and Field Thresholds

The returned result includes confidence scores for each extracted field:

```json
{
  "success": true,
  "result": {
    "view_count": "1,240",
    "like_count": "303",
    "upload_date": "Jul 1, 2025"
  },
  "extractionDetails": {
    "view_count": { "confidence": 0.92, "evidence": "1,240 views", "source": "reconciliation" },
    "like_count": { "confidence": 0.88, "evidence": "303 likes", "source": "reconciliation" },
    "upload_date": { "confidence": 0.85, "evidence": "Jul 1, 2025", "source": "reconciliation" }
  },
  "hasHighConfidence": true
}
```

Use confidence scores to:

- **Validate field reliability** - Require 0.9+ for critical fields, 0.6+ for optional
- **Detect extraction failures** - Low confidence warns of potential page layout changes
- **Implement retry logic** - Retry or use fallback if confidence too low
- **Track extraction quality** - Monitor confidence trends over time

Advanced: Set per-field confidence thresholds in the orchestrator context to customize requirements per domain.

## Service Integration Patterns

### 1. Enrichment Service

Your service receives a search term, calls `ai_orchestrate_workflow`, and stores the returned JSON.

Use this for:

- Video metadata enrichment
- Page-level content extraction
- Search result normalization

Flow:

1. Accept a query from your upstream system
2. Build a goal that names the query and the output keys
3. Call `ai_orchestrate_workflow`
4. Validate the returned JSON
5. Persist or forward the structured result

### 2. Research Assistant Service

Your service delegates live browsing to this repo so the agent can find the first relevant result, open it, and extract fields.

Use this for:

- Topic lookup
- Entity research
- Live source verification

### 3. QA / Monitoring Service

Your service uses the workflow to confirm that a page still exposes expected data.

Use this for:

- Regression checks against public pages
- Monitoring changes in page structure
- Validating extraction selectors against live pages

### 4. Human-in-the-Loop Assistant

Your service collects a natural language request from a user and forwards it as the goal.

Use this for:

- Internal copilots
- Support tools
- Browser-backed task runners

## Example Request Contract

```json
{
  "goal": "Search for \"huntrix golden lyrics\" on Google, open the first YouTube result, and extract view_count, like_count, upload_date as JSON.",
  "context": "The service needs live public YouTube metadata.",
  "maxSteps": 12,
  "model": "gemma4:e4b-it-q4_K_M",
  "screenshotDir": "./test-screenshots/ai-orchestrator-live-dynamic"
}
```

For real runs, use `gemma4:e4b-it-q4_K_M` or your own installed Ollama model tag. The `mock-model` value is only for the fixture test that verifies stdio transport.

If you want screenshots for each workflow step, pass `screenshotDir` and the workflow will write PNGs there as it progresses.

## Setup for Integration

### Installation & Configuration

```bash
# 1. Install dependencies and Chromium
npm install
npx playwright install chromium

# 2. Copy environment template
cp .env.sample .env
# or: cp .env.example .env
```

Minimum configuration:

```bash
OLLAMA_BASE_URL=http://localhost:11434
OLLAMA_MODEL=gemma4:e4b-it-q4_K_M
OLLAMA_NUM_CTX=16384
OLLAMA_KEEP_ALIVE=10m
AGENT_EYE_HEADLESS=true
```

### Starting the MCP Server

```bash
# Start Ollama in one terminal
ollama serve

# Start Agent Eyes MCP server in another
npm run dev
```

The dotenv configuration is automatically loaded at startup (via `src/index.ts`), so all environment variables are available to tools.

## Tool Contract & API

### Request Parameters

```json
{
  "goal": "string - high-level task description (required)",
  "context": "string - optional context or instructions",
  "maxSteps": 10,
  "model": "gemma4:e4b-it-q4_K_M - optional, defaults to OLLAMA_MODEL from .env",
  "screenshotDir": "optional - path for per-step PNG screenshots"
}
```

### Response Structure

```json
{
  "success": true,
  "steps_executed": 4,
  "result": {
    "view_count": "1,240",
    "like_count": "303",
    "upload_date": "Jul 1, 2025"
  },
  "history": [
    {
      "type": "navigate",
      "params": { "url": "https://example.com" },
      "result": { "status": "ok" }
    }
  ],
  "extractionDetails": {
    "view_count": {
      "confidence": 0.92,
      "evidence": "1,240 views",
      "source": "reconciliation",
      "consensusVotes": { "voteCount": 3, "totalRuns": 3 }
    }
  },
  "hasHighConfidence": true,
  "error": null
}
```

### Decision Model

The orchestrator operates in a loop:

1. Get current browser state (URL, page content, visible elements)
2. Send to Ollama: "Goal: {goal}. Current state: {state}. What should we do next?"
3. Parse LLM response for action type (navigate, click, extract, etc.)
4. Validate action against security rules
5. Execute action and append result to history
6. Repeat until goal is complete or maxSteps exceeded

Result extraction uses the 5-phase system automatically when collecting structured data.

## How Another Service Calls It

From your service, you do not call an HTTP endpoint. Instead, you connect to the MCP server process via stdio using an MCP client.

### Common Integration Flow

1. **Start the Agent Eye MCP server**

```bash
npm run dev
```

2. **In your service, spawn the server and create an MCP client**

```typescript
import { spawn } from 'child_process';

const server = spawn('npm', ['run', 'dev'], {
  stdio: ['pipe', 'pipe', 'inherit'],
  cwd: '/path/to/agent-eyes',
});

// Use an MCP client library to communicate over stdio
// (e.g., @modelcontextprotocol/sdk)
```

3. **Call the tool with your goal**

```typescript
const result = await mcpClient.callTool('ai_orchestrate_workflow', {
  goal: "Search for 'huntrix golden lyrics' on Google, open the first YouTube result, and extract view_count, like_count, upload_date as JSON.",
  maxSteps: 12,
  model: 'gemma4:e4b-it-q4_K_M',
});
```

4. **Validate and use the result**

```typescript
if (result.success && result.extractionDetails.view_count.confidence > 0.8) {
  console.log(`${result.result.view_count} views`);
}
```

### Example: Node.js Integration

See [examples/ai-orchestrate-mcp-client.ts](examples/ai-orchestrate-mcp-client.ts) for a complete working example.

## Validation & Testing

### Verify Installation

```bash
# Type checking
npm run typecheck

# All tests
npm test
```

### Test AI Orchestration

```bash
# Unit tests for orchestrator logic
npm test -- ai-orchestrator

# Integration tests with live Ollama
npm run test:ai-live

# End-to-end YouTube metadata extraction
npm run test:e2e

# Client integration example
npm run test:ai-client-example
```

Screenshots from successful runs are written to `test-screenshots/ai-orchestrator-live-dynamic/`.

### Test Extraction System

The 5-phase extraction system is validated by:

```bash
npm test -- dom/llm-dom-extractor
```

Tests verify:

- **Phase 1**: Chunking and per-chunk LLM extraction with confidence scoring
- **Phase 2**: Global reconciliation and conflict resolution
- **Phase 3**: Consensus voting across multiple runs
- **Phase 4**: DOM fingerprinting and result caching
- **Phase 5**: Field-specific confidence threshold enforcement

## Anti-Bot & Reliability

### Session Persistence

Agent Eyes uses persistent browser profiles to reduce bot detection:

- Cookies saved per profile (e.g., `~/.agent-eye/profiles/youtube/`)
- Cookies automatically loaded on session start
- Use different profile names for different workflows

Example:

```typescript
// First call builds session
await orchestrate({ goal: '...', profile: 'youtube' });

// Second call reuses cookies, faster and more natural
await orchestrate({ goal: '...', profile: 'youtube' });
```

### Built-in Protections

- Rotating user-agent strings
- Realistic request headers (Accept-Language, referer)
- Locale and timezone matching OS defaults
- Random delays between actions (configurable)

### Known Limitations

- Public sites (Google, YouTube) may still show CAPTCHAs
- Rate limiting applies per-domain
- Some sites explicitly block headless browsers
- Workaround: use persistent profiles + reasonable delays

## Performance Tuning

| Operation                  | Typical Time  |
| -------------------------- | ------------- |
| Single navigate            | 2-5 seconds   |
| Simple extraction          | 1-2 seconds   |
| 3-run consensus extraction | 10-15 seconds |
| Cache hit (Phase 4)        | <100ms        |
| Orchestration step         | 2-4 seconds   |

### Optimize for Speed

- Use cache (automatic via DOM fingerprinting)
- Reduce consensus runs: `consensusRuns: 2` instead of 3
- Increase confidence thresholds to stop early
- Use faster Ollama model

### Optimize for Reliability

- Increase consensus runs: `consensusRuns: 5`
- Lower confidence thresholds
- Increase maxSteps to allow more retries
- Use persistent profiles for repeated workflows

If your service already runs inside an MCP host, it can call the tool directly without spawning a new process.

## Example Response Handling

Your service should check:

- `success` is true
- `result.view_count` exists and is a string
- `result.like_count` exists and is a string
- `result.upload_date` exists and is a string
- `extractionDetails` provides confidence, evidence, and source for each field
- `hasHighConfidence` indicates if all fields met their thresholds
- `history` is non-empty when you want debugging detail
- `consensusVotes` (if present) shows voting breakdown across multiple extraction runs
- `screenshotDir` is optional, but if set it should point to a writable folder for per-step PNGs

Advanced response validation:

```javascript
if (!result.success) {
  console.error('Extraction failed:', result.error);
  return;
}

if (!result.hasHighConfidence) {
  console.warn('Low confidence on some fields:');
  Object.entries(result.extractionDetails || {}).forEach(([field, details]) => {
    if (details.confidence < 0.7) {
      console.warn(`  ${field}: confidence ${details.confidence}`);
    }
  });
  // Decide: retry, use fallback, or mark inconclusive
}

// Use the results
console.log('Extracted metadata:', result.result);
```

If the response is an error, inspect the `error` field or the top-level error text and decide whether to retry, surface the issue, or mark the run inconclusive.

## Model Guidance

- `OLLAMA_MODEL` controls the actual Ollama model used for orchestration
- `AGENT_EYE_MODEL` is only a content-budget profile used by `browser_get_content`
- For modern local models like `gemma4:e4b-it-q4_K_M`, keep `AGENT_EYE_MODEL=default`

## Operational Notes

**Reliability & Performance**:

- 5-phase extraction system provides confidence scores with evidence tracking
- Consensus voting (Phase 3) improves reliability when layout is uncertain
- DOM fingerprint caching (Phase 4) reuses results within a session (fast path)
- Field-specific thresholds (Phase 5) apply domain-aware validation

**Browser Automation**:

- Live Google/YouTube flows can still hit CAPTCHAs or unusual-traffic blocks
- Persistent profiles help preserve cookies between calls
- Screenshot waits for SPA hydration (e.g., YouTube metadata loading)
- Intelligent selector fallbacks when primary extraction fails

**Data Quality**:

- The tool returns `unknown` when a field cannot be found
- Confidence scores help downstream services decide how to handle uncertain data
- Evidence tracking enables debugging extraction failures
- The tool is best used when the downstream service can tolerate a small amount of nondeterminism in exchange for browser coverage

## Related Docs

- [README.md](README.md)
- [README.md](README.md#client-integration--production-simulation)
- [EXTRACTION_PHASES.md](EXTRACTION_PHASES.md) - Detailed 5-phase extraction architecture
- [SCREENSHOT_FIX.md](SCREENSHOT_FIX.md) - SPA hydration wait logic
- [examples/ai-orchestrate-mcp-client.ts](examples/ai-orchestrate-mcp-client.ts)
- [tests/integration/ai-orchestrate-mcp-client.test.ts](tests/integration/ai-orchestrate-mcp-client.test.ts)
