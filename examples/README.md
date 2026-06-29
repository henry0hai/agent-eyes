# Examples

This directory contains example scripts demonstrating how to use Agent Eyes programmatically.

## Files

### `youtube-search-client.ts`

**Purpose**: Search for a YouTube video and extract metadata using the AI orchestration workflow.

**What it demonstrates**:

- Connecting to the MCP server
- Calling `ai_orchestrate_workflow` with a multi-step goal
- Parsing confidence scores from the response
- Handling extraction results

**Usage**:

```bash
# Start the MCP server first
npm run dev

# In another terminal
npm run ts-node examples/youtube-search-client.ts
```

**Output**:

```json
{
  "success": true,
  "steps_executed": 4,
  "result": {
    "view_count": "1,240",
    "like_count": "303",
    "upload_date": "Jul 1, 2025"
  },
  "extractionDetails": {
    "view_count": { "confidence": 0.92, "evidence": "1,240 views" }
  }
}
```

### `ai-orchestrate-mcp-client.ts`

**Purpose**: Full MCP client implementation showing stdio-based communication.

**What it demonstrates**:

- Spawning MCP server as subprocess
- Sending tool calls via stdio
- Parsing MCP protocol responses
- Error handling

**Usage**:

```bash
npm run ts-node examples/ai-orchestrate-mcp-client.ts
```

**Advanced**: Use as template for integrating Agent Eyes into your application:

```typescript
import { spawn } from 'child_process';

const server = spawn('npm', ['run', 'start'], {
  cwd: '/path/to/agent-eyes',
});

// Send MCP requests to server.stdin
// Read responses from server.stdout
```

### `skill-cli.ts`

**Purpose**: Command-line tool to manage learned domain skills stored locally in `./agent-skills/`.

**What it demonstrates**:

- Inspecting the skill cache (`list` and `show` commands)
- Removing skills manually to force the agent to re-analyze pages on next run (`delete` command)
- Refreshing instructions

**Usage**:

```bash
# List all learned domain skills
npx tsx examples/skill-cli.ts list

# Show the pattern schema for vnexpress.net
npx tsx examples/skill-cli.ts show vnexpress.net

# Force re-learning for a domain by deleting its JSON pattern
npx tsx examples/skill-cli.ts delete vnexpress.net
```

## Building Your Own Integration

### Option 1: Stdio (Recommended for Local Use)

```typescript
import { spawn } from 'child_process';

const server = spawn('npm', ['run', 'start']);

// Send JSON-RPC 2.0 request
server.stdin.write(
  JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'ai_orchestrate_workflow',
      arguments: {
        goal: "Search YouTube for 'agent eyes' and extract view count",
        maxSteps: 12,
      },
    },
  }),
);

server.stdout.on('data', (data) => {
  const response = JSON.parse(data);
  console.log(response.result);
});
```

### Option 2: HTTP Wrapper

For external services, wrap Agent Eyes in an HTTP layer:

```typescript
import express from 'express';
import { spawn } from 'child_process';

const app = express();
const server = spawn('npm', ['run', 'start']);

app.post('/api/orchestrate', (req, res) => {
  // Forward to MCP server
  const result = callMcpTool('ai_orchestrate_workflow', req.body);
  res.json(result);
});

app.listen(3000);
```

### Option 3: Direct Import (TypeScript)

For integrated Node.js applications:

```typescript
import * as agentEyes from 'agent-eyes';

// Initialize
const orchestrator = new agentEyes.WorkflowOrchestrator({
  ollamaUrl: 'http://localhost:11434',
  model: 'gemma4:e4b-it-q4_K_M',
});

// Run task
const result = await orchestrator.run({
  goal: '...',
  maxSteps: 12,
});
```

_(Note: Direct import not yet exposed in this version; use stdio approach)_

## Common Patterns

### Pattern 1: Content Extraction

Extract structured data from a webpage:

```typescript
const result = await mcpCall('ai_orchestrate_workflow', {
  goal: `
    1. Navigate to example.com/product/123
    2. Wait for page to load
    3. Extract: title, price, description, availability
    4. Return JSON with these keys
  `,
  maxSteps: 8,
  model: 'gemma4:e4b-it-q4_K_M',
});

if (result.success && result.extractionDetails.price.confidence > 0.8) {
  console.log('Price:', result.result.price);
}
```

### Pattern 2: Multi-Step Workflow

Automate a series of actions:

```typescript
const result = await mcpCall('ai_orchestrate_workflow', {
  goal: `
    1. Navigate to github.com/login
    2. Sign in with username and password
    3. Go to account settings
    4. Extract: email, two-factor-enabled, created_date
    5. Return as JSON
  `,
  context: 'Use provided credentials from env vars',
  maxSteps: 20,
});
```

### Pattern 3: Search & Verify

Search for content and verify it exists:

```typescript
const result = await mcpCall('ai_orchestrate_workflow', {
  goal: `
    1. Go to google.com
    2. Search for "agent eyes github"
    3. Find the first GitHub repository link
    4. Click on it
    5. Extract: stars, forks, language, description
    6. Return as JSON
  `,
  maxSteps: 12,
});

if (result.success) {
  // Use result.extractionDetails for confidence checks
  console.log(`${result.result.stars} stars (${result.extractionDetails.stars.confidence})`);
}
```

### Pattern 4: Session Reuse

Use persistent profiles for repeated operations:

```bash
# First run: builds session cache
npm run warm-session

# Then: orchestrator reuses cookies, faster extractions
ai_orchestrate_workflow({
  goal: "...",
  maxSteps: 8,
  // Session automatically reused
})
```

## Testing Your Integration

```bash
# Type check examples
npm run typecheck

# Run example client
npm run ts-node examples/ai-orchestrate-mcp-client.ts

# Or run as test
npm run test:ai-client-example
```

## Troubleshooting Examples

### "MCP server connection failed"

- Ensure `npm run dev` is running in another terminal
- Check MCP server logs for errors

### "Orchestration returned low confidence"

- Increase `maxSteps` to allow more retries
- Make goal more specific
- Check page structure (site may have changed)

### "Timeout or hanging"

- Increase timeout: `AGENT_EYE_NAV_TIMEOUT_MS=60000`
- Reduce `maxSteps` to avoid infinite loops
- Check network connectivity

## Next Steps

1. **Customize for your use case**
   - Modify goal to match your workflow
   - Adjust field names in extraction prompts

2. **Integrate into your service**
   - Use stdio approach for subprocess control
   - Wrap in HTTP for external services
   - Handle confidence scores for validation

3. **Optimize performance**
   - Use persistent profiles (`AGENT_EYE_PROFILE_ROOT`)
   - Enable DOM caching (automatic)
  - Tune Ollama model selection
  - Keep one shared Ollama context (`OLLAMA_NUM_CTX`) and set `OLLAMA_KEEP_ALIVE=10m`

See [AI_ORCHESTRATION_USE_CASES.md](../AI_ORCHESTRATION_USE_CASES.md) for integration patterns and [DEVELOPMENT.md](../DEVELOPMENT.md) for setup.

---

Have a question? Check [TROUBLESHOOTING.md](../TROUBLESHOOTING.md) or open an issue!
