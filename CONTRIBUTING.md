# Contributing to Agent Eyes

First off, thank you for your interest in contributing! 🎉 We welcome bug reports, feature suggestions, documentation improvements, and code contributions.

## Code of Conduct

We are committed to providing a welcoming and inclusive environment. Please be respectful and constructive in all interactions.

## Getting Started

### 1. Set Up Development Environment

```bash
git clone <repo>
cd agent-eyes
npm install
npx playwright install chromium
cp .env.sample .env
# or: cp .env.example .env
npm run prepare  # Enable git hooks
```

See [DEVELOPMENT.md](DEVELOPMENT.md) for detailed setup.

### 2. Understand the Project

- Read [README.md](README.md) for overview
- Review [ARCHITECTURE.md](ARCHITECTURE.md) for system design
- Check [EXTRACTION_PHASES.md](EXTRACTION_PHASES.md) for core algorithm

## Types of Contributions

### 🐛 Bug Reports

**Before submitting**, check if the issue already exists.

**When reporting**, include:

- OS, Node version, Playwright version
- Steps to reproduce
- Expected vs actual behavior
- Relevant error logs
- Screenshots/videos if applicable

**Example**:

```markdown
**Environment**: macOS 14, Node 22.14, Playwright 1.61

**Steps**:

1. Run `npm run test:ai-live`
2. Observe memory usage spike

**Expected**: Memory stabilizes after extraction

**Actual**: OOM kill after 3 extractions

**Logs**: [paste error stack]
```

### 💡 Feature Requests

Describe:

- The problem this solves
- Proposed solution
- Alternative approaches considered
- Use cases

**Example**:

```markdown
**Problem**: Extraction times exceed timeout on slow networks

**Proposed**: Add network retry with exponential backoff

**Alternatives**:

- Increase timeout (too inflexible)
- Add timeout env var (not user-friendly)

**Use case**: Automated data collection on unstable connections
```

### 📖 Documentation Improvements

- Fix typos, clarity issues
- Add missing examples
- Improve diagrams
- Translate docs (future)

### 💻 Code Contributions

**Small changes** (typos, simple fixes):

- Create a PR directly

**Medium changes** (new tool, refactor):

1. Open an issue to discuss approach
2. Wait for maintainer feedback
3. Create PR when approved

**Large changes** (new extraction phase, major refactor):

1. Open an issue with detailed design
2. Discuss with maintainers (may require ADR)
3. Get approval before writing code
4. Create draft PR early for feedback

## Development Workflow

### 1. Create a Branch

```bash
git checkout -b type/description
# Examples:
#   feature/consensus-voting
#   fix/memory-pressure-false-alert
#   docs/add-api-examples
```

Branch naming:

- `feature/` — new functionality
- `fix/` — bug fixes
- `refactor/` — code reorganization (no behavior change)
- `docs/` — documentation only
- `test/` — test additions/improvements
- `chore/` — maintenance tasks

### 2. Make Changes

**Style Guide**:

- Use TypeScript with strict mode (no `any`)
- 2-space indentation
- Prefer descriptive variable names
- Add comments for "why" not "what"
- Keep functions <50 lines when possible

**Before committing**:

```bash
# Type check
npm run typecheck

# Run tests
npm test

# Format check (if linter added)
npm run lint
```

### 3. Write Tests

**Required**:

- New features need tests
- Bug fixes should have regression tests
- Aim for >80% coverage

**Test structure**:

```typescript
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

describe('MyFeature', () => {
  let setup;

  beforeEach(() => {
    // Setup
  });

  afterEach(() => {
    // Cleanup
  });

  it('should do X when Y happens', async () => {
    const result = await myFeature(input);
    expect(result).toEqual(expected);
  });

  it('should handle error case', async () => {
    await expect(myFeature(badInput)).rejects.toThrow();
  });
});
```

**Running tests**:

```bash
# Full suite
npm test

# Single file
npm test -- my-feature.test.ts

# Matching pattern
npm test -- --grep "should do X"

# With coverage
npm test -- --coverage
```

