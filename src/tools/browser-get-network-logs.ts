import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SessionManager } from "../browser/session-manager.js";

const getNetworkLogsInputSchema = z.object({
  filterType: z.enum(["all", "api"]).optional().default("api"),
  limit: z.number().int().positive().max(100).optional().default(50),
});

export function registerBrowserGetNetworkLogsTool(server: McpServer, sessionManager: SessionManager) {
  server.registerTool(
    "browser_get_network_logs",
    {
      title: "Get Browser Network Logs",
      description: "Retrieve captured network logs (like XHR and fetch API requests) on the current page to discover backend API endpoints.",
      inputSchema: getNetworkLogsInputSchema,
    },
    async (args) => {
      try {
        const logs = sessionManager.getNetworkLogs();
        const limit = args.limit ?? 50;

        let filteredLogs = logs;
        if (args.filterType === "api") {
          filteredLogs = logs.filter(
            (log) => log.resourceType === "xhr" || log.resourceType === "fetch"
          );
        }

        const slicedLogs = filteredLogs.slice(-limit);

        const payload = {
          logs: slicedLogs,
          success: true,
        };

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(payload, null, 2),
            },
          ],
          structuredContent: payload,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `browser_get_network_logs failed: ${message}`,
            },
          ],
        };
      }
    },
  );
}
