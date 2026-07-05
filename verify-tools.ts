#!/usr/bin/env ts-node
/**
 * Quick verification that browser_extract_structured tool is registered in MCP server
 */

import { SessionManager } from "./src/browser/session-manager.js";
import { createServer } from "./src/server.js";

const sessionManager = new SessionManager();
const server = createServer(sessionManager);

// The tools are registered via server.registerTool() calls
// McpServer maintains an internal registry that we can inspect
console.log("🔍 Verifying MCP Tool Registration...\n");

// Get registered tools - McpServer stores them internally
// We need to check if the tools are in the server's registry
const toolRegistry = (server as any).tools;
if (toolRegistry) {
  console.log("📋 Registered tools:");
  for (const [name, tool] of Object.entries(toolRegistry)) {
    console.log(`  ✓ ${name}`);
  }

  if (toolRegistry["browser_extract_structured"]) {
    console.log("\n✅ browser_extract_structured is REGISTERED");
  } else {
    console.log("\n❌ browser_extract_structured is NOT registered");
    console.log("Available tools:", Object.keys(toolRegistry));
  }
} else {
  console.log("⚠️ Cannot inspect tool registry directly.");
  console.log("McpServer internal structure may differ.");
  console.log("\nTo verify, check server.ts registerBrowserExtractStructuredTool() is called.");
}
