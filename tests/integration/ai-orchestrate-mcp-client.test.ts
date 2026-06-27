import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runAiOrchestrateMcpClient } from "../../src/examples/ai-orchestrate-mcp-client.js";

const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const fixtureServer = path.resolve(repoRoot, "tests/fixtures/mock-ai-orchestrator-server.ts");
const tsxBinary = path.resolve(repoRoot, "node_modules/.bin/tsx");

describe("ai orchestrate MCP client example", () => {
  it("connects over stdio and receives structured JSON", async () => {
    const response = await runAiOrchestrateMcpClient({
      command: tsxBinary,
      args: [fixtureServer],
      cwd: repoRoot,
      goal: 'Search for "huntrix golden lyrics" and extract metadata',
      // This fixture test validates the stdio MCP transport, not Ollama itself.
      // The mock server ignores the model value, so a placeholder is fine here.
      model: "mock-model",
      maxSteps: 4,
    });

    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toBeDefined();
    expect(response.structuredContent).toHaveProperty("success", true);
    expect(response.structuredContent?.result).toMatchObject({
      view_count: "1.25M views",
      like_count: "25K likes",
      upload_date: "Jun 15, 2024",
    });
  }, 30000);
});
