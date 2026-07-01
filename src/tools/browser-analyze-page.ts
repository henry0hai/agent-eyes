/**
 * browser_analyze_page MCP tool
 *
 * Chunks the current page, summarizes each chunk with the local LLM,
 * builds a PageMap (page type + CSS selectors), and checks/updates the
 * domain skill cache. Returns focused content using the identified selectors.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SessionManager } from "../browser/session-manager.js";
import { OllamaClient } from "../ai/ollama-client.js";
import { SkillManager } from "../ai/skill-manager.js";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import {
  chunkHtml,
  summarizeChunks,
  buildPageMap,
  extractWithSelectors,
  extractStructuredItems,
  extractInteractiveElements,
  extractDomain,
} from "../ai/page-analyzer.js";
import { buildSimplifiedDomTree } from "../dom/dom-tree-builder.js";
import { ANALYSIS_CHUNK_CHARS } from "../utils/tokenizer.js";
import { waitForPageReady, makeUrlsAbsolute } from "../utils/browser-helpers.js";
import { load } from "cheerio";
import { config } from "../config.js";

const analyzePageInputSchema = z.object({
  /** Max chunks to process (default: 4 ≈ 4×8K=32K tokens of content analyzed) */
  maxChunks: z.number().int().positive().max(20).optional().default(4),
  /** Skip the skill cache and force a fresh analysis */
  forceReanalyze: z.boolean().optional().default(false),
  /** Ollama model name */
  model: z.string().optional().default(process.env.OLLAMA_MODEL || "gemma4:e4b-it-q4_K_M"),
});

function sanitizeForFilename(input: string): string {
  return input.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "page";
}

async function maybeSpillFocusedContent(domain: string, focusedContent: string): Promise<{
  focusedContent: string;
  focusedContentChars: number;
  focusedContentSpilled: boolean;
  focusedContentFile: string | null;
  focusedContentChunkChars: number;
  focusedContentChunkCount: number;
}> {
  const totalChars = focusedContent.length;
  const chunkChars = ANALYSIS_CHUNK_CHARS;
  const chunkCount = Math.ceil(totalChars / Math.max(chunkChars, 1));

  if (
    !config.content.focusedContentSpillToDisk
    || totalChars <= config.content.focusedContentSpillThresholdChars
  ) {
    return {
      focusedContent,
      focusedContentChars: totalChars,
      focusedContentSpilled: false,
      focusedContentFile: null,
      focusedContentChunkChars: chunkChars,
      focusedContentChunkCount: chunkCount,
    };
  }

  const spillDir = path.join(os.tmpdir(), "agent-eye-focused-content");
  await fs.mkdir(spillDir, { recursive: true });
  const fileName = `${sanitizeForFilename(domain)}-${Date.now()}.txt`;
  const filePath = path.join(spillDir, fileName);
  await fs.writeFile(filePath, focusedContent, "utf8");

  return {
    // Return only a preview in the payload; full content is in focusedContentFile.
    focusedContent: focusedContent.slice(0, config.content.focusedContentPayloadPreviewChars),
    focusedContentChars: totalChars,
    focusedContentSpilled: true,
    focusedContentFile: filePath,
    focusedContentChunkChars: chunkChars,
    focusedContentChunkCount: chunkCount,
  };
}

