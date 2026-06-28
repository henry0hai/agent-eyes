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
import {
  chunkHtml,
  summarizeChunks,
  buildPageMap,
  extractWithSelectors,
  extractStructuredItems,
  extractDomain,
} from "../ai/page-analyzer.js";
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

            const focusedContent = cached.pattern.contentSelectors.length > 0
              ? extractWithSelectors(html, cached.pattern.contentSelectors, ANALYSIS_CHUNK_CHARS * 2)
              : "";
            const items = cached.pattern.contentSelectors.length > 0
              ? extractStructuredItems(html, url, cached.pattern.contentSelectors)
              : [];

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
              skillManager.recordPatternSuccess(domain, cached.pattern.urlPattern);

              const payload = {
                source: "skill-cache",
                domain,
                url,
                pageType: cached.pattern.pageType,
                contentSelectors: cached.pattern.contentSelectors,
                noiseSelectors: cached.pattern.noiseSelectors,
                extractionHints: cached.pattern.extractionHints,
                focusedContent,
                focusedContentChars: focusedContent.length,
                items,
                itemCount: items.length,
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
        console.log(`[analyze_page] No skill for "${domain}". Running chunked analysis...`);
        const ollama = new OllamaClient();

        const allChunks = chunkHtml(html);
        const chunks = allChunks.slice(0, args.maxChunks);
        console.log(`[analyze_page] ${allChunks.length} total chunks, processing ${chunks.length}`);

        const summarized = await summarizeChunks(chunks, ollama, args.model);
        const pageMap = await buildPageMap(summarized, url, title, ollama, args.model, html);

        // --- Phase 3: Save skill and extract focused content ---
        const skill = skillManager.learnFromPageMap(pageMap, url);
        console.log(`[analyze_page] Saved skill for "${domain}" (v${skill.version})`);

        const focusedContent = pageMap.contentSelectors.length > 0
          ? extractWithSelectors(html, pageMap.contentSelectors, ANALYSIS_CHUNK_CHARS * 2)
          : "";
        const items = pageMap.contentSelectors.length > 0
          ? extractStructuredItems(html, url, pageMap.contentSelectors)
          : [];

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
          pageType: pageMap.pageType,
          sections: pageMap.sections,
          contentSelectors: pageMap.contentSelectors,
          noiseSelectors: pageMap.noiseSelectors,
          overallSummary: pageMap.overallSummary,
          focusedContent,
          focusedContentChars: focusedContent.length,
          items,
          itemCount: items.length,
          selectorDiagnostics,
          totalMatchedElements,
          chunksAnalyzed: summarized.length,
          chunkSummaries: summarized.map((c) => ({ index: c.index, summary: c.summary })),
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
