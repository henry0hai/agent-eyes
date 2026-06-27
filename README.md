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
