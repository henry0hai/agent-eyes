import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SessionManager } from "../browser/session-manager.js";

const interactInputSchema = z
  .object({
    action: z.enum(["click", "type", "select", "press"]),
    target: z.string().trim().min(1),
    value: z.string().optional(),
    key: z.string().optional(),
    timeoutMs: z.number().int().positive().max(120000).optional().default(30000),
  })
  .superRefine((value, ctx) => {
    if ((value.action === "type" || value.action === "select") && !value.value) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "value is required for type/select actions",
        path: ["value"],
      });
    }

    if (value.action === "press" && !value.key) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "key is required for press action",
        path: ["key"],
      });
    }
  });

function resolveSelector(target: string): string {
  const numeric = Number(target);
  if (!Number.isNaN(numeric) && Number.isFinite(numeric)) {
    return `[data-agent-id='${numeric}']`;
  }

  return target;
}

export function registerBrowserInteractTool(server: McpServer, sessionManager: SessionManager) {
  server.registerTool(
    "browser_interact",
    {
      title: "Interact With Page",
      description:
        "Perform interaction actions (click/type/select/press) using CSS selectors or numeric agent IDs.",
      inputSchema: interactInputSchema,
    },
    async (args) => {
      try {
        const page = sessionManager.getActivePage();
        const selector = resolveSelector(args.target);

        switch (args.action) {
          case "click":
            await page.click(selector, { timeout: args.timeoutMs });
            break;
          case "type":
            await page.fill(selector, args.value ?? "", { timeout: args.timeoutMs });
            break;
          case "select":
            await page.selectOption(selector, args.value ?? "", { timeout: args.timeoutMs });
            break;
          case "press":
            await page.press(selector, args.key ?? "Enter", { timeout: args.timeoutMs });
            break;
          default:
            throw new Error(`Unsupported action: ${args.action}`);
        }

        const payload = {
          action: args.action,
          target: args.target,
          resolvedSelector: selector,
          currentUrl: page.url(),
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
              text: `browser_interact failed: ${message}`,
            },
          ],
        };
      }
    },
  );
}
