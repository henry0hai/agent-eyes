# Agent Eye

Agent Eye is an MCP server that wraps Playwright and exposes browser tools for local AI agents. Features intelligent LLM-based DOM extraction with multi-pass reconciliation, consensus voting, DOM caching, and field-specific confidence thresholds.

## What Is Implemented

- Browser navigation with persistent or incognito modes
- Search, interact, screenshot, content extraction, JS evaluation tools
- **5-Phase LLM-based DOM extraction** (chunking, reconciliation, consensus voting, caching, field thresholds)
- AI workflow orchestration tool powered by Ollama
- Session persistence with cookie save/load per profile
- Domain allowlist/denylist checks
- Memory pressure protection
- .env support via dotenv bootstrap at startup
- Pre-commit git hooks (Husky) for test validation
- AGPL-3.0 license (free for non-commercial/personal use)

## Requirements

- Node >= 22.14.0
- Playwright Chromium installed

## Setup

1. Install dependencies

```bash
npm install
```

1. Install Chromium

```bash
npx playwright install chromium
```

1. Configure environment

```bash
cp .env.example .env
```

## Run

Development:

```bash
npm run dev
```

Build + start:

````bash
npm run build
npm run start
```bash

Type check:

```bash
npm run typecheck
````

Tests:

```bash
npm run test
```

## Environment Variables

Core:

- AGENT_EYE_HEADLESS=true|false
- AGENT_EYE_NAV_TIMEOUT_MS=30000
- AGENT_EYE_MAX_CHARS=50000
- AGENT_EYE_PROFILE_ROOT=~/.agent-eye/profiles
- AGENT_EYE_MODEL=deep-seek|llama2|default (content-budget profile for browser_get_content, not Ollama model name)

Ollama:

- OLLAMA_BASE_URL=<http://localhost:11434>
- OLLAMA_MODEL=gemma4:e4b-it-q4_K_M

Recommended with your local model:

- Keep AGENT_EYE_MODEL=default
- Set OLLAMA_MODEL to your installed model tag (for example gemma4:e4b-it-q4_K_M)

Note: OLLAMA_MODEL from .env is loaded automatically because src/index.ts imports dotenv/config before server startup.

## MCP Tools

- browser_navigate
- browser_get_content
- browser_search
- browser_interact
- browser_screenshot (with intelligent SPA hydration waits)
- browser_evaluate_js
- ai_orchestrate_workflow

## AI Orchestration

ai_orchestrate_workflow accepts a high-level goal and lets the orchestrator decide next actions step-by-step. Built-in extraction uses 5-phase LLM system:

- **Phase 1**: Chunked per-field extraction with confidence scoring
- **Phase 2**: Global reconciliation pass for conflict resolution
- **Phase 3**: Consensus voting across multiple runs for reliability
- **Phase 4**: DOM fingerprint caching to skip redundant extraction
- **Phase 5**: Field-specific confidence thresholds for domain-aware validation

See [EXTRACTION_PHASES.md](EXTRACTION_PHASES.md) for detailed architecture.

Input:

- goal (required)
- context (optional)
- maxSteps (optional)
- model (optional; defaults to OLLAMA_MODEL then gemma4:e4b-it-q4_K_M)

Output:

- success
- steps_executed
- history of chosen actions
- result object
- error (when present)

Use cases and integration guidance:

- [AI_ORCHESTRATION_USE_CASES.md](AI_ORCHESTRATION_USE_CASES.md)
- [INTEGRATION.md](INTEGRATION.md)

## Session Persistence

Persistent profiles are stored under AGENT_EYE_PROFILE_ROOT.

- Cookies are loaded when a persistent profile starts
- Cookies are saved when session manager closes
- Profile name allows separate session histories per workflow/site

## Skill Management

Agent Eye features a project-local skill caching system that maps CSS selectors to page structures to avoid redundant LLM page-analysis queries.

### 1. How Skills Are Learned & Saved
- When the agent visits a page and calls the `browser_analyze_page` tool, the system checks if a matching skill pattern already exists.
- If no skill exists, the tool splits the page into chunks, summarizes them using the local LLM, and builds a structural `PageMap` (identifying main content vs noise selectors).
- This `PageMap` is automatically saved as a JSON skill file under the local `./agent-skills/<domain>.json` directory.
- Consecutive page loads on the same domain increments the `successCount` of the skill.

### 2. Matching and URL Routing
- Skill matching is entirely **URL-driven** (not prompt-driven).
- When a page is analyzed, the system extracts the domain and matches specific path patterns using the first two directory segments (e.g., `vnexpress.net/the-thao`).
- If no exact path-level pattern matches the current URL, the system falls back to the top-level domain pattern (`vnexpress.net`).