### 4. Update Documentation

If your change affects:

- **User-facing behavior** → Update [README.md](README.md)
- **Setup/installation** → Update [DEVELOPMENT.md](DEVELOPMENT.md)
- **Architecture** → Update [ARCHITECTURE.md](ARCHITECTURE.md)
- **Extraction algorithm** → Update [EXTRACTION_PHASES.md](EXTRACTION_PHASES.md)
- **Integration patterns** → Update [AI_ORCHESTRATION_USE_CASES.md](AI_ORCHESTRATION_USE_CASES.md)

Add entry to [CHANGELOG.md](CHANGELOG.md) under "Unreleased":

```markdown
## Unreleased

### Added

- New feature description

### Fixed

- Bug fix description

### Changed

- Breaking change description
```

### 5. Commit Changes

Follow Conventional Commits:

```bash
git commit -m "type(scope): description

Optional body explaining why and how.

Fixes #123
```

**Types**:

- `feat` — new feature
- `fix` — bug fix
- `refactor` — code reorganization
- `test` — test additions
- `docs` — documentation
- `chore` — maintenance
- `perf` — performance improvement

**Examples**:

```txt
feat(extraction): add consensus voting with majority aggregation
fix(memory): use heap_size_limit instead of heapTotal
test(dom): add edge case for malformed HTML
docs(api): document ai_orchestrate_workflow parameters
```

### 6. Create Pull Request

**PR Title**: Use commit message format

```txt
feat(extraction): add consensus voting with majority aggregation
```

**PR Description**:

```markdown
## Description

What does this PR do?

## Motivation

Why is this change needed?

## Changes

- Bullet list of changes
- One per line

## Testing

How to test this?

## Checklist

- [ ] Tests added/updated
- [ ] Documentation updated
- [ ] CHANGELOG updated
- [ ] No breaking changes (or documented)
- [ ] Types are strict (no `any`)
```

**Example**:

````markdown
## Description

Adds majority voting for DOM extraction consensus to reduce variance in LLM outputs.

## Motivation

Single-pass extraction can return different values on repeated runs. Consensus voting across 3 runs improves reliability.

## Changes

- `runConsensusExtraction()` runs extraction N times
- Aggregates votes per field
- Returns voteCount and agreedValue in result

## Testing

```bash
npm test -- dom/llm-dom-extractor.test.ts
```
````

New tests in: `tests/dom/llm-dom-extractor-consensus.test.ts`

## Checklist

- [x] Tests added
- [x] Docs updated in EXTRACTION_PHASES.md
- [x] CHANGELOG updated
- [ ] No breaking changes
- [x] Strict types

```markdown
## Code Review Process

### What to Expect

1. **Automated Checks**
   - TypeScript compilation
   - Linting (if configured)
   - All tests must pass

2. **Manual Review**
   - Maintainers will review code quality
   - Ask clarifying questions if needed
   - Suggest improvements

3. **Feedback Cycle**
   - Address comments with commits (don't force-push yet)
   - Respond to questions
   - Request re-review when done

### Tips for Smooth Reviews

✅ **Do**:

- Keep PRs focused on one thing
- Break large changes into multiple PRs
- Add tests for all changes
- Document non-obvious code
- Respond promptly to feedback
- Thank reviewers

❌ **Don't**:

- Make huge PRs (>500 lines)
- Change unrelated code
- Skip tests
- Ignore review feedback
- Take criticism personally

## Licensing

By contributing, you agree your code will be licensed under **AGPL-3.0**. See [LICENSE](LICENSE) for details.

For commercial licensing questions, contact maintainers.

## Questions?

- Read [DEVELOPMENT.md](DEVELOPMENT.md)
- Check [TROUBLESHOOTING.md](TROUBLESHOOTING.md)
- Review existing PRs
- Ask in issues

---

Thank you for contributing! Your work helps make Agent Eyes better for everyone. 🙌
```
