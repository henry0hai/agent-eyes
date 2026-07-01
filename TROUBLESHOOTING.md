# Troubleshooting Guide

## Common Issues

### Tests & Running

#### Tests OOM or Hang

**Symptom**: Tests crash with "heap out of memory" or hang indefinitely

**Solutions**:

```bash
# Increase Node heap size
NODE_OPTIONS='--max-old-space-size=1024' npm test

# Or run single test file
npm test -- ai-orchestrator-live.test.ts

# Check system memory
free -h  # Linux
vm_stat # macOS

# Close other applications to free memory
```

**Prevention**:

- Run AI tests separately: `npm run test:ai-live`
- Use the convenience script which has pre-configured memory
- Monitor memory during live tests

#### Ollama Connection Fails

**Symptom**: `Error: connect ECONNREFUSED 127.0.0.1:11434`

**Causes & Fixes**:

1. **Ollama not running**

   ```bash
   # Check if Ollama is running
   curl http://localhost:11434/api/tags

   # Start Ollama (macOS)
   ollama serve

   # Or start as service
   sudo systemctl start ollama  # Linux
   ```

2. **Wrong Ollama URL in .env**

   ```bash
   # Verify .env
   cat .env | grep OLLAMA_BASE_URL

   # Should be http://localhost:11434 (no trailing slash)
   # Not http://127.0.0.1:11434 (different on some systems)
   ```

3. **Ollama model not installed**

   ```bash
   # Check available models
   ollama list

   # Pull model if missing
   ollama pull gemma4:e4b-it-q4_K_M

   # Or use available model in .env
   OLLAMA_MODEL=llama2:latest
   ```

4. **Firewall blocking connection**

   ```bash
   # Try explicit localhost binding
   OLLAMA_HOST=127.0.0.1:11434 ollama serve
   ```

5. **Missing shared context settings**

   ```bash
   # Verify shared runtime settings
   cat .env | grep -E 'OLLAMA_(NUM_CTX|KEEP_ALIVE)'

   # Recommended defaults
   OLLAMA_NUM_CTX=16384
   OLLAMA_KEEP_ALIVE=10m
   ```

#### Playwright Chromium Missing

**Symptom**: `Error: browser.launch: Chromium not found`

**Fix**:

```bash
npx playwright install chromium
```

**Verify**:

```bash
npx playwright install-deps chromium
```

---

### Memory & Performance

#### Memory Pressure Alerts During Tests

**Symptom**: "Memory pressure: CRITICAL" warnings, extraction skipped

**Root Cause**: Memory monitoring incorrectly uses `heapTotal` instead of `heap_size_limit`

**Fix**:
Located in `src/utils/memory-monitor.ts`:

- Should use V8 `heap_size_limit` (actual limit)
- Not `heapTotal` (current usage)

See repo memory for correct implementation.

**Temporary Workaround**:

```bash
# Reduce other processes
# Or increase available memory
NODE_OPTIONS='--max-old-space-size=2048' npm test
```

#### Slow Extraction / Timeouts

**Symptom**: Extraction takes >30 seconds, hits timeout

**Causes**:

1. **Large page HTML** (>50MB)
   - Chunking takes time
   - LLM processes huge prompts

   **Fix**: Set content limit in .env

   ```bash
   AGENT_EYE_MAX_CHARS=50000
   ```

2. **Slow Ollama model**
   - Model inference is slow
   - Network latency to Ollama

   **Fix**: Use faster model or increase timeout

   ```bash
   OLLAMA_MODEL=tinyllama  # Faster
   AGENT_EYE_NAV_TIMEOUT_MS=60000  # 60 seconds
   ```

3. **Duplicate Ollama model instances (high RAM + lag)**
   - Symptom: `ollama ps` shows unexpectedly high memory for one model
   - Cause: mixed `num_ctx` values create separate model instances

   **Fix**: use one shared context size via `.env`

   ```bash
   OLLAMA_NUM_CTX=16384
   OLLAMA_KEEP_ALIVE=10m

   # Then restart server and verify
   ollama ps
   ```

4. **Consensus runs (Phase 3)**
   - Multiple extraction passes take longer
   - Default: 3 runs

   **Fix**: Reduce consensus runs (trade reliability for speed)

   ```typescript
   await runConsensusExtraction({
     consensusRuns: 2, // Default 3
     // ...
   });
   ```

#### Browser Crashes During Tests

**Symptom**: `Error: Target page, context or browser has been closed`

**Causes**:

1. **Memory pressure triggered cleanup**
   - Session closed to free memory

   **Fix**: See memory pressure section above

