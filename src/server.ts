import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SessionManager } from "./browser/session-manager.js";
import { registerAiOrchestratorTool } from "./tools/ai-orchestrator.js";
import { registerAiPlanGoalTool } from "./tools/ai-plan-goal.js";
import { registerBrowserAnalyzePageTool } from "./tools/browser-analyze-page.js";
import { registerBrowserEvaluateJsTool } from "./tools/browser-evaluate-js.js";
import { registerBrowserExtractSectionTool } from "./tools/browser-extract-section.js";
import { registerBrowserExtractStructuredTool } from "./tools/browser-extract-structured.js";
import { registerBrowserGetContentTool } from "./tools/browser-get-content.js";
import { registerBrowserGetNetworkLogsTool } from "./tools/browser-get-network-logs.js";
import { registerBrowserInteractTool } from "./tools/browser-interact.js";
import { registerBrowserNavigateTool } from "./tools/browser-navigate.js";
import { registerBrowserOcrChunkTool } from "./tools/browser-ocr-chunk.js";
import { registerBrowserScreenshotTool } from "./tools/browser-screenshot.js";
import { registerBrowserSearchTool } from "./tools/browser-search.js";

export function createServer(sessionManager: SessionManager): McpServer {
  const server = new McpServer({
    name: "agent-eye",
    version: "0.1.0",
  });

  registerBrowserNavigateTool(server, sessionManager);
  registerBrowserGetContentTool(server, sessionManager);
  registerBrowserSearchTool(server, sessionManager);
  registerBrowserInteractTool(server, sessionManager);
  registerBrowserScreenshotTool(server, sessionManager);
  registerBrowserEvaluateJsTool(server, sessionManager);
  registerAiOrchestratorTool(server, sessionManager);
  registerAiPlanGoalTool(server, sessionManager);
  registerBrowserAnalyzePageTool(server, sessionManager);
  registerBrowserExtractSectionTool(server, sessionManager);
  registerBrowserOcrChunkTool(server, sessionManager);
  registerBrowserGetNetworkLogsTool(server, sessionManager);
  registerBrowserExtractStructuredTool(server, sessionManager);

  return server;
}

