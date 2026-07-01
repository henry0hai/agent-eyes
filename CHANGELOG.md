# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Refactor Notes

- Renamed the runnable scripts folder to `agents/`.
- Moved the reusable MCP client into `src/ai/mcp-client.ts` and extracted shared JSON parsing and loop-signature helpers into `src/utils/json-parse.ts` and `src/ai/agent-loop-utils.ts`.
- Decomposed the flagship `agents/general-agent-client.ts` script from ~2,970 to ~1,130 lines (−62%) by moving cohesive helpers into dedicated modules under `src/ai/`:
  - `agent-system-prompt.ts` — the SYSTEM_PROMPT template.
  - `agent-mcp-call.ts` — the shared `callTool` MCP wrapper.
  - `agent-evidence.ts` — evidence and goal-signal helpers (`stripDiacritics`, `containsTargetCinema`, `verifySubTaskEvidence`, `getShowtimeGoalStatus`, `isVideoMetricsGoal`, remembered-selector lookups, etc.).
  - `agent-prompt-builder.ts` — keyword scoring and prompt construction (`extractGoalKeywords`, `scoreInteractiveElement`, `buildFocusedContentForPrompt`, `buildPrompt`).
  - `agent-recovery.ts` — SERP escape, widget/cinema-text click, stuck-LLM synthesis, and news-listing retry strategies.
  - `agent-final-step.ts` — chunked-answer + deep-research shortcuts for the terminal sub-task (`tryBuildFinalStepShortcut`).
  - `agent-tool-result-handlers.ts` — the per-tool `parsed → state` switch that updates focused content, page type, collected facts, and interactive-widget selectors after every MCP call (`applyToolResult`, `formatResult`).
  - `agent-post-eval.ts` — post-run heuristic evaluation, self-correction retry, run-log write, and skill URL-pattern learning (`runPostRunEvaluation`).
  - The main script now focuses on setup, the primary `runAgent()` step loop with its guard rails, and glue between the extracted modules; behaviour is unchanged.

### Documentation

- Updated the public docs and test references to use the `agents/` folder path.

## [1.1.3] - 2026-06-30

### Added

- **News Collection Quality Gates (General Agent Loop)**
  - Added threshold-based guards in `agents/general-agent-client.ts` to block premature `complete` and `advance_subtask` when collection goals do not meet minimum coverage (80% of requested item count).
  - Added deterministic shortfall recovery path: infinite-scroll re-analysis first, then fallback listing-page navigation.

- **Prompt Smart-Chunking for Focused Content**
  - Updated focused-content prompt construction to favor semantic section boundaries over blind offset slicing, improving context completeness for synthesis.

### Changed

- **News Item Filtering Strategy**
  - Updated `src/ai/news-gathering.ts` item filtering to prioritize high-confidence article URLs and suppress low-confidence hub/category links when sufficient high-confidence items are available.

- **Post-Run Evaluation Positioning**
  - Heuristic evaluator remains the primary operational scorer for speed/stability; LLM-judge remains optional for deeper semantic review.

### Fixed

- **MCP Timeout Crash in Recovery Flow**
  - Hardened `agents/general-agent-client.ts` shared MCP tool wrapper to catch `client.callTool()` exceptions and return recoverable `Error: ...` results, preventing full-session aborts on single `-32001` timeout events during shortfall recovery.

### Documentation

- Updated `README.md`, `ARCHITECTURE.md`, and `TROUBLESHOOTING.md` to reflect the news-gathering hardening pipeline, timeout-safe recovery behavior, and evaluator usage guidance.

## [1.1.2] - 2026-06-29

### Added

- **Pre-Flight Goal Planning Flow (`ai_plan_goal`)**
  - Integrated a new structured pre-flight planning step using the `GoalPlanner` before the browser step loop begins. The model spelling-corrects goals, extracts relevant entities, picks a deterministic strategy (e.g. `search-first`), and decomposes the goal into sequential sub-tasks with criteria and step budgets.

- **Live DOM Tree Builder with BFS/DFS Support**
  - Implemented `DOMTreeBuilder` in `src/dom/dom-tree-builder.ts` to construct a simplified, lightweight model of the active browser DOM.
  - Added Breadth-First Search (`bfs`) and Depth-First Search (`dfs`) traversal support to enable structured level-order scanning of DOM interactive targets.

- **LLM Parse Recovery with Dynamic Context Pruning**
  - Implemented a 3-attempt generation retry loop in `general-agent-client.ts` to handle malformed LLM responses or JSON parsing errors.
  - Added dynamic context pruning on retry: truncates `focusedContent` to 2000 characters, prunes execution history to the last 2 steps, and caps the collected memory list to the 20 most recent facts to optimize context window usage.
  - Added auto-logging of failed raw LLM responses to the `debug-json-failures/` directory on final failure to assist in model evaluation.

