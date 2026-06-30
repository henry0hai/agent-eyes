import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SessionManager } from "../browser/session-manager.js";

const navigateInputSchema = z.object({
  url: z.url(),
  mode: z.enum(["persistent", "incognito"]).optional().default("persistent"),
  profile: z.string().optional(),
  waitFor: z
    .enum(["networkidle", "load", "domcontentloaded"])
    .optional()
    .default("domcontentloaded"),
  timeoutMs: z.number().int().positive().max(120000).optional(),
  domainSecurityMode: z.enum(["allowlist", "denylist", "off"]).optional(),
  domainAllowlist: z.array(z.string()).optional(),
});

export function registerBrowserNavigateTool(server: McpServer, sessionManager: SessionManager) {
  server.registerTool(
    "browser_navigate",
    {
      title: "Navigate Browser",
      description: "Navigate browser to URL with SPA-friendly wait conditions.",
      inputSchema: navigateInputSchema,
    },
    async (args) => {
      try {
        if (args.domainSecurityMode) {
          sessionManager.setDomainSecurityPolicy(args.domainSecurityMode, args.domainAllowlist ?? []);
        }

        const result = await sessionManager.navigate(args);
        const structuredContent = { ...result };
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
          structuredContent,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `browser_navigate failed: ${message}`,
            },
          ],
        };
      }
    },
  );
}