2. **Test cleanup not waiting**
   - Test ends before browser closes

   **Fix**: Add timeout in test

   ```typescript
   it('my test', async () => {
     // ...
   }, 30000); // 30 second timeout
   ```

---

### Browser Automation

#### Fatal `McpError: MCP error -32001: Request timed out` After "Blocking premature complete"

**Symptom**:

- Agent logs show a valid synthesized answer attempt
- Then: `Blocking premature complete: X/Y items collected`
- Then session closes with `MCP error -32001: Request timed out`

**Root Cause**:

- Completion gate correctly blocks early finalize for item-collection goals.
- Recovery path immediately calls follow-up tools (for example, `browser_analyze_page`) that may exceed timeout on heavy pages.
- If tool-call exceptions are not handled as recoverable errors, the run aborts and closes the MCP session.

**Current Behavior**:

- `examples/general-agent-client.ts` shared tool wrapper catches MCP call exceptions and returns `Error: ...` strings.
- Recovery logic can continue/fallback instead of crashing the whole run on one timeout.

**Mitigations**:

```bash
# Increase navigation timeout for heavier pages
AGENT_EYE_NAV_TIMEOUT_MS=60000

# Keep Ollama warm and stable (reduces downstream latency)
OLLAMA_NUM_CTX=16384
OLLAMA_KEEP_ALIVE=10m
```

**Operational Tip**:

- For collection goals (for example, "10 news items"), expect the 80% quality threshold gate to trigger by design when too few valid items are gathered. This is a safety feature, not a failure.

#### Navigation Fails, Page Not Loading

**Symptom**: `Error: net::ERR_TIMED_OUT` or blank page

**Causes**:

1. **Timeout too short**

   ```bash
   # Increase timeout
   AGENT_EYE_NAV_TIMEOUT_MS=60000
   ```

2. **Network issues**

   ```bash
   # Test connectivity
   curl https://example.com

   # Check if behind proxy
   env | grep -i proxy
   ```

3. **Site blocking Playwright**
   - Some sites detect Chromium

   **Workaround**: Use non-headless mode

   ```bash
   AGENT_EYE_HEADLESS=false npm test
   ```

#### CAPTCHA/Bot Detection

**Symptom**: "Please verify you're human" appears

**Causes**:

- Too many rapid requests to same site
- Missing realistic headers

**Mitigations** (imperfect):

1. Use persistent profiles (cookies persist)

   ```typescript
   browser_navigate({ url, profile: 'youtube' });
   ```

2. Add delays between actions

   ```typescript
   await page.waitForTimeout(2000); // 2 second pause
   ```

3. Use different user-agent per session
   - Already implemented in session manager

**Note**: Public sites (Google, YouTube) may still block. Use test credentials/private servers for reliable tests.

#### Screenshots Blank or Incomplete

**Symptom**: Screenshot PNG is empty or shows loading spinner

**Causes**:

1. **SPA not hydrated**
   - React/Vue components still rendering

   **Fix**: Screenshot tool has smart waits built-in

   ```bash
   browser_screenshot
   # Automatically waits for networkidle
   ```

2. **Invisible content (CSS hidden)**
   - Content outside viewport

   **Fix**: Scroll before screenshot

   ```typescript
   await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
   await page.screenshot();
   ```

---

### Data Extraction

#### Low Confidence Scores

**Symptom**: Extraction returns confidence < 0.5 for all fields

**Causes**:

1. **Page layout changed** (site updated)
   - LLM prompt doesn't match page structure

   **Fix**: Check page manually, update extraction fields

2. **Model too weak** for complex page
   - Model doesn't understand layout

   **Fix**: Use stronger model

   ```bash
   OLLAMA_MODEL=neural-chat:latest  # Stronger
   ```

3. **Page has no data** (paywall, redirect)
   - Expected fields missing

   **Fix**: Verify page has data

   ```bash
   browser_get_content format="text"
   # Check if content includes expected fields
   ```

#### Consensus Disagreement (Unanimous = False)

**Symptom**: Multiple runs return different values

**Causes**:

- LLM randomness (temperature > 0)
- Ambiguous page layout
- Multiple valid values (dates in different formats)

**Solutions**:

1. **Increase consensus runs**

   ```typescript
   await runConsensusExtraction({
     consensusRuns: 5, // More runs = higher confidence in majority
   });
   ```

2. **Improve prompt clarity**
   - Make extraction goal more specific
   - Add format requirements (e.g., "ISO 8601 date")

3. **Lower threshold requirements**
   ```typescript
   const result = enrichExtractionResult(extraction, {
     view_count: { confidence: 0.6 }, // Lower requirement
     upload_date: { confidence: 0.8 },
   });
   ```

---

### Development & Configuration

