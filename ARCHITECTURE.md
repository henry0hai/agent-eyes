# Architecture Overview

Agent Eyes is an MCP server that combines Playwright browser automation with LLM-powered intelligence for intelligent web scraping and task automation.

## System Diagram

```text
┌─────────────────────────────────────────────────────────────┐
│                    MCP Client                               │
│            (Your AI Agent / Application)                    │
└────────────────────┬────────────────────────────────────────┘
                     │ MCP Protocol (stdio/http)
                     ▼
┌─────────────────────────────────────────────────────────────┐
│              Agent Eyes MCP Server                          │
│                                                             │
│  ┌──────────────────────────────────────────────────────┐   │
│  │              Tool Handlers (src/tools/)              │   │
│  │  • browser_navigate    • browser_screenshot          │   │
│  │  • browser_get_content • browser_interact            │   │
│  │  • browser_search      • browser_evaluate_js         │   │
│  │  • browser_extract_structured (template-based)       │   │
│  │  • ai_orchestrate_workflow (orchestrator)            │   │
│  └──────────────────────────────────────────────────────┘   │
│           ▲              │              ▲                   │
│           │              ▼              │                   │
│  ┌────────┴──────────────────────────────┴──────────────┐   │
│  │    Orchestration & Extraction Logic                  │   │
│  │                                                      │   │
│  │  ┌──────────────────────────────────────────────┐    │   │
│  │  │ AI Orchestrator & Planner (src/ai/)          │    │   │
│  │  │ • GoalPlanner (pre-flight strategy/subtasks) │    │   │
│  │  │ • Decision-making loop (subtask-driven)      │    │   │
│  │  │ • Action history & memory tracking           │    │   │
│  │  └──────────────────────────────────────────────┘    │   │
│  │                                                      │   │
│  │  ┌──────────────────────────────────────────────┐    │   │
│  │  │ 5-Phase LLM DOM Extraction (src/dom/)        │    │   │
│  │  │ ├─ Phase 1: Chunked Extraction               │    │   │
│  │  │ ├─ Phase 2: Reconciliation                   │    │   │
│  │  │ ├─ Phase 3: Consensus Voting                 │    │   │
│  │  │ ├─ Phase 4: DOM Fingerprint Caching          │    │   │
│  │  │ └─ Phase 5: Field Confidence Thresholds      │    │   │
│  │  └──────────────────────────────────────────────┘    │   │
│  └──────────────────────────────────────────────────────┘   │
│           ▲              │              ▲                   │
│           │              ▼              │                   │
│  ┌────────┴─────────────────────────────┴───────────────┐   │
│  │         Core Browser & Session Layer                 │   │
│  │                                                      │   │
│  │  ┌──────────────────────────────────────────────┐    │   │
│  │  │ Session Manager (src/browser/)               │    │   │
│  │  │ • Playwright context lifecycle               │    │   │
│  │  │ • Persistent profiles & cookies              │    │   │
│  │  │ • Memory monitoring                          │    │   │
│  │  └──────────────────────────────────────────────┘    │   │
│  │                                                      │   │
│  │  ┌──────────────────────────────────────────────┐    │   │
│  │  │ Security & Optimization (src/utils/)         │    │   │
│  │  │ • Domain security (allowlist/denylist)       │    │   │
│  │  │ • Memory pressure protection                 │    │   │
│  │  │ • Script sandboxing                          │    │   │
│  │  │ • Token counting for LLM inputs              │    │   │
│  │  └──────────────────────────────────────────────┘    │   │
│  └──────────────────────────────────────────────────────┘   │
└─────────────┬──────────────────────────────┬────────────────┘
              │                              │
              ▼                              ▼
    ┌─────────────────────┐      ┌──────────────────────┐
    │   Playwright        │      │   Ollama LLM         │
    │   (Chromium)        │      │   (Local Model)      │
    └─────────────────────┘      └──────────────────────┘
```

## Core Modules

### 1. **Tool Handlers** (`src/tools/`)

Entry points for all MCP tool calls. Each tool is independent but may share context through the session manager.

**Tools**:

