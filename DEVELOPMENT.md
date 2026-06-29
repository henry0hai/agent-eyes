# Development Guide

## Local Setup

### Prerequisites

- Node >= 22.14.0
- Git
- Chromium (installed via Playwright)
- Ollama (for AI features; optional for basic browser tests)

### Installation

```bash
# 1. Install dependencies
npm install

# 2. Install Playwright Chromium
npx playwright install chromium

# 3. Copy environment file
cp .env.sample .env
# or: cp .env.example .env

# 4. Update .env with your settings (especially Ollama)
```

### Environment Configuration

**Required for AI tests**:

```bash
OLLAMA_BASE_URL=http://localhost:11434
OLLAMA_MODEL=gemma4:e4b-it-q4_K_M  # Or your installed model
OLLAMA_NUM_CTX=16384  # Shared context for all calls in this process
OLLAMA_KEEP_ALIVE=10m  # Keep model warm between rapid calls
RUN_LIVE_AI_ORCHESTRATOR_TEST=true  # Enable live AI tests
```

Important: keep `OLLAMA_NUM_CTX` consistent. Mixing context sizes can cause Ollama to load duplicate instances of the same model and spike memory usage.

**Optional**:

```bash
AGENT_EYE_HEADLESS=false    # See browser window during tests
AGENT_EYE_NAV_TIMEOUT_MS=60000  # Longer timeouts for debugging
```

See [.env.sample](.env.sample) or [.env.example](.env.example) for all options.

## Running the Server

### Development Mode

```bash
npm run dev
```

Starts the MCP server with hot reload. Connect a client to `stdio` port as per MCP protocol.

### Production Build

```bash
npm run build
npm start
```

### Type Checking

```bash
npm run typecheck
```

## Testing

### All Tests

```bash
npm test
```

Runs full test suite via Vitest. Default headless mode.

### Specific Test Suites

```bash
# Browser tools only (no Ollama required)
npm test -- browser-tools.test.ts

# DOM extraction tests
npm test -- dom/

# Integration tests (requires Ollama)
npm run test:ai-live

# End-to-end YouTube metadata extraction
npm run test:e2e

# MCP client example
npm run test:ai-client-example
```

### Running Live AI Tests

**Important**: Live AI tests require Ollama running and may need extra memory:

```bash
NODE_OPTIONS='--max-old-space-size=512' \
RUN_LIVE_AI_ORCHESTRATOR_TEST=true \
npm run test:ai-live
```

Or use the convenience script:

```bash
npm run test:ai-live
```

If tests hang or OOM:

- Increase `--max-old-space-size` to 1024
- Close other applications
- Check Ollama is running and responsive

### Debugging Tests

Run tests with visible browser output:

```bash
# Run single test file with browser visible
AGENT_EYE_HEADLESS=false npm test -- llm-dom-extractor.test.ts

# With extra logging
DEBUG=* npm test -- dom/

# Keep browser open after test
PWDEBUG=1 npm test -- browser-tools.test.ts
```

## Project Structure

```
src/
├── index.ts                 # MCP server entry point
├── server.ts               # MCP tool definitions & handlers
├── config.ts               # Configuration loading
├── types.ts                # Shared TypeScript types
│
├── ai/
│   ├── ollama-client.ts    # Ollama API wrapper
│   ├── workflow-orchestrator.ts  # Task orchestration logic
│   └── index.ts
│
├── browser/
│   └── session-manager.ts  # Playwright session lifecycle
│
├── dom/
│   ├── llm-dom-extractor.ts       # 5-phase extraction
│   ├── optimize-dom.ts             # DOM chunking & optimization
│   └── [phase tests]
│
├── tools/                  # MCP tool implementations
│   ├── browser-*.ts        # Navigation, screenshots, etc.
│   ├── ai-orchestrator.ts  # Orchestration tool handler
│   └── index.ts
│
└── utils/
    ├── domain-security.ts  # Allowlist/denylist
    ├── memory-monitor.ts   # Memory pressure checks
    ├── script-security.ts  # Script sandboxing
    └── tokenizer.ts        # Token counting
```

## Key Components

### LLM-Based DOM Extraction

Located in `src/dom/llm-dom-extractor.ts`:

**5-Phase Pipeline**:

1. **Chunked Extraction** — Semantically chunk HTML, run LLM per chunk
2. **Reconciliation** — Global pass to resolve conflicts
3. **Consensus Voting** — Multi-run aggregation for reliability
4. **DOM Caching** — Skip extraction if layout unchanged
5. **Field Thresholds** — Per-field confidence requirements

**Main Functions**:

- `extractFieldsFromDomWithLlm()` — Phase 1+2
- `runConsensusExtraction()` — Phase 3 with voting
- `computeDomFingerprint()` — Phase 4 caching
- `enrichExtractionResult()` — Phase 5 thresholds

