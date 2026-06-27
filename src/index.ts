import "dotenv/config";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SessionManager } from "./browser/session-manager.js";
import { createServer } from "./server.js";

async function main() {
  const sessionManager = new SessionManager();
  const server = createServer(sessionManager);
  const transport = new StdioServerTransport();

  const shutdown = async () => {
    await server.close();
    await sessionManager.close();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown();
  });

  process.on("SIGTERM", () => {
    void shutdown();
  });

  await server.connect(transport);
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error(`Failed to start agent-eye MCP server: ${message}`);
  process.exit(1);
});
