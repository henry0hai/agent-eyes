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

        const searchData = await page.evaluate(
          ({ maxResults, engine }) => {
            // 1. Extract AI Overview or Featured Snippet if present
            let aiOverview = "";
            let featuredSnippet = "";

            // Heuristic for AI Overview (find container with "AI Overview" label, which may have a star icon)
            const elements = Array.from(document.querySelectorAll("*"));
            const aiLabels = elements.filter(el => {
              const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").toLowerCase();
              return text.includes("ai overview") && 
                     !Array.from(el.children).some(child => (child.textContent ?? "").trim().replace(/\s+/g, " ").toLowerCase().includes("ai overview"));
            });

            const aiOverviewContainers: any[] = [];
            for (const el of aiLabels) {
              // Walk up parents to find the actual content container
              let current = el.parentElement as HTMLElement | null;
              let depth = 0;
              let foundContainer = null;
              const labelLength = ((el as HTMLElement).innerText || "").trim().length;
              
              while (current && depth < 6) {
                const currentLength = (current.innerText || "").trim().length;
                if (currentLength > labelLength + 40) {
                  foundContainer = current;
                  break;
                }
                current = current.parentElement as HTMLElement | null;
                depth++;
              }
              
              const container = foundContainer || el.closest("div.w7Z57c, div.P7xzyf, div.M84ruz, div.g") || el.parentElement;
              if (container) {
                aiOverviewContainers.push(container);
              }
            }

            for (const container of aiOverviewContainers) {
              const text = (container as HTMLElement).innerText || "";
              if (
                !text.includes("not available") && 
                !text.includes("Can't generate") && 
                !text.includes("Try again later")
              ) {
                aiOverview = text
                  .replace(/^(✦\s*)?AI Overview/i, "")
                  .trim()
                  .replace(/\s+/g, " ");
                break;
              }
            }

            // Featured Snippet
            const fsEl = document.querySelector("div.L55CZd, div.yfND5c, [data-attrid='wa-organic-search']") as HTMLElement;
            if (fsEl) {
              featuredSnippet = (fsEl.innerText ?? "").trim().replace(/\s+/g, " ");
            }

            // 2. Extract standard search results and their snippets
            let selector = "a";
            if (engine === "google") {
              selector = "div.g a, div.yuRUbf a, div.N54PNb a, div.kb0PBd a, a h3";
            } else if (engine === "duckduckgo") {
              selector = "a[data-testid='result-title-a']";
            } else if (engine === "bing") {
              selector = "li.b_algo h2 a";
            }

            let anchors = Array.from(document.querySelectorAll(selector));

            if (anchors.length === 0 && selector !== "a") {
              anchors = Array.from(document.querySelectorAll("a"));
            }

            const seen = new Set<string>();
            const results: Array<{ title: string; url: string; snippet: string }> = [];

            for (const anchor of anchors as HTMLElement[]) {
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

              // Extract snippet by finding the result container
              const container = anchor.closest("div.g, div.N54PNb, div.kb0PBd, li.b_algo, article[data-testid='result'], div.nr_w") as HTMLElement;
              let snippet = "";
              if (container) {
                const snippetEl = container.querySelector(
                  "div.VwiC3b, span.aCOpbc, div.kb0B2d, div.Og3r5, span.Z237dB, div.b_caption, p"
                ) as HTMLElement;
                if (snippetEl) {
                  snippet = (snippetEl.innerText ?? "").trim().replace(/\s+/g, " ");
                } else {
                  const containerText = (container.innerText ?? "").trim().replace(/\s+/g, " ");
                  snippet = containerText.replace(title, "").trim();
                }
              }

              results.push({ title, url: absolute, snippet: snippet.slice(0, 300) });
              if (results.length >= maxResults) {
                break;
              }
            }

            return {
              aiOverview,
              featuredSnippet,
              results,
            };
          },
          { maxResults: args.maxResults, engine: args.searchEngine }
        );

        const payload = {
          query: args.query,
          searchEngine: args.searchEngine,
          aiOverview: searchData.aiOverview,
          featuredSnippet: searchData.featuredSnippet,
          resultCount: searchData.results.length,
          results: searchData.results,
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