- **Chunked Answer Builder for Unlimited Final Output Length (`ChunkedAnswerBuilder`)**
  - Added `ChunkedAnswerBuilder` in `src/ai/chunked-answer-builder.ts` to write final responses in sequential batches rather than a single LLM call.
  - Generates summaries in batches of N (e.g. 5) items at a time, keeping both input prompt and output predict budgets small.
  - Bypasses local model token limits (`num_predict`) and prevents silent truncation during long summaries or list generation, allowing arbitrarily long output generation.

### Changed

- **Ollama Runtime Stability and Memory Behavior**
  - Standardized runtime config around a shared context window (`OLLAMA_NUM_CTX`) to prevent duplicate model instances caused by mixed `num_ctx` values.
  - Added model warm retention support via `OLLAMA_KEEP_ALIVE` for smoother back-to-back planner/chunked-answer calls.

- **Selector Resolution Normalization**
  - Added attribute selector resolution normalization in `resolveSelector` to intercept hallucinated absolute URLs (e.g. `[href="https://..."]`) and convert them back to relative contains matches (`[href*='/...']`).

- **Tool Execution Stability & Sub-task Advance Guard**
  - Gated the `advance_subtask` trigger in `general-agent-client.ts` behind `toolSucceeded` checks so failed actions (such as failed navigation or 0-element clicks) do not blindly advance agent plan state.

- **Robust Eval Parser & Test Verification**
  - Updated `parseNumberedItemsWithUrl` in `agent-eval.test.ts` to use a split-based line parser, bypassing lookahead regex bugs under multiline search/extraction targets.
  - Added full carriage return (`\r?\n`) support to match blocks reliably under varying Vitest/TTY test environments.

### Documentation

- Updated `.env.example`, `.env`, `README.md`, `DEVELOPMENT.md`, `ARCHITECTURE.md`, `TROUBLESHOOTING.md`, and `agents/README.md` with the new Ollama runtime settings and operational guidance.

## [1.1.1] - 2026-06-28

### Added

- **Absolute URL Resolution (Root-Cause Fix for Relative/Broken Links)**
  - Implemented a pre-processing `makeUrlsAbsolute` helper to convert all relative paths in `href`, `src`, `srcset`, and lazy-load attributes into absolute URLs before DOM optimization, page mapping, or section extraction.
  - Added a comprehensive unit test suite in `tests/utils/browser-helpers.test.ts` verifying correct URL resolution for relative paths, image sources, srcsets, lazy-load targets, and protocol-relative links.

### Fixed

- Fixed the browser agent returning relative source URLs (e.g. `/article-slug.html`) or partial hostnames (e.g. `https://article-slug.html` with missing domain) by pre-resolving URLs immediately after fetching HTML from the active page.

## [1.1.0] - 2026-06-28

### Added

- **DOM-Aware Selector Generation (Root-Cause Fix)**
  - Added live-DOM candidate extraction so selector generation no longer depends only on markdown-converted chunks.
  - Added selector validation against actual DOM matches to reject zero-match/hallucinated selectors.
  - Added resilient selector merging strategy: validated LLM selectors + DOM-discovered candidates.

- **Structured Citation Extraction (`items[]`)**
  - Added structured extraction for section items with fields like headline, text snippet, source URL, image URL, and related links.
  - Added relative-to-absolute URL normalization for links and media.
  - Added lazy-load image support (`data-src`, `data-lazy-src`, `srcset`, etc.) and tracking-pixel filtering.

- **Richer Tool Payload Diagnostics**
  - `browser_analyze_page` now includes selector diagnostics and matched-element counts to make extraction quality explicit.
  - `browser_extract_section` now includes structured `items[]` per section and total item counts.

- **General Agent Prompt Guardrails**
  - Added explicit source-citation rules in agent simulation prompts.
  - Improved loop/stale-skill guard behavior for repeated extraction failures.

- **Documentation Examples**
  - Expanded README simulation examples with real command/output patterns:
    - CNN 10-news summary
    - YouTube metadata extraction
    - OpenAI vs Claude comparison + benchmark table
    - Alphaus Cloud company profile discovery
    - Lynk & Co 08 localized price discovery (HCMC)

### Changed

- Improved fresh-analysis reliability on dynamic pages by favoring selectors proven to exist in current DOM.
- Reduced false-positive "successful analysis" responses where selectors had no real matches.

### Fixed

- Fixed stale skill refresh loops where re-analysis could still emit generic selectors that did not match page structure.
- Fixed source attribution quality gaps by surfacing concrete URLs/images in structured extraction output.