### 3. Managing Skills via CLI
You can inspect, refresh, or remove learned domain skills using the Skill CLI:

```bash
# List all learned domain skills
npx tsx examples/skill-cli.ts list

# View the full JSON pattern for a specific domain
npx tsx examples/skill-cli.ts show vnexpress.net

# Delete a skill (forces the agent to re-analyze page structure on next visit)
npx tsx examples/skill-cli.ts delete vnexpress.net
```

Alternatively, you can force the agent to overwrite an existing skill dynamically by calling `browser_analyze_page` with the `"forceReanalyze": true` argument.

## Security & Quality

**Code Quality**:

- Pre-commit git hooks (Husky) validate all tests before commit
- Enable with `npm run prepare`
- Set up guide: [HOOKS_SETUP.md](HOOKS_SETUP.md)

**License**:

- AGPL-3.0: Free for non-commercial and personal use
- Commercial use requires explicit permission

**Extraction Safety**:

- LLM confidence scoring prevents low-reliability extractions
- Field-specific thresholds apply per-field validation
- Evidence tracking for debugging extraction failures
- browser_evaluate_js restricted mode blocks dangerous API patterns unless explicitly unsafe
- Optional domain security blocks navigation to disallowed domains
- Memory guard blocks new navigations when critical threshold is reached

## Integration Tests

Relevant integration coverage:

- tests/integration/browser-tools.test.ts
- tests/integration/huntrix-golden-e2e.test.ts
- tests/integration/ai-orchestrator-agent-driven.test.ts

The integration tests validate:

- ai-orchestrator-agent-driven: High-level prompt execution with JSON extraction
- browser-tools: Screenshot waits for dynamic content (YouTube SPA hydration)
- dom extraction: 5-phase system (chunking, reconciliation, consensus, caching, thresholds)

## Client Integration & Production Simulation

For general browser automation goals, you should drive the browser step-by-step from your own orchestration service (as `ai_orchestrate_workflow` is optimized specifically for YouTube metadata extraction).

### 1. General Agent Loop Client Script

We provide a production-ready simulation client script in [examples/general-agent-client.ts](examples/general-agent-client.ts) that demonstrates how to:
- Connect to the `agent-eyes` MCP server over stdio transport.
- Query a local Ollama model (e.g. `gemma4:e4b-it-q4_K_M`) using simplified HTML context and action history.
- Run actions step-by-step using MCP tools.

### 2. Running Simulations

You can evaluate the system on any prompt goal using:

```bash
# Run with default goal (VNExpress news summary)
npx tsx examples/general-agent-client.ts

# Run with a custom prompt
npx tsx examples/general-agent-client.ts "search what is the best trend in github.com"
```

### 3. Capturing Debug Screenshots

For easier debugging, you can enable step-by-step browser screenshots by appending the `--screenshot` CLI option. This will capture viewports at each step using the `browser_screenshot` tool and write them to a local `debug-screenshots/` directory:

```bash
npx tsx examples/general-agent-client.ts "search what is the current stock for VCB (HOSE vn)" --screenshot
```

### 4. Integration Code Pattern

To call this MCP server from your own Node.js service, use the following code pattern:

```typescript
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: "npx",
  args: ["tsx", "src/index.ts"],
  cwd: "/path/to/agent-eyes",
});

const client = new Client(
  { name: "my-orchestrator", version: "1.0.0" },
  { capabilities: {} }
);

await client.connect(transport);

// 1. Navigate
await client.callTool({
  name: "browser_navigate",
  arguments: { url: "https://vnexpress.net" }
});

// 2. Get simplified page content for LLM context
const contentResult = await client.callTool({
  name: "browser_get_content",
  arguments: { format: "simplified-html", includeInteractiveMap: true }
});
const textContent = (contentResult as any).content?.find((c: any) => c.type === "text")?.text;
const payload = JSON.parse(textContent);
console.log(payload.content); // Simplified HTML content
console.log(payload.interactiveMap); // Actionable ID mapping

// 3. Interact (e.g. click element with data-agent-id="34")
await client.callTool({
  name: "browser_interact",
  arguments: { action: "click", target: "34" }
});

// 4. Capture screenshot for debugging
const screenshotResult = await client.callTool({
  name: "browser_screenshot",
  arguments: { fullPage: false }
});
const imageItem = (screenshotResult as any).content?.find((c: any) => c.type === "image");
if (imageItem?.data) {
  // imageItem.data contains raw base64 PNG data
  fs.writeFileSync("debug-step.png", Buffer.from(imageItem.data, "base64"));
}

await client.close();
```

