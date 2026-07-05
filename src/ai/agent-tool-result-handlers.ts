/**
 * Tool-result handler. Parses the JSON returned by an MCP tool call and
 * mutates the shared `GeneralAgentState` accordingly — updating focused
 * content, page type, collected facts, analyzed-URL cache, click-failure
 * counters, etc.
 *
 * Extracted from `agents/general-agent-client.ts` to keep `runAgent()`
 * focused on the step loop and its guard rails. Behaviour is unchanged:
 * the same per-action branch runs with the same side effects.
 *
 * Returns:
 *   - `toolSucceeded`: false when the parsed payload signalled an error
 *     (isError, browser_interact success=false) OR when the payload was
 *     not JSON-parseable at all.
 *   - `resultText`: the compact history-friendly summary produced by
 *     `formatResult`. If parsing failed, the original raw resultText is
 *     returned unchanged.
 */

import { extractGoalKeywords, scoreInteractiveElement } from "./agent-prompt-builder.js";
import {
  clearStaleSelectors,
  getRequestedItemCount,
  ingestAnalyzeResult,
  isNewsCollectionGoal,
  type GeneralAgentState,
} from "./general-agent-state.js";
import type { SkillManager } from "./skill-manager.js";

export interface ApplyToolResultArgs {
  state: GeneralAgentState;
  decision: { action: string; arguments?: any };
  resultText: string;
  skillManager: SkillManager;
  goal: string;
}

export interface ApplyToolResultOutcome {
  toolSucceeded: boolean;
  resultText: string;
}

