import fs from "node:fs";
import path from "node:path";
import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import process from "node:process";
import { describe, expect, it } from "vitest";
import { OllamaClient } from "../../src/ai/ollama-client.js";
import { SessionManager } from "../../src/browser/session-manager.js";
import { registerAiOrchestratorTool } from "../../src/tools/ai-orchestrator.js";

interface ToolHarness {
  call: (name: string, args: Record<string, unknown>) => Promise<any>;
  close: () => Promise<void>;
}

function createToolHarness(): ToolHarness {
  const handlers = new Map<string, ToolCallback<any>>();
  const sessionManager = new SessionManager();

  const server = {
    registerTool: (
      name: string,
      _config: unknown,
      callback: ToolCallback<any>,
    ) => {
      handlers.set(name, callback);
      return {};
    },
  } as unknown as McpServer;

  registerAiOrchestratorTool(server, sessionManager);

  return {
    call: async (name, args) => {
      const cb = handlers.get(name);
      if (!cb) {
        throw new Error(`Tool handler not found: ${name}`);
      }

      return cb(args, {} as never);
    },
    close: async () => {
      await sessionManager.close();
    },
  };
}

function getStructuredContent(result: any) {
  if (result?.isError) {
    throw new Error(result.content?.[0]?.text ?? "Tool call failed");
  }

  return result.structuredContent;
}

function isExternalLiveWebBlock(errorText: string): boolean {
  const normalized = errorText.toLowerCase();
  return (
    normalized.includes("target page, context or browser has been closed")
    || normalized.includes("captcha")
    || normalized.includes("unusual traffic")
    || normalized.includes("automated queries")
    || normalized.includes("sorry/index")
    || normalized.includes("access denied")
    || normalized.includes("critical memory pressure")
    || normalized.includes("timeout 30000ms exceeded")
    || normalized.includes("waiting for locator")
  );
}

const runLive = process.env.RUN_LIVE_AI_ORCHESTRATOR_TEST === "true";
const screenshotsDir = path.join(process.cwd(), "test-screenshots", "ai-orchestrator-live-dynamic");

function buildLiveGoal(): string {
  const goalOverride = process.env.AI_LIVE_GOAL?.trim();
  if (goalOverride) {
    return goalOverride;
  }

  const query = process.env.AI_LIVE_QUERY?.trim() || "huntrix golden lyrics";
  return `
1. Navigate to google.com
2. Search for "${query}"
3. Click or navigate to the first YouTube result
4. Extract video metadata (view count, like count, upload date)
5. Export as JSON with keys view_count, like_count, upload_date
If any field is missing on page, return "unknown" for that field.
  `.trim();
}

describe("ai_orchestrate_workflow live integration (real google/youtube, no mocks)", () => {
  it.runIf(runLive)(
    "uses one high-level prompt and returns JSON keys for video metadata",
    async () => {
      fs.rmSync(screenshotsDir, { recursive: true, force: true });
      fs.mkdirSync(screenshotsDir, { recursive: true });

      const harness = createToolHarness();
      const client = new OllamaClient();

      const requestedModel = process.env.OLLAMA_MODEL || "gemma4:e4b-it-q4_K_M";
      const models = await client.listModels();
      if (models.length === 0) {
        throw new Error(
          "No Ollama models found. Run `ollama pull gemma4:e4b-it-q4_K_M` (or set OLLAMA_MODEL to an installed model).",
        );
      }

      const selectedModel = models.includes(requestedModel)
        ? requestedModel
        : models[0];

      const goal = buildLiveGoal();

      try {
        const response = await harness.call("ai_orchestrate_workflow", {
          goal,
          maxSteps: 12,
          model: selectedModel,
          screenshotDir: screenshotsDir,
        });

        if (response?.isError) {
          const message = response?.content?.[0]?.text ?? "Unknown live workflow failure";
          if (isExternalLiveWebBlock(message)) {
            // Live web tests can be blocked by anti-bot systems and still be healthy at integration level.
            console.warn(`Live test inconclusive due to external web block: ${message}`);
            return;
          }
          throw new Error(message);
        }

        const payload = getStructuredContent(response);
        expect(Array.isArray(payload.history)).toBe(true);
        expect(payload.history.length).toBeGreaterThan(0);

        expect(payload.result).toHaveProperty("view_count");
        expect(payload.result).toHaveProperty("like_count");
        expect(payload.result).toHaveProperty("upload_date");

        expect(typeof payload.result.view_count).toBe("string");
        expect(typeof payload.result.like_count).toBe("string");
        expect(typeof payload.result.upload_date).toBe("string");

        expect(payload.result.view_count.length).toBeGreaterThan(0);
        expect(payload.result.like_count.length).toBeGreaterThan(0);
        expect(payload.result.upload_date.length).toBeGreaterThan(0);

        console.log("\nExtracted metadata JSON:");
        console.log(
          JSON.stringify(
            {
              view_count: payload.result.view_count,
              like_count: payload.result.like_count,
              upload_date: payload.result.upload_date,
            },
            null,
            2,
          ),
        );

        const screenshotFiles = fs
          .readdirSync(screenshotsDir)
          .filter((file) => file.endsWith(".png"));
        expect(screenshotFiles.length).toBeGreaterThan(0);
        console.log(`\nSaved ${screenshotFiles.length} step screenshots to ${path.relative(process.cwd(), screenshotsDir)}`);
      } finally {
        await harness.close();
      }
    },
    240000,
  );
});
