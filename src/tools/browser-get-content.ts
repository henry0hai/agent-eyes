import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SessionManager } from "../browser/session-manager.js";
import { config } from "../config.js";
import { optimizeDom } from "../dom/optimize-dom.js";
import { getModelProfile, estimateTokens } from "../utils/tokenizer.js";
import { waitForPageReady, makeUrlsAbsolute } from "../utils/browser-helpers.js";

const getContentInputSchema = z.object({
  format: z.enum(["simplified-html", "markdown"]).optional().default(config.content.defaultFormat),
  includeInteractiveMap: z.boolean().optional().default(true),
  maxChars: z.number().int().positive().max(250000).optional(),
  model: z.enum(["deep-seek", "llama2", "default"]).optional(),
});

export function registerBrowserGetContentTool(server: McpServer, sessionManager: SessionManager) {
  server.registerTool(
    "browser_get_content",
    {
      title: "Get Optimized Content",
      description: "Return minified page content optimized for local LLM context windows.",
      inputSchema: getContentInputSchema,
    },
    async (args) => {
      try {
        const page = sessionManager.getActivePage();
        
        // Wait for dynamic page content loading (SPA hydration)
        await waitForPageReady(page, page.url());

        // Inject data-agent-id attributes in the live page DOM
        await page.evaluate(() => {
          const interactiveSelector = [
            "a[href]",
            "button",
            "input:not([type='hidden'])",
            "select",
            "textarea",
            "[role='button']",
            "[onclick]",
            "[tabindex]",
          ].join(",");

          const elements = document.querySelectorAll(interactiveSelector);
          let nextId = 1;
          for (const el of Array.from(elements)) {
            if (!el.hasAttribute("data-agent-id")) {
              el.setAttribute("data-agent-id", String(nextId));
              nextId++;
            } else {
              const existingId = Number(el.getAttribute("data-agent-id"));
              if (!Number.isNaN(existingId) && existingId >= nextId) {
                nextId = existingId + 1;
              }
            }
          }
        });

        const rawHtml = await page.content();
        const html = makeUrlsAbsolute(rawHtml, page.url());

        const modelProfile = getModelProfile(args.model);
        const effectiveMaxChars = args.maxChars ?? modelProfile.recommendedMaxContent * 4;

        const optimized = optimizeDom({
          html,
          format: args.format,
          maxChars: effectiveMaxChars,
        });

        const payload = {
          format: optimized.format,
          model: args.model ?? "default",
          modelContextLimit: modelProfile.contextLimit,
          modelRecommendedMax: modelProfile.recommendedMaxContent,
          wasTruncated: optimized.wasTruncated,
          truncatedToChars: optimized.truncatedToChars,
          approximateTokens: optimized.approximateTokens,
          withinBudget: optimized.approximateTokens <= modelProfile.recommendedMaxContent,
          content: optimized.content,
          interactiveMap: args.includeInteractiveMap ? optimized.interactiveMap : undefined,
          activeUrl: page.url(),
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
              text: `browser_get_content failed: ${message}`,
            },
          ],
        };
      }
    },
  );
}