export function applyToolResult(args: ApplyToolResultArgs): ApplyToolResultOutcome {
  const { state, decision, skillManager, goal } = args;
  let { resultText } = args;
  let toolSucceeded = true;

  try {
    let parsed = JSON.parse(resultText);
    if (parsed.isError) {
      toolSucceeded = false;
    }
    if (decision.action === "browser_interact" && parsed.success === false) {
      toolSucceeded = false;
    }

    if (decision.action === "browser_navigate") {
      if (parsed.statusCode === 404) {
        toolSucceeded = false;
        resultText = `Error: Navigation failed. The URL ${parsed.finalUrl || parsed.url} returned a 404 Not Found HTTP status code. Do NOT try to invent/guess URLs. Only use URLs that you have actually seen in search results or clickable links on functional pages.`;
        parsed = { isError: true, error: resultText };
      }
    }

    if (decision.action === "browser_navigate" || decision.action === "browser_search") {
      // Reset page context for new page
      state.currentUrl = parsed.finalUrl || parsed.pageUrl || parsed.url || state.currentUrl;

      // Load skill for this domain (used for junk pattern checking)
      try {
        const domain = state.currentUrl.split("://")[1]?.split("/")[0];
        if (domain) {
          state.skill = skillManager.withGlobalConfig(domain, skillManager.loadSkill(domain));
          if (state.skill && state.skill.junkUrlPatterns && state.skill.junkUrlPatterns.length > 0) {
            console.log(`🛡️ Loaded skill for ${domain}: ${state.skill.junkUrlPatterns.length} junk patterns`);
          }
          if (state.skill && state.skill.hardRejectNewsUrlPatterns && state.skill.hardRejectNewsUrlPatterns.length > 0) {
            console.log(`🧱 Loaded hard-reject rules for ${domain}: ${state.skill.hardRejectNewsUrlPatterns.length} patterns`);
          }
        }
      } catch {
        // Ignore skill loading errors
      }

      state.overallSummary = "";
      state.currentContentSelectors = [];
      state.consecutiveClickFailures = 0;  // reset click failures on new page
      clearStaleSelectors(state);
      state.analyzedUrls.clear();
      state.interactionCount = 0;

      if (decision.action === "browser_search") {
        state.currentPageType = "search-results";
        const blocks: string[] = [];
        if (parsed.aiOverview) {
          blocks.push(`### AI Overview\n${parsed.aiOverview}`);
        }
        if (parsed.featuredSnippet) {
          blocks.push(`### Featured Snippet\n${parsed.featuredSnippet}`);
        }
        if (parsed.results && parsed.results.length > 0) {
          const resList = parsed.results
            .map((r: any, i: number) => `${i + 1}. **${r.title}**\n   URL: ${r.url}\n   Snippet: ${r.snippet || "no snippet available"}`)
            .join("\n\n");
          blocks.push(`### Search Results\n${resList}`);

          // Store top SERP results in the same canonical Found: shape used by
          // page analysis so downstream selectors (SERP escape, deep-research,
          // chunked-answer builder) can consume them via extractFoundItems().
          let storedFound = 0;
          const topResults = parsed.results.slice(0, 10);
          for (const r of topResults) {
            const headline = String(r?.title || "item").trim();
            const snippetRaw = String(r?.snippet || "").trim();
            const url = String(r?.url || "").trim();
            const snippet = snippetRaw ? ` — ${snippetRaw}` : "";
            const fact = `Found: ${headline}${snippet}${url ? ` (${url})` : ""}`;
            if (!state.collectedData.includes(fact)) {
              state.collectedData.push(fact);
              storedFound++;
            }
          }
          if (storedFound > 0) {
            console.log(`📥 Search results stored: ${storedFound} Found: item(s).`);
          }
        }
        state.focusedContent = blocks.join("\n\n");
        state.focusedContentSpilled = false;
        state.focusedContentFile = "";
        state.focusedContentChars = state.focusedContent.length;
        state.focusedContentChunkChars = 0;
        state.focusedContentChunkCount = 0;
      } else {
        state.currentPageType = "unknown";
        state.focusedContent = "";
        state.focusedContentSpilled = false;
        state.focusedContentFile = "";
        state.focusedContentChars = 0;
        state.focusedContentChunkChars = 0;
        state.focusedContentChunkCount = 0;
      }
      // Auto-memory: store navigation fact
      const navFact = `Navigated to: ${state.currentUrl}`;
      if (!state.collectedData.includes(navFact)) {
        state.collectedData.push(navFact);
      }
      console.log(`📍 Navigated to: ${state.currentUrl}`);

    } else if (decision.action === "browser_analyze_page") {
      clearStaleSelectors(state);
      // Full page analysis result — this is the key phase
      state.currentUrl = parsed.url || state.currentUrl;
      state.currentPageType = parsed.pageType || "other";
      state.currentContentSelectors = parsed.contentSelectors || [];
      state.overallSummary = parsed.overallSummary || parsed.sections?.map((s: any) => s.description).join("; ") || "";
      state.focusedContent = parsed.focusedContent || "";
      state.focusedContentSpilled = !!parsed.focusedContentSpilled;
      state.focusedContentFile = parsed.focusedContentFile || "";
      state.focusedContentChars = Number(parsed.focusedContentChars ?? state.focusedContent.length);
      state.focusedContentChunkChars = Number(parsed.focusedContentChunkChars ?? 0);
      state.focusedContentChunkCount = Number(parsed.focusedContentChunkCount ?? 0);
      state.consecutiveExtractionFailures = 0;
      state.analyzedUrls.add(state.currentUrl);  // track analyzed URLs
      if (decision.arguments?.forceReanalyze) {
        state.forcedReanalyzeUrl = state.currentUrl;
        state.forceReanalyzeCount.set(
          state.currentUrl,
          (state.forceReanalyzeCount.get(state.currentUrl) ?? 0) + 1,
        );
      }
      if (state.focusedContentSpilled) {
        console.log(
          `📦 Focused content spilled: ${state.focusedContentChars} chars across ${state.focusedContentChunkCount} chunks (${state.focusedContentChunkChars} chars/chunk), preview in memory.`,
        );
      }
      // Auto-memory: store page summary and items as facts
      if (parsed.overallSummary) {
        const summaryFact = `Page "${state.currentUrl}": ${parsed.overallSummary.slice(0, 200)}`;
        if (!state.collectedData.includes(summaryFact)) {
          state.collectedData.push(summaryFact);
        }
      }
      if (parsed.items && parsed.items.length > 0) {
        const stats = ingestAnalyzeResult(state, parsed, goal);
        if (stats.rejectedNewsUrls.length > 0) {
          const domain = state.currentUrl.split("://")[1]?.split("/")[0];
          if (domain) {
            const learned = skillManager.recordRunUrlOutcomes(domain, {
              junkUrls: stats.rejectedNewsUrls,
            });
            if (learned.junkPatternsAdded > 0) {
              // Reload skill immediately so the current run benefits from newly
              // learned domain-level junk URL patterns.
              state.skill = skillManager.withGlobalConfig(domain, skillManager.loadSkill(domain));
              console.log(
                `🧠 Learned ${learned.junkPatternsAdded} domain junk URL pattern(s) from hard-rejected news links.`,
              );
            }
          }
        }
        if (stats.totalCount > 0 && stats.storedCount > 0) {
          const requested = getRequestedItemCount(state);
          const capPerPage = typeof requested === "number"
            ? (isNewsCollectionGoal(state.plan?.sanitizedGoal || goal) ? Math.min(requested * 2, 40) : Math.min(requested + 2, 20))
            : 10;
          console.log(`🧠 Auto-stored ${stats.storedCount} item facts from page analysis (filtered ${stats.filteredCount} junk${requested ? `, capped at ${capPerPage} per user request of ${requested}` : ""}).`);
        } else if (stats.totalCount > 0) {
          console.log(`🧹 Filtered out all ${stats.totalCount} items as junk (nav links / boilerplate).`);
        }
      }
      // Auto-memory: surface the REAL selectors for interactive widgets
      // (clickable tabs, calendar cells, booking buttons). Without this the
      // LLM has no way to discover id="cgv20260706" / onclick="getscheduledate(...)"
      // and ends up fabricating selectors like `.schedule-day` or `[data-date]`
      // that don't exist in the actual DOM.
      if (Array.isArray(parsed.interactives) && parsed.interactives.length > 0) {
        recordInteractiveWidgetFacts(state, parsed.interactives, goal);
      }
      const src = parsed.source === "skill-cache" ? "⚡ from skill cache" : `🔬 fresh (${parsed.chunksAnalyzed} chunks)`;
      console.log(`🗺️ Page map built ${src}: type="${state.currentPageType}", ${state.currentContentSelectors.length} content selectors`);
      console.log(`📝 Focused content: ${state.focusedContentChars} chars`);

    } else if (decision.action === "browser_extract_section") {
      // Targeted extraction — update focused content with the extracted sections
      const sections = parsed.sections || [];
      state.focusedContent = sections
        .filter((s: any) => s.content && s.content !== "(no elements matched)")
        .map((s: any) => `### ${s.selector}\n${s.content}`)
        .join("\n\n");
      state.focusedContentSpilled = false;
      state.focusedContentFile = "";
      state.focusedContentChars = state.focusedContent.length;
      state.focusedContentChunkChars = 0;
      state.focusedContentChunkCount = 0;
      const failedBySignals =
        parsed.likelyStaleSelectors === true
        || (parsed.totalMatchedElements ?? 0) === 0
        || (parsed.totalChars ?? 0) < 200;
      state.consecutiveExtractionFailures = failedBySignals
        ? state.consecutiveExtractionFailures + 1
        : 0;
      console.log(`🔍 Extracted ${sections.length} sections, ${parsed.totalChars} total chars`);
      if (failedBySignals) {
        console.log(`⚠️ Extraction quality low. Consecutive failures: ${state.consecutiveExtractionFailures}`);
      }

    } else if (decision.action === "browser_get_content") {
      // Fallback full content
      state.currentUrl = parsed.activeUrl || state.currentUrl;
      state.focusedContent = parsed.content || "";
      state.focusedContentSpilled = false;
      state.focusedContentFile = "";
      state.focusedContentChars = state.focusedContent.length;
      state.focusedContentChunkChars = 0;
      state.focusedContentChunkCount = 0;

    } else if (decision.action === "browser_ocr_chunk") {
      state.focusedContent = `OCR Text:\n${parsed.ocrText}\n\nDOM Chunks:\n${JSON.stringify(parsed.domChunks, null, 2)}`;
      state.focusedContentSpilled = false;
      state.focusedContentFile = "";
      state.focusedContentChars = state.focusedContent.length;
      state.focusedContentChunkChars = 0;
      state.focusedContentChunkCount = 0;
      state.currentPageType = "ocr-analyzed";
      console.log(`👁️ OCR Chunking complete: ${parsed.domChunksCount} chunks found.`);
    } else if (decision.action === "browser_interact") {
      // After clicking, reset focused content to force re-read
      const prevUrl = state.currentUrl;
      state.currentUrl = parsed.currentUrl || state.currentUrl;
      state.focusedContent = "";
      state.focusedContentSpilled = false;
      state.focusedContentFile = "";
      state.focusedContentChars = 0;
      state.focusedContentChunkChars = 0;
      state.focusedContentChunkCount = 0;
      state.overallSummary = "";
      state.currentPageType = "unknown";
      // Allow re-analysis of the page since the DOM may have changed (e.g. modal opened)
      state.analyzedUrls.delete(state.currentUrl);
      if (state.currentUrl !== prevUrl) {
        clearStaleSelectors(state);
      }
      // Track click success/failure for consecutive failure guard
      if (parsed.success) {
        state.consecutiveClickFailures = 0;
        state.interactionCount++;
      }
    } else if (decision.action === "browser_get_network_logs") {
      const logs = parsed.logs || [];
      state.focusedContent = `Captured Network Logs (APIs):\n` + logs
        .map((l: any) => `- [${l.method}] ${l.url} (Type: ${l.resourceType}, Status: ${l.status}, Content-Type: ${l.contentType})`)
        .join("\n");
      state.focusedContentSpilled = false;
      state.focusedContentFile = "";
      state.focusedContentChars = state.focusedContent.length;
      state.focusedContentChunkChars = 0;
      state.focusedContentChunkCount = 0;
      console.log(`📡 Retrieved ${logs.length} network log entries.`);
    } else if (decision.action === "browser_evaluate_js") {
      try {
        const parsedResult = parsed.result ?? parsed;
        const items = Array.isArray(parsedResult) ? parsedResult : (parsedResult ? [parsedResult] : []);
        const factsAdded: string[] = [];
        for (const item of items) {
          if (item && (item.title || item.movie || item.name)) {
            const title = item.title || item.movie || item.name;
            const showtimes = item.showtimes || item.times || "";
            
            let showtimesStr = "";
            let urlStr = "";

            if (Array.isArray(showtimes)) {
              if (showtimes.length > 0 && typeof showtimes[0] === "object" && showtimes[0] !== null) {
                // It's an array of showtime objects (e.g. [{time: "10:30", href: "..."} or {showtime: "...", bookingUrl: "..."}])
                const times: string[] = [];
                const urls: string[] = [];
                for (const t of showtimes) {
                  const timeVal = t.time || t.showtime || t.text || "";
                  const urlVal = t.href || t.url || t.bookingUrl || "";
                  if (timeVal) times.push(String(timeVal));
                  if (urlVal) urls.push(String(urlVal));
                }
                showtimesStr = times.join(", ");
                urlStr = urls[0] || "";
              } else {
                showtimesStr = showtimes.join(", ");
              }
            } else {
              showtimesStr = String(showtimes);
            }

            if (!urlStr) {
              const urls = item.bookingUrls || item.urls || item.url || "";
              urlStr = Array.isArray(urls) ? urls[0] : String(urls);
            }

            const fact = `Found: ${title} — showtimes: ${showtimesStr}${urlStr ? ` (${urlStr})` : ""}`;
            if (!state.collectedData.includes(fact)) {
              state.collectedData.push(fact);
              factsAdded.push(fact);
            }
          }
        }
        if (factsAdded.length > 0) {
          state.focusedContent = factsAdded.join("\n\n");
          state.focusedContentSpilled = false;
          state.focusedContentFile = "";
          state.focusedContentChars = state.focusedContent.length;
          state.focusedContentChunkChars = 0;
          state.focusedContentChunkCount = 0;
          console.log(`📥 Ingested ${factsAdded.length} showtime fact(s) from JavaScript execution.`);
        }
      } catch (e) {
        // Ignore parsing errors
      }

    } else if (decision.action === "browser_extract_structured") {
      // Handle structured extraction result (showtimes, news articles, products, etc.)
      try {
        const items = parsed.items || [];
        const template = parsed.template || "generic";

        if (items.length > 0) {
          const factsAdded: string[] = [];

          if (template === "showtime") {
            // Showtime extraction: create Found facts for each record
            let lastMovie = "";
            for (const item of items) {
              let movie = (item.movie || "").trim();
              if (movie && movie.toLowerCase() !== "unknown") {
                lastMovie = movie;
              } else if (lastMovie) {
                movie = lastMovie; // Forward-fill / carry over movie title
              } else {
                movie = "unknown";
              }

              if (movie && item.time) {
                const format = item.format ? ` — ${item.format}` : "";
                const cinema = item.cinemaName ? ` at ${item.cinemaName}` : "";
                const bookingUrl = item.bookingUrl ? ` (${item.bookingUrl})` : "";
                const fact = `Found: ${movie}${format} — ${item.time}${cinema}${bookingUrl}`;
                if (!state.collectedData.includes(fact)) {
                  state.collectedData.push(fact);
                  factsAdded.push(fact);
                }
              }
            }
          } else if (template === "news_article") {
            // News extraction
            for (const item of items) {
              if (item.headline) {
                const author = item.author ? ` by ${item.author}` : "";
                const date = item.date ? ` (${item.date})` : "";
                const snippet = item.summary ? ` — ${item.summary.slice(0, 100)}` : "";
                const url = item.url ? ` ${item.url}` : "";
                const fact = `Found: ${item.headline}${author}${date}${snippet}${url}`;
                if (!state.collectedData.includes(fact)) {
                  state.collectedData.push(fact);
                  factsAdded.push(fact);
                }
              }
            }
          } else if (template === "product") {
            // Product extraction
            for (const item of items) {
              if (item.name) {
                const price = item.price ? ` — ${item.price}` : "";
                const rating = item.rating ? ` | Rating: ${item.rating}` : "";
                const avail = item.availability ? ` | ${item.availability}` : "";
                const fact = `Found: ${item.name}${price}${rating}${avail}`;
                if (!state.collectedData.includes(fact)) {
                  state.collectedData.push(fact);
                  factsAdded.push(fact);
                }
              }
            }
          } else {
            // Generic/search results
            for (const item of items) {
              if (item.title) {
                const snippet = item.snippet ? ` — ${item.snippet.slice(0, 80)}` : "";
                const url = item.url ? ` ${item.url}` : "";
                const fact = `Found: ${item.title}${snippet}${url}`;
                if (!state.collectedData.includes(fact)) {
                  state.collectedData.push(fact);
                  factsAdded.push(fact);
                }
              }
            }
          }

          if (factsAdded.length > 0) {
            state.focusedContent = factsAdded.join("\n\n");
            state.focusedContentSpilled = false;
            state.focusedContentFile = "";
            state.focusedContentChars = state.focusedContent.length;
            state.focusedContentChunkChars = 0;
            state.focusedContentChunkCount = 0;
            state.consecutiveExtractionFailures = 0;

            // Store structured items for evidence gate
            if (!state.structuredItems) {
              state.structuredItems = {};
            }
            if (!state.structuredItems[template]) {
              state.structuredItems[template] = [];
            }
            state.structuredItems[template] = items;

            console.log(`📊 Extracted ${factsAdded.length} ${template} item(s) via structured extraction.`);
          }
        }
      } catch (e) {
        // Ignore parsing errors
      }
    }

    // Compact result for history
    resultText = formatResult(decision.action, parsed);

  } catch {
    toolSucceeded = false;
    // resultText is already plain text (e.g., an error message)
    // Track click failures even when the result is not JSON-parseable
    if (decision.action === "browser_interact" && decision.arguments?.action === "click" && resultText.includes("failed")) {
      state.consecutiveClickFailures++;
      console.log(`⚠️ Click failure #${state.consecutiveClickFailures} on ${state.currentUrl}`);
    }
  }

  return { toolSucceeded, resultText };
}

