/**
 * MCP Tool: ai_plan_goal
 * Runs the GoalPlanner preamble and returns a structured GoalPlan.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { OllamaClient } from "../ai/ollama-client.js";
import { planGoal } from "../ai/goal-planner.js";
import type { SessionManager } from "../browser/session-manager.js";

const planGoalInputSchema = z.object({
  goal: z.string().min(1).describe("The raw user goal, may contain spelling/grammar errors"),
  model: z.string().optional().describe("Ollama model to use (default: gemma4:e4b-it-q4_K_M)"),
  allowPreflightSearch: z
    .boolean()
    .optional()
    .default(false)
    .describe("Allow a single pre-flight browser_search to resolve ambiguous entities"),
  maxSubTasks: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Soft cap on the number of sub-tasks produced (planner may exceed by 1)"),
  replanCount: z
    .number()
    .int()
    .min(0)
    .optional()
    .default(0)
    .describe("Current re-plan iteration (0 = first plan)"),
  completedSubTaskIds: z
    .array(z.string())
    .optional()
    .default([])
    .describe("IDs of sub-tasks already completed (used during re-planning)"),
});

export function registerAiPlanGoalTool(
  server: McpServer,
  sessionManager: SessionManager,
): void {
  const ollama = new OllamaClient();

  server.registerTool(
    "ai_plan_goal",
    {
      title: "AI Plan Goal",
      description:
        "Sanitize a user goal, extract entities, select a browsing strategy, and decompose into atomic sub-tasks. " +
        "Run this ONCE before the main browser step-loop to reduce per-step LLM pressure on local models.",
      inputSchema: planGoalInputSchema,
    },
    async (args) => {
      const { goal, model, allowPreflightSearch, replanCount, completedSubTaskIds } = args as {
        goal: string;
        model?: string;
        allowPreflightSearch?: boolean;
        maxSubTasks?: number;
        replanCount?: number;
        completedSubTaskIds?: string[];
      };

      const isAvailable = await ollama.isAvailable();
      if (!isAvailable) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "❌ Ollama is not available. Make sure ollama is running locally (http://localhost:11434).",
            },
          ],
        };
      }

      try {
        // Build a search function if preflight is allowed
        let searchFn: ((query: string) => Promise<string>) | undefined;
        if (allowPreflightSearch) {
          searchFn = async (query: string) => {
            const page = sessionManager.getActivePage();
            const encoded = encodeURIComponent(query);
            await page.goto(`https://duckduckgo.com/?q=${encoded}`, { waitUntil: "domcontentloaded", timeout: 15000 });
            // Return just the visible text of the first few results
            const text = await page.evaluate(() => {
              const items = Array.from(document.querySelectorAll("[data-result],.result__snippet")).slice(0, 5);
              return items.map((el) => (el as HTMLElement).innerText.trim()).join(" | ");
            });
            return text;
          };
        }

        const plan = await planGoal({
          goal,
          model: model ?? process.env.OLLAMA_MODEL ?? "gemma4:e4b-it-q4_K_M",
          ollama,
          searchFn,
          replanCount: replanCount ?? 0,
          completedSubTaskIds: completedSubTaskIds ?? [],
        });

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(plan, null, 2),
            },
          ],
          structuredContent: plan as unknown as Record<string, unknown>,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `Goal planning failed: ${message}`,
            },
          ],
        };
      }
    },
  );
}
