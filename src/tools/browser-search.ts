import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SessionManager } from "../browser/session-manager.js";
import { waitForPageReady } from "../utils/browser-helpers.js";

const searchInputSchema = z.object({
  query: z.string().trim().min(1).max(500),
  maxResults: z.number().int().min(1).max(10).optional().default(5),
  searchEngine: z.enum(["duckduckgo", "google", "bing"]).optional().default("google"),
  searchUrlTemplate: z.string().trim().min(1).optional(),
  timeoutMs: z.number().int().positive().max(120000).optional().default(30000),
  site: z.enum(["youtube", "current"]).optional()
    .describe("Search within a specific site: 'youtube' for YouTube in-site search, 'current' to auto-detect"),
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

// ---------------------------------------------------------------------------
// YouTube in-site search results parser
// ---------------------------------------------------------------------------

async function parseYouTubeSearchResults(
  sessionManager: SessionManager,
  query: string,
  maxResults: number,
  timeoutMs: number,
): Promise<{
  results: Array<{ title: string; url: string; channel: string; views: string; duration: string; snippet: string }>;
  pageUrl: string;
}> {
  const encoded = encodeURIComponent(query);
  const searchUrl = `https://www.youtube.com/results?search_query=${encoded}`;

  await sessionManager.navigate({
    url: searchUrl,
    timeoutMs,
    waitFor: "networkidle",
  });

  const page = sessionManager.getActivePage();

  // Wait for YouTube search results to render
  await waitForPageReady(page, searchUrl);
  try {
    await page.waitForSelector("ytd-video-renderer, ytd-playlist-renderer", { timeout: 8000 });
  } catch {
    // Results may already be loaded or different layout
  }

  const results = await page.evaluate((opts) => {
    const items: Array<{
      title: string;
      url: string;
      channel: string;
      views: string;
      duration: string;
      snippet: string;
    }> = [];

    // Try standard video renderers
    const renderers = document.querySelectorAll("ytd-video-renderer");
    for (const renderer of Array.from(renderers)) {
      if (items.length >= opts.maxResults) break;

      const titleEl = renderer.querySelector("#video-title") as HTMLElement;
      const title = (titleEl?.textContent || "").trim();
      const href = titleEl?.closest("a")?.getAttribute("href") || titleEl?.getAttribute("href") || "";

      if (!title || !href) continue;

      const url = href.startsWith("http") ? href : `https://www.youtube.com${href}`;

      // Channel name
      const channelEl = renderer.querySelector(
        "ytd-channel-name a, #channel-name a, .ytd-channel-name"
      ) as HTMLElement;
      const channel = (channelEl?.textContent || "").trim();

      // Metadata line (views, upload date)
      const metaEl = renderer.querySelector("#metadata-line") as HTMLElement;
      const metaText = (metaEl?.innerText || "").trim();

      // Duration from overlay
      const durationEl = renderer.querySelector(
        "ytd-thumbnail-overlay-time-status-renderer, span.ytd-thumbnail-overlay-time-status-renderer"
      ) as HTMLElement;
      const duration = (durationEl?.textContent || "").trim();

      // Snippet/description
      const snippetEl = renderer.querySelector(
        "#description-text, .metadata-snippet-text"
      ) as HTMLElement;
      const snippet = (snippetEl?.textContent || "").trim();

      items.push({
        title,
        url,
        channel,
        views: metaText,
        duration,
        snippet: snippet.slice(0, 300),
      });
    }

    return items;
  }, { maxResults });

  return { results, pageUrl: page.url() };
}

// ---------------------------------------------------------------------------
// Google search results parser (existing logic, extracted for clarity)
// ---------------------------------------------------------------------------

async function parseGoogleSearchResults(
  sessionManager: SessionManager,
  query: string,
  engine: "duckduckgo" | "google" | "bing",
  maxResults: number,
  timeoutMs: number,
  searchUrlTemplate?: string,
): Promise<{
  aiOverview: string;
  featuredSnippet: string;
  results: Array<{ title: string; url: string; snippet: string }>;
  pageUrl: string;
}> {
  const searchUrl = searchUrlTemplate
    ? searchUrlTemplate.replace("{query}", encodeURIComponent(query))
    : getSearchUrl(engine, query);

  await sessionManager.navigate({
    url: searchUrl,
    timeoutMs,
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
    { maxResults, engine }
  );

  return {
    ...searchData,
    pageUrl: page.url(),
  };
}

// ---------------------------------------------------------------------------
// Main tool registration
// ---------------------------------------------------------------------------

export function registerBrowserSearchTool(server: McpServer, sessionManager: SessionManager) {
  server.registerTool(
    "browser_search",
    {
      title: "Search Web",
      description:
        "Run a web search and return top result links. " +
        "Use site='youtube' to search within YouTube directly (returns video titles, URLs, channels, view counts). " +
        "Use site='current' to auto-detect: if on YouTube, searches YouTube; otherwise uses Google.",
      inputSchema: searchInputSchema,
    },
    async (args) => {
      try {
        // Determine if we should use YouTube in-site search
        let useYouTube = args.site === "youtube";

        if (args.site === "current") {
          try {
            const currentUrl = sessionManager.getActivePage().url();
            useYouTube = currentUrl.includes("youtube.com");
          } catch {
            // No active page — use default search engine
          }
        }

        if (useYouTube) {
          const { results, pageUrl } = await parseYouTubeSearchResults(
            sessionManager,
            args.query,
            args.maxResults,
            args.timeoutMs,
          );

          const payload = {
            query: args.query,
            searchEngine: "youtube" as const,
            site: "youtube" as const,
            aiOverview: "",
            featuredSnippet: "",
            resultCount: results.length,
            results: results.map(r => ({
              title: r.title,
              url: r.url,
              snippet: `${r.channel} • ${r.views} • Duration: ${r.duration}${r.snippet ? ` — ${r.snippet}` : ""}`,
            })),
            youtubeResults: results,
            pageUrl,
          };

          return {
            content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
            structuredContent: payload,
          };
        }

        // Default: Google/Bing/DDG search
        const { aiOverview, featuredSnippet, results, pageUrl } = await parseGoogleSearchResults(
          sessionManager,
          args.query,
          args.searchEngine,
          args.maxResults,
          args.timeoutMs,
          args.searchUrlTemplate,
        );

        const payload = {
          query: args.query,
          searchEngine: args.searchEngine,
          aiOverview,
          featuredSnippet,
          resultCount: results.length,
          results,
          pageUrl,
        };

        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          content: [{ type: "text", text: `browser_search failed: ${message}` }],
        };
      }
    },
  );
}