/**
 * Turn a parsed tool result into a compact one-line summary suitable for
 * the LLM history/context window.
 */
export function formatResult(action: string, parsed: any): string {
  switch (action) {
    case "browser_navigate":
      return `Navigated to ${parsed.finalUrl || parsed.url}`;
    case "browser_search":
      return `Search results: ${parsed.resultCount || "?"} results on ${parsed.pageUrl || parsed.url}`;
    case "browser_analyze_page":
      return `Page analyzed: type=${parsed.pageType}, selectors=${(parsed.contentSelectors || []).join(",")}`;
    case "browser_ocr_chunk":
      return `OCR analyzed: ${parsed.domChunksCount} chunks, OCR text length ${parsed.ocrText?.length || 0}`;
    case "browser_extract_section":
      return `Extracted ${(parsed.sections || []).length} sections, ${parsed.totalChars || 0} chars`;
    case "browser_extract_structured":
      return `Structured extraction: template=${parsed.template}, ${(parsed.items || []).length} items`;
    case "browser_get_content":
      return `Page content: ${parsed.content?.length || 0} chars`;
    case "browser_interact":
      return `Interacted: ${JSON.stringify(parsed).slice(0, 150)}`;
    case "browser_get_network_logs":
      return `Network logs: ${(parsed.logs || []).length} requests retrieved`;
    default:
      return JSON.stringify(parsed).slice(0, 200);
  }
}

