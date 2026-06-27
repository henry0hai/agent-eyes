#!/usr/bin/env node

import { runAiOrchestrateMcpClient } from "../src/examples/ai-orchestrate-mcp-client.js";

function buildGoal(query: string): string {
  return `
1. Navigate to google.com
2. Search for "${query}"
3. Click or navigate to the first YouTube result
4. Extract video metadata (view count, like count, upload date)
5. Export as JSON with keys view_count, like_count, upload_date
If any field is missing on page, return "unknown" for that field.
  `.trim();
}

async function main(): Promise<void> {
  const query = process.env.AI_LIVE_QUERY?.trim() || "huntrix golden lyrics";
  const model = process.env.OLLAMA_MODEL?.trim() || "gemma4:e4b-it-q4_K_M";

  // Real runs should use the installed Ollama model tag; the default matches the docs.

  const response = await runAiOrchestrateMcpClient({
    goal: buildGoal(query),
    maxSteps: 12,
    model,
  });

  if (response.isError) {
    const errorText = response.content?.[0]?.text ?? "AI orchestration failed";
    console.error(errorText);
    process.exit(1);
  }

  const payload = response.structuredContent ?? {};
  console.log(JSON.stringify(payload, null, 2));
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error(message);
  process.exit(1);
});
