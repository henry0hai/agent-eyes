import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SessionManager } from "../browser/session-manager.js";

const searchInputSchema = z.object({
  query: z.string().trim().min(1).max(500),
  maxResults: z.number().int().min(1).max(10).optional().default(5),
  searchEngine: z.enum(["duckduckgo", "google", "bing"]).optional().default("google"),
  searchUrlTemplate: z.string().trim().min(1).optional(),
  timeoutMs: z.number().int().positive().max(120000).optional().default(30000),
});

function getSearchUrl(engine: "duckduckgo" | "google" | "bing", query: string): string {
  const encoded = encodeURIComponent(query);

  switch (engine) {
    case "google":
      return `https://www.google.com/search?q=${encoded}`;
    case "bing":
      return `https://www.bing.com/search?q=${encoded}`;
    case "duckduckgo":
    default:
      return `https://duckduckgo.com/?q=${encoded}`;
  }
}

export function registerBrowserSearchTool(server: McpServer, sessionManager: SessionManager) {
  server.registerTool(
    "browser_search",
    {
      title: "Search Web",
      description: "Run a web search and return top result links.",
      inputSchema: searchInputSchema,
    },
    async (args) => {
      try {
        const searchUrl = args.searchUrlTemplate
          ? args.searchUrlTemplate.replace("{query}", encodeURIComponent(args.query))
          : getSearchUrl(args.searchEngine, args.query);
        await sessionManager.navigate({
          url: searchUrl,
          timeoutMs: args.timeoutMs,
          waitFor: "networkidle",
        });

        const page = sessionManager.getActivePage();

        const links = await page.evaluate(
          ({ maxResults, engine }) => {
            // Engine-specific selectors to filter out utility navigation links
            let selector = "a";
            if (engine === "google") {
              selector = "div.g a[data-ved], a[data-ved] h3, div.g a";
            } else if (engine === "duckduckgo") {
              selector = "a[data-testid='result-title-a']";
            } else if (engine === "bing") {
              selector = "li.b_algo h2 a";
            }

            let anchors = Array.from(document.querySelectorAll(selector));

            // Fallback to all anchors if engine-specific query yielded nothing
            if (anchors.length === 0 && selector !== "a") {
              anchors = Array.from(document.querySelectorAll("a"));
            }

            const seen = new Set<string>();
            const output: Array<{ title: string; url: string }> = [];

            for (const anchor of anchors) {
              const href = anchor.getAttribute("href") ?? "";
              const title = (anchor.textContent ?? "").trim().replace(/\s+/g, " ");
              if (!href || !title) {
                continue;
              }

              const absolute = (() => {
                try {
                  return new URL(href, window.location.href).toString();
                } catch {
                  return "";
                }
              })();

              if (!absolute || !absolute.startsWith("http")) {
                continue;
              }

              if (
                absolute.includes("/settings") ||
                absolute.includes("/preferences") ||
                absolute.includes("javascript:")
              ) {
                continue;
              }

              if (seen.has(absolute)) {
                continue;
              }

              seen.add(absolute);
              output.push({ title, url: absolute });
              if (output.length >= maxResults) {
                break;
              }
            }

            return output;
          },
          { maxResults: args.maxResults, engine: args.searchEngine }
        );

        const payload = {
          query: args.query,
          searchEngine: args.searchEngine,
          resultCount: links.length,
          results: links,
          pageUrl: page.url(),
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
              text: `browser_search failed: ${message}`,
            },
          ],
        };
      }
    },
  );
}