- `browser_navigate.ts` — Navigate to URL, back, forward
- `browser_get_content.ts` — Extract text/markdown/structured data
- `browser_search.ts` — Search for text on page
- `browser_interact.ts` — Click, fill, hover elements
- `browser_screenshot.ts` — Capture page with smart waits
- `browser_evaluate_js.ts` — Execute custom JavaScript
- `browser_analyze_page.ts` — LLM page analysis with skill cache
- `browser_extract_section.ts` — Token-efficient targeted extraction
- `browser_extract_structured.ts` — Template-based structured extraction (showtime, news_article, product, search_result, generic)
- `browser_ocr_chunk.ts` — Visual OCR fallback for selector-weak pages
- `browser_get_network_logs.ts` — Capture AJAX/network request logs
- `ai_orchestrator.ts` — High-level task runner (uses other tools)
- `ai_plan_goal.ts` — Pre-flight goal planner

**Pattern**:

```typescript
export async function toolName(params: InputType): Promise<OutputType> {
  // 1. Validate inputs
  // 2. Get browser session
  // 3. Execute action
  // 4. Return result
}
```

### 2. **AI Orchestration** (`src/ai/`)

Coordinates high-level tasks by making decisions and executing actions in sequence.

**Main Components**:

#### `ollama-client.ts`

- Wrapper around Ollama HTTP API
- Enforces one shared `num_ctx` per process (avoids duplicate model instances)
- Supports `keep_alive` to keep models warm between rapid calls
- Returns structured LLM responses

#### `goal-planner.ts`

- Runs pre-flight planning before the main browser step-loop.
- Sanitizes the goal and extracts key entities.
- Selects the high-level browsing strategy (e.g. `search-first`, `direct-navigate`).
- Decomposes the goal into sequential sub-tasks, each with success criteria, suggested tools, and step budgets.

#### `workflow-orchestrator.ts`

- Main orchestration loop
- Receives goal + browser state
- Model suggests next action
- Validates and executes action
- Tracks history + reasoning
- Returns final result with confidence

#### `general-agent-client.ts` (example orchestration loop)

- Uses the same MCP tools but adds **plan-aware runtime guards** for long multi-step goals.
- Enforces **news-item quality thresholds** before allowing sub-task advancement or final completion.
- Applies **URL confidence scoring** (article vs hub/category) to reduce low-signal citations.
- Runs deterministic **shortfall recovery** (infinite scroll re-analysis, then fallback listing-page navigation).
- Builds focused prompt context with **semantic chunk boundaries** to preserve section-level meaning.
- Wraps MCP tool calls with timeout-safe error handling so single call timeouts degrade into recoverable tool failures rather than terminating the entire run.

**Flow**:

```txt
Goal + Context
    ↓
[Pre-Flight Plan] → Run GoalPlanner to create a structured GoalPlan (SubTasks, Strategy)
    ↓
Get page state (URL, content, form fields, etc.)
    ↓
Query Ollama: "What should I do next to fulfill the active sub-task?"
    ↓
Parse response for action (navigate, click, extract, etc.)
    ↓
Execute action via browser tool (and check for success)
    ↓
Append to history
    ↓
Check success criteria: Advance sub-task index if met and action succeeded
    ↓
[Quality Gates] Block premature complete/advance for collection goals when threshold not met
    ↓
[Recovery] Try scroll-based gather, then fallback listing pages when shortfall persists
    ↓
Loop until final sub-task completed or maxSteps/budget exceeded
    ↓
Return result + history + confidence scores
```

### 3. **DOM Extraction** (`src/dom/`)

5-phase intelligent extraction system for structured data from HTML.

**Phases**:

#### Phase 1: Chunked Extraction

