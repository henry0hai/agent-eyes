# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
