import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SessionManager } from "./browser/session-manager.js";
import { registerBrowserNavigateTool } from "./tools/browser-navigate.js";
import { registerBrowserGetContentTool } from "./tools/browser-get-content.js";
import { registerBrowserSearchTool } from "./tools/browser-search.js";
import { registerBrowserInteractTool } from "./tools/browser-interact.js";
import { registerBrowserScreenshotTool } from "./tools/browser-screenshot.js";
import { registerBrowserEvaluateJsTool } from "./tools/browser-evaluate-js.js";
import { registerAiOrchestratorTool } from "./tools/ai-orchestrator.js";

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

  return server;
}