async function extractYouTubeMetadata(page: any): Promise<{
  title: string | null;
  view_count: string | null;
  like_count: string | null;
  upload_date: string | null;
} | null> {
  try {
    return await page.evaluate(() => {
      // Title
      const titleEl =
        document.querySelector('h1.ytd-watch-metadata yt-formatted-string') ||
        document.querySelector('yt-formatted-string.ytd-watch-metadata') ||
        document.querySelector('h1.title') ||
        document.querySelector('h1');
      const title = titleEl ? titleEl.textContent.trim() : null;

      // View count
      const viewEl =
        document.querySelector('span.view-count') ||
        document.querySelector('.ytd-video-view-count-renderer span:first-child') ||
        document.querySelector('ytd-video-view-count-renderer .view-count') ||
        document.querySelector('[class*="view-count"]');
      const view_count = viewEl ? viewEl.textContent.trim() : null;

      // Like count — aria-label on the like button
      const likeBtn =
        document.querySelector('like-button-view-model button') ||
        document.querySelector('ytd-toggle-button-renderer[is-icon-button] button') ||
        document.querySelector('button[aria-label*="like"]');
      const likeLabel = likeBtn ? likeBtn.getAttribute('aria-label') : null;
      const likeMatch = likeLabel
        ? likeLabel.match(/([\d,\.]+[KMB]?)\s*(?:likes?|other people)/i)
        : null;
      const like_count = likeMatch ? likeMatch[1] : likeLabel;

      // Upload date
      const dateEl =
        document.querySelector('#info-strings yt-formatted-string') ||
        document.querySelector('ytd-video-primary-info-renderer #info-strings yt-formatted-string') ||
        document.querySelector('ytd-video-description-header-renderer #timestamp') ||
        document.querySelector('yt-formatted-string[class*="date"]');
      const upload_date = dateEl ? dateEl.textContent.trim() : null;

      return { title, view_count, like_count, upload_date };
    });
  } catch (err) {
    console.warn("[analyze_page] Failed to evaluate YouTube metadata extraction:", err);
    return null;
  }
}

