import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface AiOrchestrateMcpClientOptions {
  goal: string;
  context?: string;
  maxSteps?: number;
  model?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface AiOrchestrateMcpClientResult {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  toolResult?: unknown;
  isError?: boolean;
}

function getRepoRoot(): string {
  return path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
}

export async function runAiOrchestrateMcpClient(
  options: AiOrchestrateMcpClientOptions,
): Promise<AiOrchestrateMcpClientResult> {
  const transport = new StdioClientTransport({
    command: options.command ?? "npm",
    args: options.args ?? ["run", "dev"],
    cwd: options.cwd ?? getRepoRoot(),
    env: options.env,
    stderr: "inherit",
  });

  const client = new Client(
    {
      name: "agent-eye-orchestrate-client",
      version: "1.0.0",
    },
    {
      capabilities: {},
    },
  );

  await client.connect(transport);

  try {
    const result = await client.callTool({
      name: "ai_orchestrate_workflow",
      arguments: {
        goal: options.goal,
        context: options.context,
        maxSteps: options.maxSteps,
        model: options.model,
      },
    });

    if ("toolResult" in result) {
      const structuredContent =
        typeof result.toolResult === "object" && result.toolResult !== null
          ? (result.toolResult as Record<string, unknown>)
          : undefined;

      return {
        toolResult: result.toolResult,
        structuredContent,
      };
    }

    return result;
  } finally {
    await client.close();
  }
}
