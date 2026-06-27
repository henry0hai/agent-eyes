/**
 * MCP Tool: AI Orchestrated Browser Automation
 * Uses Ollama to intelligently drive browser workflows
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { OllamaClient } from "../ai/ollama-client.js";
import { WorkflowOrchestrator } from "../ai/workflow-orchestrator.js";
import type { SessionManager } from "../browser/session-manager.js";

const orchestrateInputSchema = z.object({
  goal: z.string().describe('The desired outcome, e.g. "Search for huntrix golden lyrics on google and open the first YouTube result"'),
  context: z.string().optional().describe("Optional context about what you've already done or current state"),
  maxSteps: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Maximum number of actions the AI should take (default: 10)"),
  model: z
    .string()
    .optional()
    .describe("Ollama model to use. Examples: gemma4:e4b-it-q4_K_M, llama2, neural-chat (default: gemma4:e4b-it-q4_K_M)"),
  screenshotDir: z
    .string()
    .optional()
    .describe("Optional directory to save per-step screenshots from the workflow"),
});

export function registerAiOrchestratorTool(
  server: McpServer,
  sessionManager: SessionManager,
): void {
  const ollamaClient = new OllamaClient();

  server.registerTool(
    "ai_orchestrate_workflow",
    {
      title: "AI Orchestrate Workflow",
      description:
        "Use Ollama AI to intelligently orchestrate a multi-step browser automation workflow. The AI decides what actions to take next based on the goal and current page state.",
      inputSchema: orchestrateInputSchema,
    },
    async (args) => {
      const { goal, context, maxSteps, model } = args as {
        goal: string;
        context?: string;
        maxSteps?: number;
        model?: string;
        screenshotDir?: string;
      };

      try {
        // Check if ollama is available
        const isAvailable = await ollamaClient.isAvailable();
        if (!isAvailable) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "❌ Ollama is not available. Make sure ollama is running locally (default: http://localhost:11434). Run: `ollama serve` in another terminal.",
              },
            ],
          };
        }

        const orchestrator = new WorkflowOrchestrator(
          sessionManager,
          ollamaClient,
        );
        const state = await orchestrator.executeWorkflow({
          goal,
          context,
          maxSteps,
          model,
          screenshotDir: args.screenshotDir,
        });

        const result = {
          success: state.isComplete,
          steps_executed: state.currentStep,
          result: state.result,
          history: state.history.map((h) => ({
            type: h.type,
            params: h.params,
            result: h.result,
          })),
          error: state.lastError,
        };

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Workflow execution failed: ${message}`,
            },
          ],
        };
      }
    },
  );
}