See [EXTRACTION_PHASES.md](EXTRACTION_PHASES.md) for detailed architecture.

### AI Orchestration

Located in `src/ai/workflow-orchestrator.ts`:

- Sends task goal + browser state to Ollama
- Model chooses next action (navigate, search, click, extract)
- Maintains action history and decision reasoning
- Returns structured result with confidence scores

### Browser Session Manager

Located in `src/browser/session-manager.ts`:

- Persistent sessions via Playwright contexts
- Cookie save/load per profile
- Incognito support for ephemeral sessions
- Memory-aware session cleanup

## Common Development Tasks

### Add a New Browser Tool

1. Create handler in `src/tools/browser-*.ts`
2. Export from `src/tools/index.ts`
3. Register in `src/server.ts` with tool schema
4. Add tests in `tests/integration/`

Example:

```typescript
// src/tools/browser-example.ts
export async function browserExample(params: { query: string }): Promise<string> {
  // Implementation
}

// src/server.ts
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name === 'browser_example') {
    return browserExample(request.params.arguments);
  }
});
```

### Update DOM Extraction Logic

Edit `src/dom/llm-dom-extractor.ts`:

- Modify chunking strategy in `chunkHtmlSemantically()`
- Adjust reconciliation in `reconcileCandidatesWithLlm()`
- Tune confidence calculation in `enrichExtractionResult()`

Test changes:

```bash
npm test -- dom/llm-dom-extractor.test.ts
```

### Adjust Memory Monitoring

Edit `src/utils/memory-monitor.ts`:

- Heap size thresholds: adjust percentage values
- Pressure levels: modify CRITICAL_THRESHOLD
- Behavior: change what actions trigger cleanup

Note: Uses V8 `heap_size_limit` not `heapTotal` (see repo memory).

### Enable Git Hooks

```bash
npm run prepare
```

This enables Husky pre-commit hooks that run full test suite before commits. Bypass with:

```bash
git commit --no-verify  # Not recommended
```

Hook configuration lives in `.husky/pre-commit`. The default hook runs `npm test` before each commit and aborts on failure.

## Troubleshooting

### Tests OOM or Hang

```bash
# Increase memory
NODE_OPTIONS='--max-old-space-size=1024' npm test

# Or run single test file
npm test -- ai-orchestrator-live.test.ts
```

### Ollama Connection Fails

```bash
# Check Ollama is running
curl http://localhost:11434/api/tags

# Check config in .env
cat .env | grep OLLAMA

# Restart Ollama
ollama serve
```

### Playwright Chromium Missing

```bash
npx playwright install chromium
```

### Memory Pressure Alerts During Tests

See repo memory note: use heap_size_limit, not heapTotal. Adjust thresholds in `src/utils/memory-monitor.ts` if needed.

### Type Errors After Dependency Changes

```bash
npm run typecheck
# If needed, rebuild
npm run build
```

See [TROUBLESHOOTING.md](TROUBLESHOOTING.md) for more issues.

## Code Style

- **TypeScript** — Strict mode enabled, no `any`
- **Imports** — Use absolute imports from `src/`
- **Async** — Prefer async/await over callbacks
- **Error Handling** — Throw descriptive errors with context
- **Tests** — Use Vitest, aim for >80% coverage
- **Comments** — Document "why", not "what" code does

## Before Committing

```bash
# 1. Type check
npm run typecheck

# 2. Run all tests (required by git hooks)
npm test

# 3. Manual testing
npm run dev  # Start server, test manually

# 4. Commit
git commit -m "type(scope): description"
```

Commit messages follow Conventional Commits:

- `feat:` new feature
- `fix:` bug fix
- `docs:` documentation
- `test:` test additions
- `refactor:` code reorganization

## Performance Tips

### Speed Up Tests

```bash
# Run only tests matching pattern
npm test -- --grep "DOM extraction"

# Skip slow integration tests
npm test -- --exclude "tests/integration/"
```

### Profiling Browser Performance

```bash
AGENT_EYE_HEADLESS=false npm run test:e2e
# Watch Chrome DevTools Network tab
```

### Memory Profiling

```bash
# Use Node's built-in inspector
node --inspect dist/index.js
# Open chrome://inspect in Chrome
```

## Resources

- [TypeScript Handbook](https://www.typescriptlang.org/docs/)
- [Playwright Docs](https://playwright.dev/)
- [Vitest Docs](https://vitest.dev/)
- [MCP Specification](https://modelcontextprotocol.io/specification/)
- [Ollama Documentation](https://ollama.ai/)

## Getting Help

- Check [TROUBLESHOOTING.md](TROUBLESHOOTING.md)
- Review test files for usage examples
- Search existing issues
- Ask in discussions (if enabled)

---

Happy coding! 🚀
