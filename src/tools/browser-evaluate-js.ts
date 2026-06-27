import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SessionManager } from "../browser/session-manager.js";
import { isRestrictedScript, getRestrictedScriptWarnings } from "../utils/script-security.js";

const evaluateInputSchema = z
  .object({
    script: z.string().trim().min(1).max(50000),
    restricted: z.boolean().optional().default(true),
    unsafe: z.boolean().optional().default(false),
  })
  .superRefine((value, ctx) => {
    if (!value.restricted && !value.unsafe) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "unsafe=true required when restricted=false",
        path: ["unsafe"],
      });
    }
  });

export function registerBrowserEvaluateJsTool(server: McpServer, sessionManager: SessionManager) {
  server.registerTool(
    "browser_evaluate_js",
    {
      title: "Evaluate JavaScript",
      description: "Execute JavaScript in page context and return a JSON-serializable result.",
      inputSchema: evaluateInputSchema,
    },
    async (args) => {
      try {
        if (args.restricted) {
          const warnings = getRestrictedScriptWarnings(args.script);
          if (warnings.length > 0) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `browser_evaluate_js blocked restricted API calls: ${warnings.join(", ")}`,
                },
              ],
            };
          }
        }

        const page = sessionManager.getActivePage();

        const result = await page.evaluate((script) => {
          const fn = new Function(script);
          return fn();
        }, args.script);

        const payload = {
          url: page.url(),
          result,
          restricted: args.restricted,
          unsafe: !args.restricted,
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
              text: `browser_evaluate_js failed: ${message}`,
            },
          ],
        };
      }
    },
  );
}
