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

        const result = await page.evaluate(
          ({ script, restricted }) => {
            if (!restricted) {
              const fn = new Function(script);
              return fn();
            }

            // Secure dynamic proxy sandbox when running in restricted mode
            const safeSandbox = {
              document: new Proxy(document, {
                get(target, prop) {
                  if (prop === "cookie") {
                    throw new Error("Access to 'document.cookie' is blocked in restricted mode.");
                  }
                  const value = Reflect.get(target, prop);
                  return typeof value === "function" ? value.bind(target) : value;
                },
              }),
              window: new Proxy(window, {
                get(target, prop) {
                  const blockedApis = [
                    "fetch",
                    "XMLHttpRequest",
                    "WebSocket",
                    "EventSource",
                    "localStorage",
                    "sessionStorage",
                  ];
                  if (typeof prop === "string" && blockedApis.includes(prop)) {
                    throw new Error(`Access to 'window.${prop}' is blocked in restricted mode.`);
                  }
                  const value = Reflect.get(target, prop);
                  return typeof value === "function" ? value.bind(target) : value;
                },
              }),
            };

            const wrappedFunction = new Function(
              "sandbox",
              `with (sandbox) {
                const execute = () => {
                  ${script}
                };
                return execute();
              }`
            );
            return wrappedFunction(safeSandbox);
          },
          { script: args.script, restricted: args.restricted }
        );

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
