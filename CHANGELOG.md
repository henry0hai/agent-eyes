# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.4] - 2026-07-06

### Added

- **Structured Data Extraction Tool (`browser_extract_structured`)**
  - New MCP tool in `src/tools/browser-extract-structured.ts` for LLM-based structured DOM extraction.
  - Supports five built-in templates: `showtime`, `news_article`, `product`, `search_result`, `generic`.
  - Single-record and list modes; `scopeSelector` scopes extraction to a DOM subtree; `consensus` mode for higher accuracy on small pages.
  - Registered in `src/server.ts` alongside existing tools.

- **Extraction Template Registry (`src/ai/extraction-templates.ts`)**
  - Centralized field definitions for all five templates with `minConfidence` and `criticality` per field.
  - `resolveTemplate(name, customFields?)` merges base template with per-call overrides.
  - `detectExtractionTemplate(goal)` auto-detects the appropriate template from goal text.

- **Generic Navigation Guard (`isNavigateAwayDuringExtraction`)**
  - Added in `src/ai/agent-evidence.ts` to block the LLM from navigating away from a schedule/booking page mid-extraction.
  - Works for any cinema or venue site (not CGV-specific) by detecting detail-page URL patterns and anchor selectors.

- **Structured Items State (`structuredItems` in `GeneralAgentState`)**
  - New optional field `structuredItems?: Record<string, any[]>` in `src/ai/general-agent-state.ts` to accumulate `browser_extract_structured` results per template.
  - `verifySubTaskEvidence` in `agent-evidence.ts` now checks `structuredItems.showtime` first before falling back to text/regex blob matching.

- **Heuristic Filtering for Generic News Content**
  - Added `isGenericSectionDescription(headline, snippet)` in `src/ai/news-gathering.ts` to detect section/category meta-descriptions and ad/promo content.
  - Added `GENERIC_SNIPPET_PATTERNS`, `AD_PROMO_PATTERNS`, and `CATEGORY_HEADLINE_PATTERNS` constant arrays.
  - `filterUsefulItems` now drops items flagged as generic descriptions or promotional content for news goals (with journalist-verb guard to prevent false positives on real reporting).
  - Extended `isLikelyJunkNewsItem` in `src/ai/run-evaluator.ts` with the same patterns for scoring consistency.

- **CGV Showtime Date Mismatch Detection (`isCgvShowtimeDateMismatch`)**
  - Added in `src/ai/agent-evidence.ts` to detect when collected showtimes do not match the requested date (today/tomorrow) on cgv.vn.
  - `getShowtimeGoalStatus` now also calls this check before declaring date evidence satisfied.

- **Schedule Page Readiness Probe (`isShowtimeExtractionReady`)**
  - Generic, site-agnostic check in `src/ai/agent-evidence.ts` that determines whether the current page has date-filtered showtimes available for in-place extraction.
  - Checks plan strategy, time patterns in `focusedContent`, and presence of date-tab or booking URL evidence.

- **Overly-Generic Click Target Guard (`isOverlyGenericClickTarget`)**
  - Added in `src/ai/agent-evidence.ts` with a static list of selectors (`a`, `button`, `.modal`, etc.) that the agent should never use as booking/widget click targets.

### Changed

- **General Agent Client Decomposition (Major Refactor)**
  - Decomposed `agents/general-agent-client.ts` from ~2,970 to ~1,130 lines (−62%) into dedicated modules:
    - `src/ai/agent-system-prompt.ts` — `SYSTEM_PROMPT` template.
    - `src/ai/agent-mcp-call.ts` — shared `callTool` MCP wrapper.
    - `src/ai/agent-evidence.ts` — evidence and goal-signal helpers.
    - `src/ai/agent-prompt-builder.ts` — keyword scoring and prompt construction.
    - `src/ai/agent-recovery.ts` — SERP escape, widget/cinema-text click, stuck-LLM synthesis, news-listing retry.
    - `src/ai/agent-final-step.ts` — chunked-answer + deep-research shortcuts for the terminal sub-task.
    - `src/ai/agent-tool-result-handlers.ts` — per-tool `parsed → state` update switch.
    - `src/ai/agent-post-eval.ts` — post-run evaluation, self-correction retry, run-log write, skill URL learning.
  - Runnable scripts folder renamed from `examples/` to `agents/`.
  - MCP client moved to `src/ai/mcp-client.ts`; shared JSON parsing moved to `src/utils/json-parse.ts`.

- **Improved URL Pattern Matching in SkillManager**
  - `findMatchingPattern` in `src/ai/skill-manager.ts` now performs regex-based segment-level matching instead of substring containment.
  - Bare-domain patterns are only applied at the site root (`/`), preventing a homepage-learned skill from being applied to deep booking/detail pages.
  - Tie-breaking by `qualityScore` (descending) when multiple patterns match.

- **CGV Recovery: Prioritize Location Links for Schedule Goals**
  - `src/ai/agent-recovery.ts` recovery flow now prefers CGV cinema location links when recovering from a schedule-goal SERP page.

- **404 Error Handling in Navigation**
  - `agents/general-agent-client.ts` navigation handler now detects 404 responses and branches to a SERP fallback rather than treating it as a successful page load.

- **Goal Planner: Location-First Strategy Refinement**
  - `src/ai/goal-planner.ts` updated to select `location-first` strategy earlier for cinema/schedule goals that specify a venue.

- **CGV Showtime Site ID Mismatch Detection (`isCgvShowtimeMismatch`)**
  - Checks that collected showtime booking URLs match the site ID of the target cinema (via `cgv_site_<id>` widget facts).

### Fixed

- **False Evidence on Navigation/Interaction Logs**
  - `buildStrictEvidenceBlob` in `src/ai/agent-evidence.ts` now filters `collectedData` entries that start with `"Navigated to:"`, include `"clicked"`, `"recovery"`, or `"completed"` before building the evidence string, preventing navigation/interaction noise from triggering premature goal satisfaction.

- **Booking Widget Selector Precision**
  - `getRememberedBookingButtonSelector` now requires both `btn-booking`/`quickbooking` class and matching booking-text (`mua vé`, `buy`, `book`) before returning a remembered selector, preventing generic widget facts from leaking into unrelated sub-tasks.

### Documentation

- Updated `README.md` to list `browser_extract_structured` and `browser_get_network_logs` in the MCP Tools section.
- Updated `ARCHITECTURE.md` to include `browser_extract_structured` in the system diagram and tools list; expanded tool handler table to list all registered tools.
- Updated doc and test path references from `examples/` to `agents/`.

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

**Last Updated**: 2026-07-06