/**
 * Extract date-tab and regular interactive-widget selectors from a
 * `browser_analyze_page` payload and record them into `state.collectedData`
 * as prompt-visible facts. Date tabs get their own header + human-readable
 * date so the LLM can map "July 6, 2026" → "#cgv20260706".
 */
function recordInteractiveWidgetFacts(
  state: GeneralAgentState,
  interactives: any[],
  goal: string,
): void {
  // Pre-pass: detect date-pattern widgets (id contains YYYYMMDD or
  // onclick references YYYYMMDD). These are the most LLM-confusing
  // because the rendered text says "06_Mon_06" but the selector is
  // "#cgv20260706" — surface them as a SEPARATE prominent fact with
  // the date spelled out so the LLM can map "July 6, 2026" → "#cgv20260706".
  const DATE_RE = /(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])/;
  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const fullMonthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

  let goalKeywords = extractGoalKeywords(goal);
  const goalLower = goal.toLowerCase();
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const scoredDateTabs: Array<{ fact: string; selector: string; score: number; diffDays: number }> = [];

  for (const el of interactives) {
    const haystack = `${el.id || ""} ${el.onclick || ""}`;
    const m = haystack.match(DATE_RE);
    if (!m) continue;
    const [, y, mo, d] = m;
    const monthIndex = parseInt(mo, 10) - 1;
    const humanMonth = monthNames[monthIndex];
    const human = `${humanMonth} ${parseInt(d, 10)}, ${y}`;

    let score = 0;
    // Score based on month match
    if (goalLower.includes(humanMonth.toLowerCase()) || goalLower.includes(fullMonthNames[monthIndex].toLowerCase())) {
      score += 20;
    }
    // Score based on day match (e.g. " 5 " or " 5," or "/5")
    const dayNum = parseInt(d, 10);
    if (
      goalLower.includes(` ${dayNum} `) ||
      goalLower.includes(` ${dayNum},`) ||
      goalLower.includes(`/${dayNum}`) ||
      goalLower.includes(`-${dayNum}`)
    ) {
      score += 20;
    }

    // Score based on "next week"
    const elementDate = new Date(parseInt(y, 10), monthIndex, dayNum);
    const diffTime = elementDate.getTime() - today.getTime();
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

    if (goalLower.includes("next week") || goalLower.includes("tuần sau")) {
      if (diffDays >= 1 && diffDays <= 8) {
        score += 15;
      }
    }

    let dateSelector = String(el.cssSelector || "");
    const elId = String(el.id || "").trim();
    const onclick = String(el.onclick || "");
    // Prefer exact id selector when available.
    if (elId) {
      dateSelector = `#${elId}`;
    } else {
      // If cssSelector is too generic (e.g. "div.day"), derive a
      // precise selector from date signal in onclick/id.
      const generic = /^(a|button|div|span|li|div\.day)$/i.test(dateSelector.trim());
      if (generic) {
        const d8 = (onclick.match(/(20\d{2})(0[1-9]|1[0-2])([0-2]\d|3[01])/) ||
          String(el.id || "").match(/(20\d{2})(0[1-9]|1[0-2])([0-2]\d|3[01])/));
        if (d8) {
          const full = `${d8[1]}${d8[2]}${d8[3]}`;
          dateSelector = `div.day[onclick*='${full}']`;
        }
      }
    }

    const fact = `Date tab: ${human} → click selector "${dateSelector}"`
      + (el.onclick ? ` (onclick=${el.onclick})` : "");

    scoredDateTabs.push({ fact, selector: dateSelector, score, diffDays });
  }

  // Sort by relevance score descending, then by proximity to today
  scoredDateTabs.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return Math.abs(a.diffDays) - Math.abs(b.diffDays);
  });

  const dateTabFacts = scoredDateTabs.map(x => x.fact);
  const dateTabSelectors = new Set(scoredDateTabs.map(x => x.selector));

  if (dateTabFacts.length > 0) {
    // Header makes it stand out in the prompt
    const header = `=== DATE/TIME TABS ON THIS PAGE (use these EXACT selectors — do NOT translate ids into [data-date=...] attribute selectors) ===`;
    if (!state.collectedData.includes(header)) {
      state.collectedData.push(header);
    }
    for (const f of dateTabFacts.slice(0, 20)) {
      if (!state.collectedData.includes(f)) {
        state.collectedData.push(f);
      }
    }
    console.log(`📅 Auto-stored ${dateTabFacts.length} date/time tab selectors (mapped to human-readable dates).`);
  }

  // Then store the regular interactives (skipping any already covered as date tabs)
  // Increase from 12 → 25 so booking pages with cinema/movie filters
  // also surface enough widgets to act on.
  const remaining = interactives.filter(
    (el: any) => !dateTabSelectors.has(el.cssSelector),
  );
  goalKeywords = extractGoalKeywords(goal);
  const remainingWithScores = remaining.map((el: any) => ({
    el,
    score: scoreInteractiveElement(el, goalKeywords),
  }));
  // Sort descending by score, maintaining stable order for equivalent elements
  remainingWithScores.sort((a: any, b: any) => b.score - a.score);
  const topInteractives = remainingWithScores.slice(0, 80).map((x: any) => x.el);
  for (const el of topInteractives) {
    const parts: string[] = [`Clickable widget: selector="${el.cssSelector}"`];
    if (el.text) parts.push(`text="${el.text}"`);
    if (el.onclick) parts.push(`onclick="${el.onclick}"`);
    if (el.href) parts.push(`href="${el.href}"`);
    if (el.dataAttrs && Object.keys(el.dataAttrs).length > 0) {
      const dataStr = Object.entries(el.dataAttrs)
        .map(([k, v]) => `${k}="${v}"`)
        .join(" ");
      parts.push(dataStr);
    }
    const fact = parts.join(" ");
    if (!state.collectedData.includes(fact)) {
      state.collectedData.push(fact);
    }
  }
  console.log(`🎯 Auto-stored ${topInteractives.length}/${interactives.length} interactive widget selectors (real ids/onclick/data-* from the live DOM).`);
}