## [1.0.0] - 2026-06-23

### Added

- **5-Phase LLM-Based DOM Extraction**
  - Phase 1: Chunked extraction with per-field confidence scoring
  - Phase 2: Global reconciliation pass for conflict resolution
  - Phase 3: Consensus voting across multiple runs (improves reliability)
  - Phase 4: DOM fingerprint caching to skip redundant extractions
  - Phase 5: Field-specific confidence thresholds for domain-aware validation

- **Core Browser Tools**
  - `browser_navigate` — Navigate to URL, go back/forward
  - `browser_get_content` — Extract text, markdown, or structured data
  - `browser_search` — Search for text on page
  - `browser_interact` — Click, fill inputs, hover elements
  - `browser_screenshot` — Capture pages with intelligent SPA waits
  - `browser_evaluate_js` — Execute JavaScript in page context

- **AI Orchestration**
  - `ai_orchestrate_workflow` — High-level task runner with LLM decision-making
  - Multi-step action sequences with reasoning tracking
  - Structured JSON output with confidence scores
  - Fallback logic and retry handling

- **Session Management**
  - Persistent browser profiles with cookie save/load
  - Incognito sessions for ephemeral workflows
  - Per-profile session storage (`~/.agent-eye/profiles`)
  - Automatic context cleanup on memory pressure

- **Security Features**
  - Domain allowlist/denylist enforcement
  - JavaScript sandboxing for eval operations
  - Memory pressure protection (prevents OOM)
  - Token counting for LLM prompt budgeting

- **Developer Experience**
  - Pre-commit git hooks (Husky) for test validation
  - Comprehensive test coverage (unit + integration + e2e)
  - TypeScript with strict mode
  - dotenv support for configuration
  - Detailed error messages and logging

- **Documentation**
  - [README.md](README.md) — Quick start and feature overview
  - [DEVELOPMENT.md](DEVELOPMENT.md) — Local setup, testing, debugging
  - [CONTRIBUTING.md](CONTRIBUTING.md) — Community contribution guidelines
  - [ARCHITECTURE.md](ARCHITECTURE.md) — System design and module reference
  - [EXTRACTION_PHASES.md](EXTRACTION_PHASES.md) — Deep dive into DOM extraction
  - [AI_ORCHESTRATION_USE_CASES.md](AI_ORCHESTRATION_USE_CASES.md) — Integration patterns
  - [TROUBLESHOOTING.md](TROUBLESHOOTING.md) — Common issues and solutions

### Technical Details

- **Runtime**: Node >= 22.14.0
- **Browser Engine**: Playwright + Chromium
- **LLM Integration**: Ollama (local models)
- **Protocol**: MCP (Model Context Protocol)
- **Test Framework**: Vitest
- **License**: AGPL-3.0

### Known Limitations

- Single-threaded orchestration (LLM calls sequential)
- DOM extraction works best with well-structured HTML
- Public sites may trigger bot detection (use session persistence)
- Consensus voting adds 3x extraction time (trade: reliability)
- Memory caching limited to session duration

---

## Release Philosophy

**Versioning**: This project follows Semantic Versioning

- `MAJOR` — Breaking API changes
- `MINOR` — New features, backward compatible
- `PATCH` — Bug fixes, backward compatible

**Release Cadence**: As-needed, after community feedback and testing

**Beta Status**: v1.0.0 is first stable release. API may evolve based on usage patterns.

---

## Future Roadmap

### v1.2.0 (Planned)

- [ ] Parallel consensus extraction runs (performance)
- [ ] Advanced caching strategies (LRU, TTL)
- [ ] Request/response interceptors
- [ ] Custom extraction templates per domain
- [ ] Video frame extraction

### v1.3.0 (Research)

- [ ] Distributed extraction across workers
- [ ] Fine-tuning framework for domain-specific models
- [ ] GraphQL query builder for structured data
- [ ] Multi-language support

### Long-term

- [ ] Visual regression testing tools
- [ ] Natural language test generation
- [ ] Cross-browser support (Firefox, Safari)
- [ ] Mobile device emulation

---

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to contribute to this project.

**Areas we welcome**:

- Bug fixes with test coverage
- Documentation improvements
- Performance optimizations
- Example integrations
- Language/framework bindings

---

## Support

- 📖 [Read the documentation](README.md)
- 🐛 [Report issues](../../issues)
- 💬 [See troubleshooting guide](TROUBLESHOOTING.md)
- 👥 [Join community discussions](../../discussions)

---

## License

Agent Eyes is licensed under **AGPL-3.0** — free for personal, educational, and non-commercial use.

See [LICENSE](LICENSE) for full terms and commercial licensing options.

---

**Last Updated**: 2026-06-28