#### Type Errors After Dependency Update

**Symptom**: `error TS2307: Cannot find module X`

**Fix**:

```bash
# Rebuild TypeScript
npm run typecheck
npm run build

# Or clear cache
rm -rf dist/
npm run build
```

#### .env Not Loading

**Symptom**: `process.env.OLLAMA_MODEL` is undefined

**Causes**:

1. **File not in root**
   - Should be `/agent-eyes/.env`

   ```bash
   ls -la .env  # Check exists
   ```

2. **Using wrong variable name**

   ```bash
   # Wrong
   OLLAMA_MODEL_NAME=gemma

   # Right
   OLLAMA_MODEL=gemma4:e4b-it-q4_K_M
   ```

3. **dotenv not imported**
   - Already imported in `src/index.ts`
   - But verify if modifying startup

**Fix**:

```bash
# Ensure .env exists
cp .env.sample .env
# or: cp .env.example .env

# Verify format (no spaces around =)
cat .env | head -5
# Should show: KEY=value (not KEY = value)
```

#### Git Hooks Not Running

**Symptom**: Commit succeeds despite failing tests

**Causes**:

1. **Husky not initialized**

   ```bash
   npm run prepare
   ```

2. **Hook permissions wrong**

   ```bash
   chmod +x .husky/pre-commit
   ```

3. **Hook bypassed**
   ```bash
   git commit --no-verify  # Bypassed
   # Remove --no-verify to run hooks
   ```

---

### Integration & MCP

#### MCP Client Can't Connect

**Symptom**: `Error: Failed to connect to MCP server`

**Causes**:

1. **Server not running**

   ```bash
   npm run dev
   # Server should start on stdio
   ```

2. **Wrong transport**
   - Should use stdio (not HTTP)
   - See MCP protocol docs

3. **Port already in use** (if using HTTP)

   ```bash
   lsof -i :3000  # Find process using port
   kill <PID>
   ```

#### Tool Not Found in MCP

**Symptom**: `Error: Tool 'browser_navigate' not found`

**Causes**:

1. **Tool not registered in server.ts**
   - Check `server.ts` has tool schema
2. **Wrong tool name**
   - Tool names are exact: `browser_navigate` not `browserNavigate`

3. **Server not restarted after code change**

   ```bash
   npm run dev  # Restart server
   ```

---

### Deployment & Production

#### Environment Variables Leak

**Symptom**: Logs show `.env` contents

**Prevention**:

- Never commit `.env` file
- Use `.env.sample` (or `.env.example`) with template values
- Rotate secrets if accidentally logged

#### Memory Leak on Long-Running Server

**Symptom**: Memory usage grows over time, never freed

**Causes**:

- Unclosed browser contexts
- Event listeners not removed
- Cache growing unbounded

**Fix**:

- Ensure session cleanup: `SessionManager.closeSession()`
- Clear cache periodically: `cache.clear()`
- Monitor with: `node --inspect dist/index.js`

#### High CPU Usage

**Symptom**: CPU constantly at 100%

**Causes**:

- Infinite loop in orchestration
- Polling too frequently
- LLM model running locally (CPU intensive)

**Fix**:

- Check orchestration maxSteps limit
- Use GPU for Ollama if available
- Profile with: `node --prof`

---

## Debug Tips

### Enable Verbose Logging

```bash
# Playwright
DEBUG=pw:api npm run dev

# All debug logs
DEBUG=* npm test

# Specific module
DEBUG=agent-eyes:* npm run dev
```

### Browser Inspection

```bash
# See browser while running
AGENT_EYE_HEADLESS=false npm test

# Pause on test
PWDEBUG=1 npm test -- my.test.ts

# Chrome DevTools
node --inspect dist/index.js
# Open chrome://inspect in Chrome
```

### Inspect LLM Prompts

Add logging to `src/ai/ollama-client.ts`:

```typescript
console.log('LLM Prompt:', prompt); // Before sending
console.log('LLM Response:', response); // After receiving
```

### Memory Snapshot

```bash
node --expose-gc dist/index.js
# In another terminal
node
> require('heapdump').writeSnapshot('./heap-' + Date.now() + '.heapsnapshot')
# Analyze in Chrome DevTools → Memory
```

---

## Still Stuck?

1. **Search existing issues** — Your problem may be documented
2. **Check logs** — Look for stack traces or error details
3. **Review tests** — Tests often show correct usage patterns
4. **Read [DEVELOPMENT.md](DEVELOPMENT.md)** — Common dev patterns
5. **Inspect source** — Comments explain "why" code exists

---

**Remember**: Browser automation is unpredictable. Timeouts, retries, and fallbacks are your friends. 🎯