export function registerBrowserAnalyzePageTool(server: McpServer, sessionManager: SessionManager) {
  server.registerTool(
    "browser_analyze_page",
    {
      title: "Analyze Page Structure",
      description:
        "Chunked page analysis: splits the page into 8K-token chunks, summarizes each, " +
        "identifies page type and CSS selectors for content vs noise, " +
        "caches results as a domain skill, and returns focused content extracted using those selectors. " +
        "Use this after navigating to a new page before deciding what to click or extract.",
      inputSchema: analyzePageInputSchema,
    },
    async (args) => {
      try {
        const page = sessionManager.getActivePage();
        const url = page.url();
        
        // Wait for page load and dynamic content (SPA hydration)
        await waitForPageReady(page, url);

        // Inject data-agent-id attributes in the live page DOM
        await page.evaluate(() => {
          const interactiveSelector = [
            "a[href]",
            "button",
            "input:not([type='hidden'])",
            "select",
            "textarea",
            "[role='button']",
            "[role='tab']",
            "[role='link']",
            "[onclick]",
            "[tabindex]",
            "[data-date]",
            "[data-day]",
            "[data-time]",
            "[data-action]",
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
        
        const domain = extractDomain(url);
        const rawHtml = await page.content();
        const html = makeUrlsAbsolute(rawHtml, url);
        const title = await page.title();
        let refreshedFromCache = false;
        let staleCacheReason: string | undefined;

        const skillManager = new SkillManager();

        // --- Phase 1: Check skill cache ---
        if (!args.forceReanalyze) {
          const cached = skillManager.findMatchingPattern(url);
          if (cached) {
            console.log(`[analyze_page] Skill hit for "${domain}" (pattern: ${cached.pattern.urlPattern})`);

            const isYouTubeWatch = url.includes("youtube.com/watch") || url.includes("youtu.be/");
            let ytMeta = null;
            if (isYouTubeWatch) {
              ytMeta = await extractYouTubeMetadata(page);
            }

            let focusedContent = cached.pattern.contentSelectors.length > 0
              ? extractWithSelectors(html, cached.pattern.contentSelectors, ANALYSIS_CHUNK_CHARS * config.content.focusedContentChunkMultiplier)
              : "";
            const items = cached.pattern.contentSelectors.length > 0
              ? extractStructuredItems(html, url, cached.pattern.contentSelectors)
              : [];
            const interactives = cached.pattern.contentSelectors.length > 0
              ? extractInteractiveElements(html, url, cached.pattern.contentSelectors)
              : [];

            if (isYouTubeWatch && ytMeta) {
              const ytMetaMarkdown = [
                `# YouTube Video Metadata`,
                `- **Title**: ${ytMeta.title || "Not found"}`,
                `- **Views**: ${ytMeta.view_count || "Not found"}`,
                `- **Likes**: ${ytMeta.like_count || "Not found"}`,
                `- **Upload Date**: ${ytMeta.upload_date || "Not found"}`
              ].join("\n");
              focusedContent = ytMetaMarkdown + "\n\n" + focusedContent;

              if (ytMeta.title || ytMeta.view_count || ytMeta.like_count || ytMeta.upload_date) {
                items.unshift({
                  selector: "youtube-metadata",
                  index: 0,
                  headline: `YouTube Video Metadata: ${ytMeta.title || ""}`,
                  text: `Views: ${ytMeta.view_count || ""}, Likes: ${ytMeta.like_count || ""}, Upload Date: ${ytMeta.upload_date || ""}`,
                  url: url,
                });
              }
            }

            const $ = load(html);
            const selectorMatchCount = cached.pattern.contentSelectors.reduce((total, selector) => {
              try {
                return total + $(selector).length;
              } catch {
                return total;
              }
            }, 0);

            const staleByContent =
              cached.pattern.contentSelectors.length > 0
              && focusedContent.length <= config.skill.staleFocusedContentCharsThreshold;
            const staleBySelector =
              cached.pattern.contentSelectors.length > 0
              && selectorMatchCount <= config.skill.staleSelectorMatchThreshold;
            const staleByFailures =
              (cached.pattern.failureCount ?? 0) >= config.skill.staleFailureRefreshThreshold;
            const shouldRefresh = staleByFailures || (staleByContent && staleBySelector);

            if (!shouldRefresh) {
              const focusedMeta = await maybeSpillFocusedContent(domain, focusedContent);

              skillManager.recordPatternSuccess(domain, cached.pattern.urlPattern);

              const payload = {
                source: "skill-cache",
                domain,
                url,
                pageType: cached.pattern.pageType,
                contentSelectors: cached.pattern.contentSelectors,
                noiseSelectors: cached.pattern.noiseSelectors,
                extractionHints: cached.pattern.extractionHints,
                focusedContent: focusedMeta.focusedContent,
                focusedContentChars: focusedMeta.focusedContentChars,
                focusedContentSpilled: focusedMeta.focusedContentSpilled,
                focusedContentFile: focusedMeta.focusedContentFile,
                focusedContentChunkChars: focusedMeta.focusedContentChunkChars,
                focusedContentChunkCount: focusedMeta.focusedContentChunkCount,
                items,
                itemCount: items.length,
                interactives,
                interactiveCount: interactives.length,
                selectorMatchCount,
                skillSuccessCount: cached.skill.successCount,
                chunksAnalyzed: 0,
              };

              return {
                content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
                structuredContent: payload,
              };
            }

            refreshedFromCache = true;
            staleCacheReason = staleByFailures
              ? `pattern failure count=${cached.pattern.failureCount ?? 0}`
              : `focusedContent=${focusedContent.length}, selectorMatches=${selectorMatchCount}`;
            console.warn(
              `[analyze_page] Skill for "${domain}" appears stale (${staleCacheReason}); running fresh analysis.`
            );
            skillManager.recordPatternFailure(domain, cached.pattern.urlPattern);
          }
        }

        // --- Phase 2: Analyze the page ---
        const ollama = new OllamaClient();
        const modelName = args.model || "gemma4:e4b-it-q4_K_M";
        let pageMap;
        let chunksAnalyzed = 0;
        let chunkSummaries: any[] = [];
        let simplifiedTreeText: string | null = null;
        let analysisMethod = "tree-based";

        try {
          console.log(`[analyze_page] Running programmatic DOM tree analysis...`);
          const tree = buildSimplifiedDomTree(html);
          simplifiedTreeText = tree.toXMLString();

          // Save tree text for debug inspection
          // try {
          //   const debugDir = path.resolve(process.cwd(), "debug-dom-trees");
          //   await fs.mkdir(debugDir, { recursive: true });
          //   await fs.writeFile(path.join(debugDir, `${domain}.xml`), simplifiedTreeText, "utf8");
          //   console.log(`[analyze_page] Debug DOM tree saved to: debug-dom-trees/${domain}.xml`);
          // } catch (writeErr) {
          //   console.warn(`[analyze_page] Failed to write debug DOM tree:`, writeErr);
          // }

          pageMap = await buildPageMap([], url, title, ollama, modelName, html, simplifiedTreeText);
        } catch (treeErr) {
          console.warn(`[analyze_page] Tree analysis failed, falling back to chunked analysis:`, treeErr);
          analysisMethod = "chunk-based";
          const allChunks = chunkHtml(html);
          const chunks = allChunks.slice(0, args.maxChunks);
          console.log(`[analyze_page] ${allChunks.length} total chunks, processing ${chunks.length}`);

          const summarized = await summarizeChunks(chunks, ollama, modelName);
          chunksAnalyzed = summarized.length;
          chunkSummaries = summarized.map((c) => ({ index: c.index, summary: c.summary }));
          pageMap = await buildPageMap(summarized, url, title, ollama, modelName, html, null);
        }

        // --- Phase 3: Save skill and extract focused content ---
        const skill = skillManager.learnFromPageMap(pageMap, url);
        console.log(`[analyze_page] Saved skill for "${domain}" (v${skill.version})`);

        const isYouTubeWatch = url.includes("youtube.com/watch") || url.includes("youtu.be/");
        let ytMeta = null;
        if (isYouTubeWatch) {
          ytMeta = await extractYouTubeMetadata(page);
        }

        let focusedContent = pageMap.contentSelectors.length > 0
          ? extractWithSelectors(html, pageMap.contentSelectors, ANALYSIS_CHUNK_CHARS * config.content.focusedContentChunkMultiplier)
          : "";
        const items = pageMap.contentSelectors.length > 0
          ? extractStructuredItems(html, url, pageMap.contentSelectors)
          : [];
        const interactives = pageMap.contentSelectors.length > 0
          ? extractInteractiveElements(html, url, pageMap.contentSelectors)
          : [];

        if (isYouTubeWatch && ytMeta) {
          const ytMetaMarkdown = [
            `# YouTube Video Metadata`,
            `- **Title**: ${ytMeta.title || "Not found"}`,
            `- **Views**: ${ytMeta.view_count || "Not found"}`,
            `- **Likes**: ${ytMeta.like_count || "Not found"}`,
            `- **Upload Date**: ${ytMeta.upload_date || "Not found"}`
          ].join("\n");
          focusedContent = ytMetaMarkdown + "\n\n" + focusedContent;

          if (ytMeta.title || ytMeta.view_count || ytMeta.like_count || ytMeta.upload_date) {
            items.unshift({
              selector: "youtube-metadata",
              index: 0,
              headline: `YouTube Video Metadata: ${ytMeta.title || ""}`,
              text: `Views: ${ytMeta.view_count || ""}, Likes: ${ytMeta.like_count || ""}, Upload Date: ${ytMeta.upload_date || ""}`,
              url: url,
            });
          }
        }

        const focusedMeta = await maybeSpillFocusedContent(domain, focusedContent);

        // Selector diagnostics: how many of the saved selectors actually match
        const $ = load(html);
        const selectorDiagnostics = pageMap.contentSelectors.map((selector) => {
          let matchCount = 0;
          try { matchCount = $(selector).length; } catch { /* ignore */ }
          return { selector, matchCount };
        });
        const totalMatchedElements = selectorDiagnostics.reduce((sum, s) => sum + s.matchCount, 0);

        const payload = {
          source: "fresh-analysis",
          refreshedFromCache,
          staleCacheReason,
          domain,
          url,
          analysisMethod,
          pageType: pageMap.pageType,
          sections: pageMap.sections,
          contentSelectors: pageMap.contentSelectors,
          noiseSelectors: pageMap.noiseSelectors,
          overallSummary: pageMap.overallSummary,
          focusedContent: focusedMeta.focusedContent,
          focusedContentChars: focusedMeta.focusedContentChars,
          focusedContentSpilled: focusedMeta.focusedContentSpilled,
          focusedContentFile: focusedMeta.focusedContentFile,
          focusedContentChunkChars: focusedMeta.focusedContentChunkChars,
          focusedContentChunkCount: focusedMeta.focusedContentChunkCount,
          items,
          itemCount: items.length,
          interactives,
          interactiveCount: interactives.length,
          selectorDiagnostics,
          totalMatchedElements,
          chunksAnalyzed,
          chunkSummaries,
          simplifiedTreeText,
          skillSaved: true,
        };

        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          content: [{ type: "text", text: `browser_analyze_page failed: ${message}` }],
        };
      }
    },
  );
}
