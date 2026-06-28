/**
 * browser_extract_section MCP tool
 *
 * Surgical content extraction using CSS selectors.
 * Instead of returning the entire page, this tool returns only the sections
 * matching the given selectors, heavily reducing token usage.
 *
 * Use selectors from browser_analyze_page results or skill cache.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SessionManager } from "../browser/session-manager.js";
import { optimizeDom } from "../dom/optimize-dom.js";
import { load } from "cheerio";
import TurndownService from "turndown";
import { ANALYSIS_CHUNK_CHARS } from "../utils/tokenizer.js";
import { extractStructuredItems, type StructuredItem } from "../ai/page-analyzer.js";
import { makeUrlsAbsolute } from "../utils/browser-helpers.js";

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });

const extractSectionInputSchema = z.object({
  /** CSS selectors to extract. Each selector returns a separate section. */
  selectors: z.array(z.string()).min(1).max(10),
  /** Output format */
  format: z.enum(["markdown", "simplified-html"]).optional().default("markdown"),
  /** Max items to return per selector (useful for lists of articles) */
  maxItemsPerSelector: z.number().int().positive().max(100).optional(),
  /** Max total chars for the combined output */
  maxChars: z.number().int().positive().max(200000).optional().default(ANALYSIS_CHUNK_CHARS * 2),
});

export function registerBrowserExtractSectionTool(server: McpServer, sessionManager: SessionManager) {
  server.registerTool(
    "browser_extract_section",
    {
      title: "Extract Page Section",
      description:
        "Extract only specific sections of the current page using CSS selectors. " +
        "Much more token-efficient than browser_get_content for large pages. " +
        "Use selectors identified by browser_analyze_page or from your skill cache. " +
        "Example: selectors=['.list-news-subfolder'] extracts just the article list.",
      inputSchema: extractSectionInputSchema,
    },
    async (args) => {
      try {
        const page = sessionManager.getActivePage();
        const html = await page.content();
        const url = page.url();
        const $ = load(html);

        // Inject agent IDs first (same as browser_get_content)
        await page.evaluate(() => {
          const interactiveSelector = [
            "a[href]", "button", "input:not([type='hidden'])",
            "select", "textarea", "[role='button']", "[onclick]", "[tabindex]",
          ].join(",");
          let nextId = 1;
          for (const el of Array.from(document.querySelectorAll(interactiveSelector))) {
            if (!el.hasAttribute("data-agent-id")) {
              el.setAttribute("data-agent-id", String(nextId++));
            }
          }
        });

        const rawFreshHtml = await page.content();
        const freshHtml = makeUrlsAbsolute(rawFreshHtml, url);
        const $fresh = load(freshHtml);

        const sections: Array<{
          selector: string;
          content: string;
          itemCount: number;
          approximateTokens: number;
          matchedElements: number;
          items: StructuredItem[];
        }> = [];

        let totalChars = 0;

        for (const selector of args.selectors) {
          if (totalChars >= args.maxChars) break;

          try {
            const matched = $fresh(selector);
            if (matched.length === 0) {
              sections.push({ selector, content: "(no elements matched)", itemCount: 0, approximateTokens: 0, matchedElements: 0, items: [] });
              continue;
            }

            const items: string[] = [];
            let count = 0;
            const limit = args.maxItemsPerSelector ?? matched.length;

            matched.slice(0, limit).each((_, el) => {
              const elHtml = $fresh.html(el) ?? "";
              const available = args.maxChars - totalChars - items.join("").length;
              if (available <= 0) return false; // cheerio uses false to stop

              if (args.format === "markdown") {
                const md = turndown.turndown(elHtml);
                items.push(md);
              } else {
                // simplified-html: run through optimizeDom for attribute stripping
                const optimized = optimizeDom({
                  html: `<body>${elHtml}</body>`,
                  format: "simplified-html",
                  maxChars: Math.min(available, 50000),
                });
                items.push(optimized.content);
              }
              count++;
            });

            const content = items.join("\n\n---\n\n");
            totalChars += content.length;

            const structuredItems = extractStructuredItems(freshHtml, url, [selector], {
              maxItemsPerSelector: args.maxItemsPerSelector ?? 30,
            });

            sections.push({
              selector,
              content,
              itemCount: count,
              approximateTokens: Math.ceil(content.length / 4),
              matchedElements: matched.length,
              items: structuredItems,
            });
          } catch (err) {
            sections.push({
              selector,
              content: `Error: ${err instanceof Error ? err.message : String(err)}`,
              itemCount: 0,
              approximateTokens: 0,
              matchedElements: 0,
              items: [],
            });
          }
        }

        const failedSelectors = sections.filter((s) => s.matchedElements === 0).map((s) => s.selector);
        const successfulSelectors = sections.filter((s) => s.matchedElements > 0).map((s) => s.selector);
        const totalMatchedElements = sections.reduce((sum, s) => sum + s.matchedElements, 0);
        const totalItems = sections.reduce((sum, s) => sum + s.items.length, 0);

        const payload = {
          url,
          format: args.format,
          sections,
          totalChars,
          approximateTokens: Math.ceil(totalChars / 4),
          failedSelectors,
          successfulSelectors,
          totalMatchedElements,
          totalItems,
          likelyStaleSelectors: successfulSelectors.length === 0 && args.selectors.length > 0,
        };

        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          content: [{ type: "text", text: `browser_extract_section failed: ${message}` }],
        };
      }
    },
  );
}