- Semantically split HTML into chunks (don't break meaningful structures)
- Run LLM on each chunk: extract fields with confidence
- Collect candidates (multiple possible values per field)

#### Phase 2: Reconciliation

- Take all candidates from Phase 1
- Send to LLM: "Which values are correct? Resolve conflicts"
- Global conflict resolution using LLM reasoning

#### Phase 3: Consensus Voting

- Run Phases 1+2 multiple times (default: 3 runs)
- Aggregate results via majority voting
- Track vote counts and unanimous agreement

#### Phase 4: DOM Fingerprint Caching

- Compute hash of DOM structure (tags, IDs, classes)
- Cache extraction results: `url#fingerprint → result`
- If layout hasn't changed (same fingerprint), return cached result
- Skip expensive multi-pass extraction

#### Phase 5: Field Confidence Thresholds

- Each field has confidence requirement (0.0-1.0)
- Critical fields (e.g., "price") might require 0.95
- Optional fields might accept 0.6
- Flag fields failing threshold for validation

**Key Functions**:

```typescript
// Phase 1+2
extractFieldsFromDomWithLlm(html, fields, model)
  → EnrichedExtractionResult

// Phase 3
runConsensusExtraction(input, consensusRuns)
  → Result with ConsensusVoteResult[] per field

// Phase 4
computeDomFingerprint(html) → "a1b2c3d4"
createDomFingerprintCache() → DomFingerprintCache

// Phase 5
enrichExtractionResult(result, fieldThresholds)
  → Result with hasHighConfidence flag
```

**Data Flow**:

```txt
HTML Input
    ↓
[Phase 4 Check] → Cache hit? Return cached result
    ↓ (Miss)
[Phase 1] Chunk HTML + extract per chunk
    ↓
[Phase 2] Reconcile candidates globally
    ↓
[Phase 3] Run 1+2 multiple times, vote
    ↓
[Phase 4] Store in cache
    ↓
[Phase 5] Apply field thresholds
    ↓
EnrichedExtractionResult
```

### 4. **Browser Session Management** (`src/browser/`)

Lifecycle and state management for Playwright browser contexts.

**SessionManager**:

- Creates persistent or incognito contexts
- Saves/loads cookies per profile
- Tracks active sessions
- Memory pressure monitoring

**Profile Structure**:

```bash
~/.agent-eye/profiles/
├── default/
│   └── cookies.json
├── youtube/
│   └── cookies.json
└── github/
    └── cookies.json
```

### 5. **Security & Utilities** (`src/utils/`)

Cross-cutting concerns and helper functions.

**Modules**:

- `domain-security.ts` — Allowlist/denylist for URLs
- `memory-monitor.ts` — Memory pressure tracking (uses heap_size_limit)
- `script-security.ts` — Sandbox JavaScript evaluation
- `tokenizer.ts` — Estimate LLM token usage

## Data Structures

### ExtractionResult

```typescript
interface ExtractionResult {
  field: string;
  value: string;
  confidence: number; // 0.0-1.0
  evidence: string; // Supporting text
  source: 'chunk1' | 'reconciliation' | 'consensus';
}

interface EnrichedExtractionResult {
  [fieldKey: string]: ExtractionResult;
  hasHighConfidence: boolean;
  consensusVotes?: ConsensusVoteResult[];
  cacheHit?: boolean;
}
```

### OrchestrationResult

```typescript
interface OrchestrationResult {
  success: boolean;
  steps_executed: number;
  result: Record<string, any>;        // Goal-specific output
  history: ActionRecord[];            // What happened
  extractionDetails?: EnrichedExtractionResult;
  error?: string;
}

interface ActionRecord {
  type: "navigate" | "click" | "extract" | ...;
  params: Record<string, any>;
  result: any;
  reasoning?: string;     // Why this action
}
```

## Call Flows

### Browser Navigation Flow

```txt
browser_navigate(url)
    ↓
SessionManager.getOrCreateContext()
    ↓
page.goto(url, timeout)
    ↓
Wait for loadstate("networkidle")
    ↓
Return {url, title, status}
```

### AI Orchestration Flow

```txt
ai_orchestrate_workflow(goal, maxSteps)
    ↓
SessionManager.getContext()
    ↓
Loop 1..maxSteps:
    ├─ Capture browser state (URL, content, forms)
    ├─ Query Ollama: "Goal: {goal}. Current state: {...}"
    ├─ Parse response for action type
    ├─ Validate action (domain check, etc.)
    ├─ Execute action via appropriate tool
    ├─ Append result to history
    └─ If goal-complete, break
    ↓
Return {success, steps, result, history}
```

### Extraction Flow (with Consensus)

```txt
runConsensusExtraction(html, fields, consensusRuns=3)
    ↓
Check DomFingerprint cache
    ├─ Hit? Return cached + {cacheHit: true}
    └─ Miss? Continue
    ↓
Loop 1..consensusRuns:
    ├─ Phase 1: chunkHtmlSemantically(html)
    ├─ For each chunk: LLM extract fields
    ├─ Collect candidates {field: [value1, value2, ...]}
    ├─ Phase 2: reconcileCandidatesWithLlm(candidates)
    └─ Store result
    ↓
Aggregate votes across all runs
    ├─ Winner = most frequent value per field
    └─ Track voteCount, agreedValue (unanimous)
    ↓
Phase 5: Apply field confidence thresholds
    ↓
Cache result with DomFingerprint
    ↓
Return {result, consensusVotes, hasHighConfidence}
```

## Concurrency & State

### Thread Safety

- **Session Manager** — One context per profile (sequential access)
- **Multiple clients** — Each gets own session context
- **LLM Calls** — Sequential to Ollama (no parallelization)
- **DOM Extraction** — Can run multiple consensus runs (async concurrent)

### Memory Management

- DOM fingerprint cache: in-memory, session-scoped
- Browser contexts: cleaned up on session close
- Memory monitor: triggers cleanup if >85% heap used

## Configuration

Loaded from `.env` or environment variables:

```bash
# Browser
AGENT_EYE_HEADLESS=true
AGENT_EYE_NAV_TIMEOUT_MS=30000
AGENT_EYE_MAX_CHARS=50000
AGENT_EYE_PROFILE_ROOT=~/.agent-eye

# LLM
OLLAMA_BASE_URL=http://localhost:11434
OLLAMA_MODEL=gemma4:e4b-it-q4_K_M
OLLAMA_NUM_CTX=16384
OLLAMA_KEEP_ALIVE=10m

# Security
DOMAIN_ALLOWLIST=*
DOMAIN_DENYLIST=
```

## Testing Strategy

**Unit Tests**: Logic in isolation

- DOM chunking, reconciliation logic
- Field confidence calculation
- Memory monitoring thresholds

**Integration Tests**: Multiple components

- Browser automation workflows
- LLM orchestration loops
- Session persistence

**E2E Tests**: Real-world scenarios

- YouTube metadata extraction
- Google search workflows
- Multi-step browser tasks (with live Ollama)

See [DEVELOPMENT.md](DEVELOPMENT.md#testing) for running tests.

## Performance Characteristics

| Operation                       | Typical Duration        |
| ------------------------------- | ----------------------- |
| Navigate to page                | 2-5s                    |
| Simple content extraction       | 1-2s                    |
| Full 3-run consensus extraction | 10-15s                  |
| Cache hit extraction            | <100ms                  |
| Single LLM call                 | 1-3s (depends on model) |

**Optimization Opportunities**:

- Parallel consensus runs (currently sequential)
- Chunking strategy tuning (balance size/quality)
- Cache warming on session start

## Security Considerations

1. **Domain Allowlist/Denylist** — Block malicious sites
2. **JavaScript Sandboxing** — Limit script scope
3. **Memory Limits** — Prevent DoS via large pages
4. **Input Validation** — Sanitize LLM prompts
5. **Cookie Management** — Isolated per profile
6. **AGPL Compliance** — Source distribution required

## Future Improvements

- [ ] Parallel consensus extraction runs
- [ ] Advanced caching strategies (LRU, TTL)
- [ ] Request/response interceptors
- [ ] Video frame extraction
- [ ] Custom LLM fine-tuning per domain
- [ ] Distributed extraction across workers

---

For more details, see:

- [EXTRACTION_PHASES.md](EXTRACTION_PHASES.md) — Deep dive into DOM extraction
- [DEVELOPMENT.md](DEVELOPMENT.md) — Implementation details
- Code comments in `src/`
