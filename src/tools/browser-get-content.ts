import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SessionManager } from "../browser/session-manager.js";
import { config } from "../config.js";
import { optimizeDom } from "../dom/optimize-dom.js";
import { getModelProfile, estimateTokens } from "../utils/tokenizer.js";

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
        const html = await page.content();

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
