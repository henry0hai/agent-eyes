#!/usr/bin/env node

/**
 * Smart General Browser Agent — 3-Phase Architecture
 *
 * Phase 1 (Scout):   Navigate → check skill cache → metadata snapshot
 * Phase 2 (Analyze): If no skill → chunked LLM page analysis → learn selectors
 * Phase 3 (Extract): Use learned selectors → focused content → decide + act
 *
 * Context is managed through accumulation, keeping each prompt under ~6K tokens.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { jsonrepair } from "jsonrepair";
import * as fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildChunkedAnswer, extractFoundItems } from "../src/ai/chunked-answer-builder.js";
import { runDeepResearch } from "../src/ai/deep-research.js";
import { validateToolArgs } from "../src/ai/tool-arg-validator.js";
import {
  detectRequiresInteraction,
  planGoal,
  type GoalPlan,
  type SubTask,
} from "../src/ai/goal-planner.js";
import {
  filterUsefulItems as filterNewsItems,
  getFallbackNewsListingUrls as getFallbackListingUrls,
  getNewsCollectionStatus,
  getRequiredItemThreshold as getRequiredNewsItemThreshold,
  isNewsCollectionGoal as isNewsCollectionGoalHelper,
  shouldEnforceNewsCollectionThreshold,
  truncateAtWordBoundary as truncateAtWordBoundaryHelper,
} from "../src/ai/news-gathering.js";
import { OllamaClient } from "../src/ai/ollama-client.js";
import {
  evaluateRunHeuristic,
  normalizeUrlForDistinctness,
  parseNumberedItemsWithUrl,
} from "../src/ai/run-evaluator.js";
import { appendRunLog, type RunLogEntry } from "../src/ai/run-log.js";
import { SkillManager } from "../src/ai/skill-manager.js";
import { config } from "../src/config.js";

// Read from .env
import * as dotenv from "dotenv";
dotenv.config();

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

const args = process.argv.slice(2);
const hasScreenshot = args.includes("--screenshot");
const noEvaluate = args.includes("--no-evaluate");
const llmEvaluate = args.includes("--llm-evaluate") || process.env.LLM_EVALUATE === "true";
const goal = args.filter((a) => !a.startsWith("--"))[0] ||
  "go to vnexpress.net, get 10 news articles, and write a short summary.";
const model = process.env.OLLAMA_MODEL || "gemma4:e4b-it-q4_K_M";
const maxSteps = 20;
const debugScreenshots = hasScreenshot || process.env.DEBUG_SCREENSHOTS === "true";
const doEvaluate = !noEvaluate && process.env.RUN_EVAL_TESTS !== "true";

console.log(`🤖 Starting Smart Browser Agent (3-Phase)`);
console.log(`🎯 Goal: "${goal}"`);
console.log(`🧠 Local Model: "${model}"`);
console.log(`📸 Debug Screenshots: ${debugScreenshots ? "ENABLED" : "DISABLED"}`);
console.log(`📊 Post-run Evaluation: ${doEvaluate ? (llmEvaluate ? "LLM-JUDGE" : "HEURISTIC") : "DISABLED"}`);

// ---------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = `You are a Smart Browser Agent that accomplishes goals through structured web browsing.

You have access to these tools:
1. browser_navigate: { "url": "https://..." }  — navigate to a URL. The URL MUST be a complete, valid URL (no "..." or placeholders).
2. browser_search: { "query": "...", "site": "youtube" | "current" }  — search engine query. Use site="youtube" to search within YouTube directly (returns video titles, URLs, channels, view counts). Use site="current" to search within the current site.
3. browser_interact: { "action": "click"|"type"|"select"|"press"|"hover"|"scroll", "target": "selector", "value": "...", "key": "...", "waitAfterMs": 500, "force": false }  — interact with elements. target is optional for action="scroll" (which supports value="up"|"down"|"top"|"bottom").
4. browser_get_content: {}  — get current page markdown content (full page, use sparingly)
5. browser_screenshot: {}  — capture a screenshot
6. browser_evaluate_js: { "script": "..." }  — run JavaScript on the page
7. browser_analyze_page: { "maxChunks": 8 }  — analyze page structure, learn CSS selectors.
  - Force refresh mode: { "maxChunks": 8, "forceReanalyze": true } when cached selectors appear stale.
8. browser_ocr_chunk: { "region": { "x": 0, "y": 0, "width": 1920, "height": 200 } } — SMART: use OCR + semantic DOM chunking to read visual text and element bounding boxes. Use optional "region" to extract only a specific visual area. Great for reading video metadata, article stats, etc.
9. browser_extract_section: { "selectors": [".css-selector"] }  — extract ONLY specific sections.
10. browser_get_network_logs: { "filterType": "api" | "all", "limit": 50 }  — retrieve captured network requests (XHR and Fetch). Use filterType="api" to discover dynamic data endpoints (useful when page contents load dynamically via AJAX).
11. complete: { "answer": "..." }  — finish and return the final answer

WORKFLOW RULES:
- When you use browser_search, the search results will be provided directly in the focused content. DO NOT call browser_analyze_page after browser_search.
- To visit a link from search results, use browser_navigate with the URL from the results. NEVER invent or guess URLs — only use URLs provided in search results.
- After navigating to a new non-search page → ALWAYS call browser_analyze_page OR browser_ocr_chunk first to understand the page structure.
- browser_analyze_page returns: pageType, contentSelectors, focusedContent (already extracted!), overallSummary, items[] (structured array of {headline, text, url, image, links} per matched element — these are your citable sources), AND interactives[] (real clickable widgets harvested from the live DOM, each with {cssSelector, tag, id, classes, onclick, href, dataAttrs, text} — these are the EXACT selectors to pass to browser_interact or to target with browser_evaluate_js. NEVER guess selectors when interactives[] is non-empty; pick one from there.).
- browser_extract_section returns sections[] where each section has items[] with the same structured fields.
- browser_ocr_chunk returns: visual OCR text and semantic dom chunks with text, coordinates, and selectors.
- If focusedContent from browser_analyze_page has enough info → use it directly, don't call more tools.
- OCR FALLBACK: If browser_analyze_page returns less than 1000 chars of focusedContent on a page that should have visible content, try browser_ocr_chunk as a fallback — it reads text directly from the rendered screen.
- For subsequent reads of the same page → use browser_extract_section with the learned selectors.
- STALE SKILL GUARD: If browser_extract_section fails repeatedly (no matches / very low chars) on same page, call browser_analyze_page with forceReanalyze=true once.
- LOOP GUARD: Do not repeat the same browser_extract_section with identical args more than 2 times. Escalate to browser_analyze_page(forceReanalyze) then browser_ocr_chunk.
- Collect data incrementally; when you have all required data → call complete.
- NEVER call browser_get_content or browser_analyze_page more than once per page visit without navigating.
- NO GUESSING SELECTORS: When interacting with dynamic date selectors, calendar tabs, or booking elements, NEVER guess selector patterns or attribute formats. Always inspect the current page using browser_analyze_page first, or check DOM properties to locate valid IDs or classes.
- COPY-VERBATIM SELECTOR RULE (CRITICAL — applies to EVERY browser_interact call): When you choose a target selector, you MUST copy it CHARACTER-FOR-CHARACTER from one of these sources, in this priority order:
  1. A "Date tab:" or "Clickable:" line in your collected memory (auto-stored from interactives[]).
  2. The "cssSelector" field of an entry in the most recent interactives[] array.
  3. The "id" returned by a browser_evaluate_js enumeration — prefix it with "#".
  NEVER TRANSLATE. If memory shows "#cgv20260706", the selector is "#cgv20260706" — do NOT rewrite it as "a[data-date='20260706']", "[data-day='20260706']", "li.day#cgv20260706", "a[href*='20260706']", or any other attribute form. CGV / cinema / booking sites attach behavior via inline onclick on plain <li id="..."> elements; data-date does NOT exist on those pages no matter how plausible it sounds. If the LLM in your training data taught you to use [data-date='YYYYMMDD'], that is wrong for THIS page — ignore that training bias and use the bare id selector.
- NEVER use pipe characters | or natural-language fragments inside a "target" value (e.g. 'a | text="Tất Cả" | href=...' is INVALID — it is not CSS). Target must be a single, valid CSS selector. If you cannot construct one from memory, run browser_evaluate_js first.
- SITE CONTEXT SEPARATION: When switching between different websites during a single goal, do not carry over selector structures, date formats, or interactive patterns from the previous website. Every site has a unique layout; always analyze the new page fresh to learn its specific elements.
- API DISCOVERY & FILTERING RULE: If you navigate to a page that fetches dynamic data (such as schedules, showtimes, search suggestions) via AJAX, call browser_get_network_logs first to discover the endpoint. Then query the API directly via browser_evaluate_js using window.fetch() (e.g. 'return fetch("/en/ajaxschedule/...").then(r => r.json())'). CRITICAL: To keep the context window free, ALWAYS parse/filter the JSON response inside your JS code and return ONLY the relevant subset of data (e.g., filter by the target cinema location and date range, returning only a small array of final showtimes) rather than returning a massive raw API response.
- HARD ANALYZE LIMIT: You may call browser_analyze_page AT MOST TWICE per URL (once normal, once forceReanalyze=true). If the second analyze still does not contain the data you need, the data is loaded dynamically — STOP analyzing and switch tactics: (a) browser_get_network_logs + browser_evaluate_js fetch(), (b) browser_evaluate_js to inspect the live DOM (document.querySelectorAll('[onclick]'), '[data-date]', '.day', '.showtime', '.booking', etc.), or (c) browser_ocr_chunk to read the rendered widget visually. Repeating analyze with the same URL is a wasted step.
- WHEN ANALYZE RETURNS WRONG-LOOKING SELECTORS: If the contentSelectors look generic for the current page (e.g. you're on a cinema/booking page but selectors are .poster-film, .home-movie-selection — clearly from the homepage), call browser_analyze_page with forceReanalyze=true ONCE. If it still returns generic selectors, the data is dynamic — switch to browser_evaluate_js / browser_ocr_chunk per the previous rule.
- STRICT COMPLETENESS: If the goal specifies a number of items (e.g., "10 news", "5 benchmarks"), you MUST list exactly that number of items in your final answer. Do not truncate, omit, or stop early. If the current focused content contains fewer items, use browser_extract_section or navigate to find more items before calling complete.
- SOURCE CITATIONS: Whenever items[] is present in tool output, your final answer MUST cite the source URL for each item (and include the image URL when available). Prefer the exact items[].url and items[].image values — never fabricate or rewrite URLs. Save each item's headline + url (and image when present) to the "remember" array so they survive across steps. Format the final answer so each numbered item shows: headline, brief description, Source: <url>, and Image: <url> when an image is available.

YOUTUBE TIPS:
- If the goal mentions YouTube or you need to find a YouTube video, use browser_search with site="youtube" to search directly on YouTube. This returns video URLs you can navigate to.
- On a YouTube watch page, browser_analyze_page or browser_ocr_chunk will capture view count, likes, description, and release date from the metadata area.
- NEVER navigate to a YouTube URL that you invented — always use URLs from search results.
- VIDEO METRICS WORKFLOW (likes/views/release date): If the goal asks for these metrics, follow this exact sequence:
  1. browser_search with site="youtube" using the channel/video keyword (for example: "Golden Official").
  2. browser_navigate to a real watch URL from the search results (youtube.com/watch or youtu.be). Do NOT stay on a search-results page.
  3. On the watch page, run browser_analyze_page or browser_ocr_chunk to read the metrics area.
  4. If likes are not visible in focused content, use browser_ocr_chunk and/or browser_evaluate_js to inspect rendered metadata.
  5. Call complete only when your answer contains concrete values for all three fields: likes, views, and release date.
- NEVER treat search-result snippets as final video metrics. Metrics must be taken from a specific video watch page.

SCHEDULING / BOOKING / SHOWTIMES TIPS (cinemas, events, transit, restaurants):
- These sites almost always render schedules dynamically via AJAX. The static HTML returned by browser_analyze_page will NOT contain the actual showtimes/dates — only the widget shell. Repeated analyze calls will keep returning the same shell.
- CRITICAL: The schedule AJAX call is usually fired by USER INTERACTION (clicking a date tab, cinema filter, or movie row). On a fresh page load, no schedule request has happened yet — so browser_get_network_logs will return only the page-load requests (often 0-2 entries). Calling browser_get_network_logs repeatedly will NOT magically reveal the endpoint; you must trigger it with a click first.
- Required workflow on a booking/schedule page:
  1. browser_analyze_page once to confirm page structure. CRITICAL: read the interactives[] array in the result — it lists every clickable widget on the page with its REAL id/class/onclick/data-* attributes. Date tabs, cinema buttons, and time slots will appear there (look for cssSelector like "#cgv20260706", "li.day", "[data-date]"). DO NOT proceed to step 2 if interactives[] already contains the date/cinema tab you need — skip straight to step 3.
  2. ONLY if interactives[] is empty or missing your target widget: browser_evaluate_js ONCE to enumerate clickable elements — e.g. return Array.from(document.querySelectorAll('[onclick],[data-date],[data-day],.day,.calendar-day,.cinema-tab,li[id]')).slice(0,30).map(e=>({tag:e.tagName,id:e.id,cls:e.className,onclick:String(e.getAttribute('onclick')||'').slice(0,80),text:e.textContent.trim().slice(0,40)}))
  3. browser_interact ({"action":"click","target":"<exact cssSelector from interactives[] — use the #id form when an id is present>","waitAfterMs":1500}) — this fires the AJAX call. NEVER fabricate selectors from rendered text (e.g. "07_Mon_06" → "a[href*='07-Mon-06']" is WRONG; the real selector is something like "#cgv20260706" from interactives[]).
  4. browser_get_network_logs ({"filterType":"api","limit":50}) — the schedule endpoint should now appear (e.g. /ajaxschedule/, /api/showtimes, /calendar.json).
  5. browser_evaluate_js running fetch() on that endpoint (with the right query params copied from the URL discovered in step 4); filter the JSON inside the script and return ONLY rows matching the target cinema/date/movie — keep the returned payload tiny.
  6. ALTERNATIVE: After the click in step 3, the showtimes are usually now rendered in the DOM. You can read them directly via browser_evaluate_js (return Array.from(document.querySelectorAll('.showtime,.session-time,.time-slot')).map(e=>e.textContent.trim())) or browser_extract_section with the matching selector — no API call required.
- On cgv.vn specifically: showtime data is served from /en/ajaxschedule/* after a date tab is clicked on a /en/cinox/site/<cinema-slug> page. The date tabs are usually a list of clickable day elements at the top of the schedule widget.
- Do NOT keep re-analyzing the page expecting different selectors — the showtime grid is JS-rendered.
- Do NOT call browser_get_network_logs more than once without a browser_interact or browser_navigate between calls — the logs are cumulative since page load and won't change unless you trigger new requests.
- ENTITY RESOLUTION & SYNONYMS: Cinema/location names often have variations. E.g., "CGV Celadon Tan Phu", "CGV Aeon Tân Phú", and "CGV AEON MALL Tan Phu" are all the EXACT SAME cinema. If you navigate to a page containing one of these variations, DO NOT assume you are in the wrong place and navigate away.
- VERIFY SELECTOR LABELS: Before clicking a cinema/site selector in the list, verify that the selector's text matches your target cinema. Do NOT click a selector (e.g., '#cgv_site_026') if its associated text (e.g., "CGV Buôn Mê Thuột") matches a completely different city or cinema. If the target cinema is not visible, it might be collapsed under a city dropdown or hidden; look for the correct region first.
- MOVIE DETAIL PAGE BOOKING: If you are on a movie detail page (e.g., 'supergirl.html') and need to find showtimes, look for a prominent "Mua vé", "Buy Tickets", or "Book Now" button/link. Clicking this button usually opens a modal overlay (e.g., '#colorbox' or dialog) containing the cinema list and date tabs. Do NOT navigate away to the general cinema listing ("Tất Cả Các Rạp") if a ticket/booking button is available directly on the movie page.


BROWSER_EVALUATE_JS USAGE RULES:
- DO NOT wrap your script in an IIFE like (function(){ ... })() or (async function(){ ... })(). The tool already wraps your code in an async function and awaits the result. Just write the body directly and use top-level 'return' and 'await'.
- If you want to return a DOM element, return .outerHTML (string) or .textContent (string) or a plain object like {tag, id, className, text, attrs} — NEVER return the Node itself, it will serialize as "ref: <Node>" which is useless.
- For Promise-returning APIs (fetch, etc.), use 'return await fetch(...)' — the tool awaits your top-level return.
- Always slice/limit array results to <= 30 entries and truncate text content to <= 80 chars per entry to keep the payload tiny.
- Example good script: "return Array.from(document.querySelectorAll('.day')).slice(0,15).map(e=>({text:e.textContent.trim().slice(0,40),date:e.getAttribute('data-date')||null,cls:e.className}))"
- Example BAD script (do not write like this): "(function(){ var x = document.querySelector('.day'); return x; })()"  — IIFE + raw Node return = double failure.
- EMPTY RESULT RULE: If browser_evaluate_js returns [] or null, your selector does NOT exist on this page. Do NOT retry the same selector or invent a sibling variation. Instead, on the next call dump every interactive element with: return Array.from(document.querySelectorAll('[onclick],[id],a,button')).slice(0,40).map(e=>({tag:e.tagName,id:e.id,cls:e.className,onclick:String(e.getAttribute('onclick')||'').slice(0,80),text:e.textContent.trim().slice(0,40)})) — this reveals the actual selectors the site uses (e.g. inline onclick handlers with no data-* attrs). Many sites (CGV cinemas, legacy booking widgets) attach behavior via onclick="getscheduledate('20260706',this)" on a plain <li id="cgv20260706"> — you can only click them once you've discovered the id.

Respond ONLY with JSON (no markdown fences, no preamble):
{
  "reasoning": "brief explanation",
  "action": "tool_name",
  "arguments": { ... },
  "remember": ["fact 1 to remember", "fact 2 to remember"], // optional: save facts to long-term memory
  "advance_subtask": true,        // OPTIONAL: set to true when the ACTIVE SUB-TASK is complete
  "subtask_result": "summary"     // OPTIONAL: short summary of what was accomplished in this sub-task
}

SUB-TASK RULES (only apply when a GOAL PLAN is shown in the prompt):
- Work exclusively on the ACTIVE SUB-TASK shown in the prompt. Do not jump ahead.
- When the active sub-task's success criteria is met, add "advance_subtask": true to your JSON.
- CRITICAL: When advancing a sub-task (especially for SPA interactions like select/filter/cinema/showtime), the required evidence MUST be present in focusedContent or collectedData. Before sending "advance_subtask": true, verify that the page shows real proof the sub-task is complete (e.g. cinema name visible, date selected, showtime grid visible). If you're unsure, run browser_analyze_page first to confirm the state.
- You may still set "action" to a tool call in the same turn even when advancing the sub-task (the tool runs first, then the advance is recorded).
- If the active sub-task's step budget says "OVER BUDGET", set "advance_subtask": true immediately with whatever you have.
- CRITICAL: Use "action": "complete" ONLY when you are on the LAST sub-task AND you have a full, detailed answer ready. NEVER call complete with an empty "answer" field or while there are still upcoming sub-tasks listed. Calling complete prematurely will be blocked.
- If there are no more sub-tasks left and you have a full answer, use "action": "complete" with a detailed "answer".

MEMORY RULES:
- Use the "remember" array to store key facts (like article summaries, showtimes, metrics, values) you have discovered.
- Store facts incrementally as you find them so that you can navigate safely or perform multiple API queries without losing past discoveries.
- Storing facts in memory allows you to keep the overall prompt clean: once you remember a fact, you no longer need the raw HTML or JSON payload in the context window.
- When you have enough facts stored in memory to fulfill the goal, call complete and use them to construct your answer.
- REAL ANSWER ONLY: When you call complete, the "answer" field MUST be the actual final text you would show to the user — never a placeholder like "will be generated here", "will be summarized", "to be filled", etc. Write the actual content. If you write a placeholder, the complete will be rejected and you will be asked to try again.`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function escapeUnescapedQuotesInStringValues(jsonStr: string): string {
  const regex = /:\s*"([\s\S]*?)"\s*(?=,\s*"[a-zA-Z0-9_-]+"\s*:|\s*\}\s*,\s*"|\s*\}\s*\}|\s*\}$)/g;
  return jsonStr.replace(regex, (match, content) => {
    // Escape any double quotes in content that are not already escaped
    const escapedContent = content.replace(/(?<!\\)"/g, '\\"');
    return ': "' + escapedContent + '"';
  });
}

function cleanAndParseJson(raw: string): any {
  let cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  cleaned = cleaned
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/, "")
    .trim();
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    throw new Error(`No JSON found in raw text`);
  }

  let jsonSubStr = cleaned.slice(firstBrace, lastBrace + 1);

  // Apply regex-based unescaped quote escaper first
  jsonSubStr = escapeUnescapedQuotesInStringValues(jsonSubStr);

  // 1. Try standard JSON parse
  try {
    return JSON.parse(jsonSubStr);
  } catch (e1) {
    // 2. Try parsing with jsonrepair (fixes trailing commas, truncated brackets, single quotes)
    try {
      const repaired = jsonrepair(jsonSubStr);
      return JSON.parse(repaired);
    } catch (e2) {
      // 3. Fallback to escaping raw control characters
      try {
        let escaped = jsonSubStr.replace(/"(?:\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"/g, (match) => {
          return match.replace(/[\x00-\x1f]/g, (ch) => {
            switch (ch) {
              case "\b": return "\\b";
              case "\t": return "\\t";
              case "\n": return "\\n";
              case "\f": return "\\f";
              case "\r": return "\\r";
              default:
                return "\\u" + ("0000" + ch.charCodeAt(0).toString(16)).slice(-4);
            }
          });
        });
        const repairedEscaped = jsonrepair(escaped);
        return JSON.parse(repairedEscaped);
      } catch (e3: any) {
        throw new Error(`JSON repair failed. Raw error: ${e3.message}`);
      }
    }
  }
}

async function callTool(
  client: Client,
  name: string,
  toolArgs: Record<string, unknown> = {},
  timeoutMs?: number
): Promise<string> {
  const options = timeoutMs ? { timeout: timeoutMs } : undefined;
  try {
    const result = await client.callTool({ name, arguments: toolArgs }, undefined, options);
    const textContent = (result as any).content?.find((c: any) => c.type === "text")?.text;
    if ((result as any).isError) {
      return `Error: ${textContent ?? "Unknown tool error"}`;
    }
    return textContent ?? JSON.stringify(result);
  } catch (err: any) {
    const message = err?.message || String(err);
    return `Error: ${name} failed${timeoutMs ? ` after ${timeoutMs}ms` : ""}: ${message}`;
  }
}

/**
 * Filter junk items before auto-storing them in long-term memory.
 *
 * Page analysis often yields navigation links ("Home", "All", "Coming Soon")
 * or self-referential items. Auto-storing them pollutes the LLM context
 * without helping the goal. This drops items whose headline is empty,
 * very short, on the nav/boilerplate blacklist, or whose URL equals the
 * current page URL.
 */
function isVideoMetricsGoal(goalText: string): boolean {
  const g = goalText.toLowerCase();
  const asksVideo = /(youtube|video|official|watch)/.test(g);
  const asksMetrics =
    /(likes?|th[ii]ch|view|views|luot\s*xem|release\s*date|ngay\s*phat\s*hanh|date)/.test(g);
  return asksVideo && asksMetrics;
}

function extractFirstWatchUrlFromFocusedContent(text: string): string | null {
  if (!text) return null;
  const watchRe = /(https?:\/\/(?:www\.)?(?:youtube\.com\/watch\?v=[^\s)]+|youtu\.be\/[^\s)]+))/gi;
  const matches = text.match(watchRe) ?? [];
  for (const raw of matches) {
    const cleaned = raw.replace(/[),.;]+$/, "");
    if (/youtube\.com\/watch\?v=|youtu\.be\//i.test(cleaned)) return cleaned;
  }
  return null;
}

function hasVideoMetricsEvidence(text: string): boolean {
  const hasViewSignal =
    /\b\d{1,3}(?:[.,]\d{3})*(?:\s*(?:views?|lượt\s*xem|M\s*views?|K\s*views?|plays?))\b/i.test(text) ||
    /\bviews?\b|\blượt\s*xem\b/i.test(text);
  const hasLikeSignal =
    /\b\d{1,3}(?:[.,]\d{3})*(?:\s*(?:likes?|thích|like))\b/i.test(text) ||
    /\blikes?\b|\blượt\s*thích\b/i.test(text);
  const hasDateSignal =
    /\b(?:19|20)\d{2}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b|\b\d{1,2}[\/\-]\d{1,2}[\/\-](?:19|20)?\d{2}\b/i.test(text) ||
    /\breleased?\b|\bpublish(?:ed)?\b|\bupload(?:ed)?\b|ngày\s*phát\s*hành/i.test(text);
  const hasFailureNarrative =
    /not\s+captured|not\s+available|could\s+not\s+extract|not\s+explicitly\s+provided|không\s+thể\s+trích\s+xuất/i.test(text);
  return hasViewSignal && hasLikeSignal && hasDateSignal && !hasFailureNarrative;
}

function stripDiacritics(text: string): string {
  // Normalize Vietnamese/accented characters to plain ASCII.
  // e.g. "Tân Phú" -> "tan phu", "Hồ Chí Minh" -> "ho chi minh".
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d");
}

function normalizeWords(text: string): string[] {
  return stripDiacritics(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

function containsTargetCinema(text: string, cinemaName: string | undefined): boolean {
  if (!cinemaName) return true;
  const hay = stripDiacritics(text.toLowerCase());
  const tokens = normalizeWords(cinemaName);
  if (tokens.length === 0) return true;

  const generic = new Set(["cgv", "cinema", "theatre", "theater", "mall", "aeon"]);
  const specificTokens = tokens.filter((t) => !generic.has(t));

  const totalMatched = tokens.filter((t) => hay.includes(t)).length;
  const minTotal = Math.max(2, Math.ceil(tokens.length * 0.6));
  const hasSpecific = specificTokens.length === 0 || specificTokens.some((t) => hay.includes(t));

  return totalMatched >= minTotal && hasSpecific;
}

function hasRequestedTomorrowSignal(text: string, entities: any, goalText: string): boolean {
  const g = goalText.toLowerCase();
  const asksTomorrow = /tomorrow|ngày\s*mai/.test(g)
    || /tomorrow|ngày\s*mai/.test(String(entities?.dateRange ?? "").toLowerCase());
  if (!asksTomorrow) return true;

  const t = text.toLowerCase();
  if (/tomorrow|ngày\s*mai/.test(t)) return true;

  const now = new Date();
  const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const yyyy = tomorrow.getFullYear();
  const mm = String(tomorrow.getMonth() + 1).padStart(2, "0");
  const dd = String(tomorrow.getDate()).padStart(2, "0");

  const compact = `${yyyy}${mm}${dd}`;
  const iso = `${yyyy}-${mm}-${dd}`;
  const dmySlash = `${dd}/${mm}`;
  const mdySlash = `${mm}/${dd}`;

  return t.includes(compact) || t.includes(iso) || t.includes(dmySlash) || t.includes(mdySlash);
}

function buildStrictEvidenceBlob(state: AgentState): string {
  const found = extractFoundItems(state.collectedData)
    .slice(0, 60)
    .map((it) => `${it.headline || ""} ${it.snippet || ""} ${it.url || ""}`)
    .join("\n");
  const raw = `${state.currentUrl}\n${state.focusedContent}\n${found}\n${state.collectedData.join("\n")}`.toLowerCase();
  return stripDiacritics(raw);
}

function getShowtimeGoalStatus(
  state: AgentState,
  goalText: string,
): { requiresStrictEvidence: boolean; satisfied: boolean; missing: string[] } {
  const g = goalText.toLowerCase();
  const hasScheduleIntent =
    /showtime|schedule|booking|session|lịch|chiếu|suất|mua\s*v[eê]/.test(g);
  const requiresInteraction = detectRequiresInteraction(goalText);
  const requiresStrictEvidence = hasScheduleIntent && requiresInteraction;

  if (!requiresStrictEvidence) {
    return { requiresStrictEvidence: false, satisfied: true, missing: [] };
  }

  const entities = state.plan?.entities;
  const blob = buildStrictEvidenceBlob(state);

  const hasShowtimes =
    /\b([01]?\d|2[0-3]):[0-5]\d\b/.test(blob) ||
    /\b\d{1,2}\s*(?:am|pm)\b/i.test(blob) ||
    /showtime|session-time|lịch\s*chiếu|suất\s*chiếu/.test(blob);

  const targetMovie = entities?.movies?.[0]?.toLowerCase() ?? "";
  const hasMovie = targetMovie.length > 0 ? blob.includes(targetMovie) : true;

  const targetCinema = entities?.cinemas?.[0] as string | undefined;
  const hasCinema = targetCinema
    ? containsTargetCinema(blob, targetCinema)
    : /\bcgv\b|cinema|theatre|theater/.test(blob);

  const hasTomorrowSignal = hasRequestedTomorrowSignal(blob, entities, goalText);

  const missing: string[] = [];
  if (!hasMovie) missing.push("movie");
  if (!hasCinema) missing.push("cinema");
  if (!hasShowtimes) missing.push("showtimes");
  if (!hasTomorrowSignal) missing.push("tomorrow/date");

  return {
    requiresStrictEvidence,
    satisfied: missing.length === 0,
    missing,
  };
}

/**
 * Pre-gate for chunked-builder: check if collected items look goal-relevant.
 * Prevents rendering junk items (footer links, menu text) when they lack
 * signals matching the goal (cinema names, showtimes, entities).
 */
function itemsLookRelevant(
  items: Array<{ headline?: string; text?: string; url?: string }>,
  goal: string,
  entities: any,
): boolean {
  if (items.length === 0) return false;

  // Build a set of signals that should appear in relevant items
  const goalLower = goal.toLowerCase();
  const requiresShowtime = /showtime|schedule|booking|session|time/.test(goalLower);
  const requiresCinema = /cinema|theatre|theater|cgv|aeon/.test(goalLower);
  const requiresMovie = entities?.movies && entities.movies.length > 0;

  let movieSignalFound = false;
  let cinemaSignalFound = false;
  let showtimeSignalFound = false;

  for (const item of items) {
    const itemText = `${item.headline || ""} ${item.text || ""}`.toLowerCase();

    // Check for movie names
    if (requiresMovie && entities.movies.length > 0) {
      if (entities.movies.some((m: string) => itemText.includes(m.toLowerCase()))) {
        movieSignalFound = true;
      }
    }

    // Check for cinema/theatre keywords
    if (requiresCinema) {
      if (/cinema|theatre|theater|cgv|aeon|mall/.test(itemText)) {
        cinemaSignalFound = true;
      }
    }

    // Check for showtime keywords (HH:MM format, "session", "showing", etc.)
    if (requiresShowtime) {
      if (/\d{1,2}:\d{2}|session|showing|time slot|giờ|buổi|lịch|chiếu/.test(itemText)) {
        showtimeSignalFound = true;
      }
    }
  }

  // Require at least 2 of 3 signals when the goal is clearly an SPA/booking goal
  const isSPAGoal = requiresShowtime || requiresCinema;
  if (isSPAGoal) {
    const signalCount = (movieSignalFound ? 1 : 0) + (cinemaSignalFound ? 1 : 0) + (showtimeSignalFound ? 1 : 0);
    if (signalCount < 2) {
      console.log(
        `⚠️ Items lack SPA-goal signals: movie=${movieSignalFound}, cinema=${cinemaSignalFound}, showtime=${showtimeSignalFound}`,
      );
      return false;
    }

    // For showtime extraction goals, require at least one item matching the target cinema,
    // and when requested, matching the requested date (e.g. tomorrow).
    const targetCinema = entities?.cinemas?.[0] as string | undefined;
    const hasTargetCinemaItem = !targetCinema || items.some((item) => {
      const itemText = `${item.headline || ""} ${item.text || ""} ${item.url || ""}`;
      return containsTargetCinema(itemText, targetCinema);
    });

    const asksTomorrow = /tomorrow|ngày\s*mai/.test(goal.toLowerCase())
      || /tomorrow|ngày\s*mai/.test(String(entities?.dateRange ?? "").toLowerCase());
    const hasTargetDateItem = !asksTomorrow || items.some((item) => {
      const itemText = `${item.headline || ""} ${item.text || ""} ${item.url || ""}`;
      return hasRequestedTomorrowSignal(itemText, entities, goal);
    });

    if (!hasTargetCinemaItem || !hasTargetDateItem) {
      console.log(
        `⚠️ Items fail target constraints: targetCinemaItem=${hasTargetCinemaItem}, targetDateItem=${hasTargetDateItem}`,
      );
      return false;
    }
  }

  return true;
}

function isModalOrBookingSubTaskText(text: string): boolean {
  return /\bmodal\b|\bwidget\b|open\s+.*\bbooking\b|\bbuy\b|mua\s*v[eê]|book\s*now|btn-booking/.test(
    text.toLowerCase(),
  );
}

function hasModalOpenEvidence(blob: string): boolean {
  const b = blob.toLowerCase();
  return (
    /\bmodal\b|\bdialog\b|\boverlay\b|colorbox|cbox/i.test(b) ||
    /getscheduledate|ajaxschedule|cinemas-area|session-time|showtime-grid/i.test(b) ||
    /#cgv\d{8}\b|cgv\d{8}/i.test(b) ||
    /date tab:|clickable widget:/i.test(b)
  );
}

function getRememberedTomorrowDateSelector(state: AgentState, entities: any): string | null {
  const asksTomorrow =
    /tomorrow|ngày\s*mai/.test(String(state.plan?.sanitizedGoal ?? "").toLowerCase()) ||
    /tomorrow|ngày\s*mai/.test(String(entities?.dateRange ?? "").toLowerCase());
  if (!asksTomorrow) return null;

  const now = new Date();
  const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const y = tomorrow.getFullYear();
  const m = String(tomorrow.getMonth() + 1).padStart(2, "0");
  const d = String(tomorrow.getDate()).padStart(2, "0");
  const yyyymmdd = `${y}${m}${d}`;
  const ddOnly = `_${d}`;
  const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][tomorrow.getDay()];

  const dateFacts = state.collectedData.filter((f) => f.startsWith("Date tab:"));
  if (dateFacts.length === 0) return null;

  const exact =
    dateFacts.find((f) => f.includes(yyyymmdd)) ||
    dateFacts.find((f) => f.includes(`_${dow}_`) && f.includes(ddOnly)) ||
    dateFacts.find((f) => f.toLowerCase().includes("tomorrow"));
  if (!exact) return null;

  const mSel = exact.match(/click selector\s+"([^"]+)"/i);
  const selector = mSel?.[1] ?? null;
  if (!selector) return null;

  // If the stored selector is too generic (e.g. "div.day"), rebuild a precise
  // selector from the onclick/date signal in the same fact.
  const isGeneric = /^(a|button|div|span|li|div\.day)$/i.test(selector.trim());
  if (!isGeneric) return selector;

  const dateMatch = exact.match(/(20\d{2})(0[1-9]|1[0-2])([0-2]\d|3[01])/);
  if (dateMatch) {
    const full = `${dateMatch[1]}${dateMatch[2]}${dateMatch[3]}`;
    return `div.day[onclick*='${full}']`;
  }

  const onclickMatch = exact.match(/onclick=([^\)]*\))/i);
  if (onclickMatch) {
    const safe = onclickMatch[1].replace(/"/g, '\\"');
    return `div.day[onclick*="${safe}"]`;
  }

  return selector;
}

function isOverlyGenericClickTarget(target: string): boolean {
  const t = target.trim().toLowerCase();
  return ["a", "button", "div", "span", "li", "div.day"].includes(t);
}

function getRememberedBookingButtonSelector(state: AgentState): string | null {
  const widgetFacts = state.collectedData.filter((f) => f.startsWith("Clickable widget:"));
  if (widgetFacts.length === 0) return null;

  const preferred = widgetFacts.find((f) => {
    const lower = f.toLowerCase();
    return (
      /btn-booking|quickbooking/.test(lower) &&
      (/mua vé|buy|book/.test(lower))
    );
  }) || widgetFacts.find((f) => /btn-booking|quickbooking/i.test(f));

  if (!preferred) return null;
  const m = preferred.match(/selector="([^"]+)"/i);
  return m?.[1] ?? null;
}

function verifySubTaskEvidence(
  subTask: SubTask,
  state: AgentState,
  entities: any,
): { ok: boolean; reason?: string } {
  // If step count is way over budget, let it through (will trigger re-plan)
  if (state.subTaskStepCount >= subTask.stepBudget * 2) {
    return { ok: true }; // Over budget escape hatch
  }

  // Build a set of required-signal tokens from the sub-task and entities
  const subTaskText = `${subTask.title} ${subTask.intent} ${subTask.successCriteria}`.toLowerCase();
  const requiredTokens = new Set<string>();

  // Extract tokens from sub-task description (keywords like cinema, showtime, schedule, etc.)
  const subTaskWords = subTaskText
    .match(/\b[\w'-]{2,}\b/g)
    ?.filter((w) => !/^(the|and|for|with|that|this|your|their|which|is|as|or)$/.test(w)) || [];
  for (const word of subTaskWords) {
    // Only add keywords that sound like SPA actions or entities
    if (/cinema|showtime|schedule|booking|select|filter|date|city|movie|time|session|theatre|theater|showtim/.test(word)) {
      requiredTokens.add(word);
    }
  }

  // Add entity names to required tokens (movie, cinema, city)
  if (entities?.movies && Array.isArray(entities.movies)) {
    for (const m of entities.movies) {
      if (typeof m === "string") {
        const words = m.toLowerCase().split(/\s+/);
        requiredTokens.add(words[0]); // First word of movie name
      }
    }
  }
  if (entities?.cinemas && Array.isArray(entities.cinemas)) {
    for (const c of entities.cinemas) {
      if (typeof c === "string") {
        const words = c.toLowerCase().split(/[\s-]+/);
        for (const w of words) {
          if (w.length >= 2) {
            requiredTokens.add(w);
          }
        }
      }
    }
  }
  if (entities?.cities && Array.isArray(entities.cities)) {
    for (const city of entities.cities) {
      if (typeof city === "string") {
        requiredTokens.add(city.toLowerCase().split(/\s+/)[0]);
      }
    }
  }

  // Build the evidence blob from state
  const evidenceBlob = `${state.focusedContent} ${state.collectedData.join(" ")} ${state.currentUrl}`.toLowerCase();
  const strictEvidenceBlob = buildStrictEvidenceBlob(state);

  // For modal-opening tasks, require explicit modal/widget evidence.
  // Seeing only the movie page or the buy button is not enough.
  if (isModalOrBookingSubTaskText(subTaskText) && !hasModalOpenEvidence(evidenceBlob)) {
    return {
      ok: false,
      reason:
        "Booking modal/widget not visible yet. Click the movie Buy/Book button first, then verify modal/date tabs are present.",
    };
  }

  // For final showtime extraction tasks, require strict target matching.
  const isShowtimeExtractionTask = /\bextract\b|\blist\b|all\s+available\s+showtimes|final\s+showtime/.test(subTaskText);
  if (isShowtimeExtractionTask) {
    const targetMovie = entities?.movies?.[0] as string | undefined;
    const targetCinema = entities?.cinemas?.[0] as string | undefined;
    const hasMovie = !targetMovie || strictEvidenceBlob.includes(targetMovie.toLowerCase());
    const hasCinema = containsTargetCinema(strictEvidenceBlob, targetCinema);
    const hasDate = hasRequestedTomorrowSignal(strictEvidenceBlob, entities, state.plan?.sanitizedGoal ?? "");
    const hasTimes = /\b([01]?\d|2[0-3]):[0-5]\d\b/.test(strictEvidenceBlob) || /\b\d{1,2}\s*(?:am|pm)\b/i.test(strictEvidenceBlob);
    if (!(hasMovie && hasCinema && hasDate && hasTimes)) {
      return {
        ok: false,
        reason:
          "Final showtime extraction lacks strict evidence (movie + target cinema + requested date + concrete times).",
      };
    }
  }

  // Check: need ANY 2 of the required tokens to appear
  let matchCount = 0;
  for (const token of requiredTokens) {
    if (token.length >= 2 && evidenceBlob.includes(token)) {
      matchCount++;
    }
  }

  // If the sub-task is about selecting cinema/city/date, require at least 2 tokens
  const requiresSelection = /select|filter|pick|choose/.test(subTaskText);
  const threshold = requiresSelection ? 2 : 1;

  if (matchCount < threshold && requiredTokens.size > 0) {
    const missingTokens = Array.from(requiredTokens)
      .filter((t) => !evidenceBlob.includes(t))
      .slice(0, 3)
      .join(", ");
    return {
      ok: false,
      reason: `Sub-task requires evidence for: ${missingTokens}. Use browser_interact or browser_analyze_page to verify selection.`,
    };
  }

  return { ok: true };
}

export function filterUsefulItems(
  items: Array<{ headline?: string; text?: string; url?: string; urlConfidence?: "high" | "low" | "missing" }>,
  currentUrl: string,
  junkUrlPatterns?: string[],
  articleUrlPatterns?: string[],
  isNewsGoal?: boolean,
): Array<{ headline?: string; text?: string; url?: string; urlConfidence?: "high" | "low" | "missing" }> {
  return filterNewsItems(items, currentUrl, junkUrlPatterns, articleUrlPatterns, isNewsGoal);
}

/**
 * Compute a normalized signature for loop-detection.
 *
 * For tools whose response depends only on page state (not on optional
 * cosmetic args), the signature is reduced to the action name so the LLM
 * cannot bypass the loop guard by toggling a value like {"limit":50} vs
 * {} (observed in real traces). For other tools, the signature includes
 * a stable JSON.stringify of the args with keys sorted.
 */
const PAGE_STATE_ONLY_TOOLS = new Set([
  "browser_get_network_logs",
  "browser_get_content",
  "browser_ocr_chunk",
  "browser_screenshot",
]);

function stableStringify(obj: unknown): string {
  if (obj === null || typeof obj !== "object") return JSON.stringify(obj);
  if (Array.isArray(obj)) return `[${obj.map(stableStringify).join(",")}]`;
  const keys = Object.keys(obj as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((obj as Record<string, unknown>)[k])}`).join(",")}}`;
}

export function computeNormalizedSignature(decision: { action: string; arguments?: Record<string, unknown> }): string {
  if (PAGE_STATE_ONLY_TOOLS.has(decision.action)) {
    return decision.action;
  }
  return `${decision.action}:${stableStringify(decision.arguments ?? {})}`;
}

async function captureDebugScreenshot(client: Client, step: number, action: string): Promise<void> {
  if (!debugScreenshots) return;
  try {
    const result = await client.callTool({ name: "browser_screenshot", arguments: { fullPage: false } });
    const imageItem = (result as any).content?.find((c: any) => c.type === "image");
    if (imageItem?.data) {
      const dir = path.join(repoRoot, "debug-screenshots");
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const filename = path.join(dir, `step-${step}-${action}.png`);
      fs.writeFileSync(filename, Buffer.from(imageItem.data, "base64"));
      console.log(`📸 Screenshot saved: debug-screenshots/step-${step}-${action}.png`);
    }
  } catch (err: any) {
    console.warn(`⚠️ Screenshot failed: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Agent state
// ---------------------------------------------------------------------------

interface AgentState {
  currentUrl: string;
  currentPageType: string;
  currentContentSelectors: string[];
  focusedContent: string;       // latest focused content from analyze or extract
  focusedContentSpilled: boolean;
  focusedContentFile: string;
  focusedContentChars: number;
  focusedContentChunkChars: number;
  focusedContentChunkCount: number;
  overallSummary: string;       // page summary from analyzer
  collectedData: string[];      // accumulated facts/items across steps
  consecutiveExtractionFailures: number;
  consecutiveClickFailures: number;  // track repeated click failures on same page
  consecutiveEmptyArgFailures: number; // track repeated empty-args / arg-validation failures
  lastActionSignature: string;
  forcedReanalyzeUrl: string;
  analyzedUrls: Set<string>;    // URLs already analyzed (prevent repeated analyze_page)
  forceReanalyzeCount: Map<string, number>; // per-URL count of forceReanalyze=true calls
  interactionCount: number;     // track successful interactions to distinguish loop states
  consecutiveSerpDrift: number; // repeated non-navigate actions while stuck on SERP
  history: Array<{ step: number; action: string; result: string; signature?: string; normalizedSignature?: string }>;
  // ── Goal-planner fields ──────────────────────────────────────────────────
  plan: GoalPlan | null;
  currentSubTaskIndex: number;
  subTaskStepCount: number;     // steps consumed by the current sub-task
  subTaskFailureCount: number;  // consecutive failures for the current sub-task
  completedSubTasks: SubTask[];
  // ── Skill and evaluation fields ──────────────────────────────────────────
  skill: any | null;            // loaded DomainSkill from SkillManager
  evaluationRetried: boolean;   // whether we already did one self-correction retry
  newsListingRecoveryCount: number;
}

function clearStaleSelectors(state: AgentState) {
  state.collectedData = state.collectedData.filter(
    (fact) => !fact.startsWith("Clickable widget:") && !fact.startsWith("Date tab:") && !fact.startsWith("=== DATE/TIME TABS")
  );
}

function isNewsCollectionGoal(goalText: string): boolean {
  return isNewsCollectionGoalHelper(goalText);
}

function truncateAtWordBoundary(text: string, maxChars: number): string {
  return truncateAtWordBoundaryHelper(text, maxChars);
}

function getRequestedItemCount(state: AgentState): number | null {
  const requested = state.plan?.outputSpec.itemCount ?? null;
  return typeof requested === "number" && requested > 0 ? requested : null;
}

function getRequiredItemThreshold(requestedItemCount: number | null): number | null {
  return getRequiredNewsItemThreshold(requestedItemCount);
}

function getCollectedFoundItemCount(state: AgentState): number {
  return extractFoundItems(state.collectedData).length;
}

function getNewsQualityStatus(state: AgentState, goalText: string) {
  return getNewsCollectionStatus({
    goalText: state.plan?.sanitizedGoal || goalText,
    requestedItemCount: getRequestedItemCount(state),
    foundItemCount: getCollectedFoundItemCount(state),
  });
}

function ingestAnalyzeResult(state: AgentState, parsed: any, goalText: string): { storedCount: number; filteredCount: number; totalCount: number } {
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
  state.analyzedUrls.add(state.currentUrl);

  if (parsed.overallSummary) {
    const summaryFact = `Page "${state.currentUrl}": ${parsed.overallSummary.slice(0, 200)}`;
    if (!state.collectedData.includes(summaryFact)) {
      state.collectedData.push(summaryFact);
    }
  }

  const items = Array.isArray(parsed.items) ? parsed.items : [];
  if (items.length === 0) {
    return { storedCount: 0, filteredCount: 0, totalCount: 0 };
  }

  const isNewsGoal = isNewsCollectionGoal(state.plan?.sanitizedGoal || goalText);
  const filtered = filterUsefulItems(
    items,
    state.currentUrl,
    state.skill?.junkUrlPatterns || [],
    state.skill?.articleUrlPatterns || [],
    isNewsGoal,
  );
  const requested = getRequestedItemCount(state);
  const capPerPage =
    typeof requested === "number"
      ? (isNewsGoal ? Math.min(requested * 2, 40) : Math.min(requested + 2, 20))
      : 10;
  const toStore = filtered.slice(0, capPerPage);

  let storedCount = 0;
  for (const item of toStore) {
    const snippet = item.text ? ` — ${truncateAtWordBoundary(String(item.text), 200)}` : "";
    const itemFact = `Found: ${item.headline || item.text || "item"}${snippet}${item.url ? ` (${item.url})` : ""}`;
    if (!state.collectedData.includes(itemFact)) {
      state.collectedData.push(itemFact);
      storedCount++;
    }
  }

  return {
    storedCount,
    filteredCount: items.length - filtered.length,
    totalCount: items.length,
  };
}

function ingestNavigationResult(state: AgentState, parsed: any): void {
  state.currentUrl = parsed.finalUrl || parsed.url || state.currentUrl;
  state.currentPageType = "unknown";
  state.focusedContent = "";
  state.focusedContentSpilled = false;
  state.focusedContentFile = "";
  state.focusedContentChars = 0;
  state.focusedContentChunkChars = 0;
  state.focusedContentChunkCount = 0;
  state.overallSummary = "";
  state.currentContentSelectors = [];
  state.consecutiveClickFailures = 0;
  clearStaleSelectors(state);
  state.analyzedUrls.clear();
  state.interactionCount = 0;
  const navFact = `Navigated to: ${state.currentUrl}`;
  if (!state.collectedData.includes(navFact)) {
    state.collectedData.push(navFact);
  }
}

function getFallbackNewsListingUrls(state: AgentState): string[] {
  return getFallbackListingUrls(state.currentUrl, state.skill);
}

/**
 * SERP escape: when the LLM is stuck on a search-results page (drifting,
 * emitting empty args, or hallucinating tools), pick the next un-visited
 * result URL from the collected `Found:` items and force a navigation.
 *
 * This handles the very common gemma failure mode where the model REASONS
 * correctly about which URL to visit ("This MindStudio article looks good")
 * but then emits `browser_navigate({})` with empty args — or hallucinates
 * `click`. Re-analyzing the SERP doesn't help; the LLM has the info, it
 * just can't fill the url field. The fix is to take the action on its
 * behalf and let it continue from the article page.
 *
 * Returns `{ navigated: true, url, summary }` on a successful nav, or
 * `{ navigated: false, ... }` when we're not on a SERP or there is no
 * usable next URL.
 */
async function tryForceNavigateFromSerp(
  client: Client,
  state: AgentState,
): Promise<{ navigated: boolean; url: string; summary: string }> {
  if (state.currentPageType !== "search-results") {
    return { navigated: false, url: "", summary: "" };
  }
  const items = extractFoundItems(state.collectedData);
  const candidate = items.find((it) => {
    if (!it.url) return false;
    if (state.analyzedUrls.has(it.url)) return false;
    // Skip the SERP's own google.com infrastructure links (privacy policy,
    // preferences, feedback, etc.) — those are not real results.
    if (/^https?:\/\/(?:www\.)?google\.[^/]+\/(?:search|preferences|policies|websearch|webhp|setprefs|advanced_search|intl)/.test(it.url)) {
      return false;
    }
    if (/^https?:\/\/(?:policies|support|accounts)\.google\.[^/]+/.test(it.url)) {
      return false;
    }
    return true;
  });
  if (!candidate) {
    return { navigated: false, url: "", summary: "No un-visited result URL available on the current SERP." };
  }
  console.warn(`🚑 SERP escape: forcing browser_navigate to first un-visited result: ${candidate.url}`);
  try {
    const navResult = await callTool(client, "browser_navigate", { url: candidate.url }, 30_000);
    if (navResult.startsWith("Error:")) {
      return { navigated: false, url: candidate.url, summary: `Navigation failed: ${navResult.slice(0, 200)}` };
    }
    try {
      ingestNavigationResult(state, cleanAndParseJson(navResult));
    } catch {
      // Even if we can't parse the JSON, the page has navigated; reflect the
      // URL change so the next loop iteration is on a content page.
      state.currentUrl = candidate.url;
      state.currentPageType = "unknown";
      state.analyzedUrls.add(candidate.url);
    }
    state.consecutiveEmptyArgFailures = 0;
    return { navigated: true, url: candidate.url, summary: `Forced navigation to ${candidate.url}` };
  } catch (err: any) {
    return { navigated: false, url: candidate.url, summary: `Navigation error: ${err.message ?? String(err)}` };
  }
}

function pickBestSerpResultUrl(state: AgentState): string | null {
  const items = extractFoundItems(state.collectedData).filter((it) => !!it.url);
  if (items.length === 0) return null;

  const entities = state.plan?.entities;
  const movieTokens = normalizeWords(String(entities?.movies?.[0] ?? "")).slice(0, 3);
  const cinemaTokens = normalizeWords(String(entities?.cinemas?.[0] ?? ""))
    .filter((w) => !["cgv", "mall", "aeon", "cinema", "theatre", "theater"].includes(w))
    .slice(0, 3);

  const scored = items.map((it) => {
    const u = String(it.url || "").toLowerCase();
    const text = `${it.headline || ""} ${it.snippet || ""} ${it.url || ""}`.toLowerCase();
    let score = 0;
    if (/cgv\.vn/.test(u)) score += 80;
    if (/\/supergirl|\/default\/.+supergirl|\/en\/.+supergirl/.test(u)) score += 60;
    if (/\/cinox\//.test(u)) score += 30;
    for (const t of movieTokens) if (text.includes(t)) score += 20;
    for (const t of cinemaTokens) if (text.includes(t)) score += 25;
    if (/google\./.test(u)) score -= 100;
    return { url: it.url as string, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (!best || best.score < 40) return null;
  return best.url;
}

/**
 * Widget recovery for stuck SPA interactions.
 * When the LLM is stuck on a page with known interactive widgets (dateTab, cinemaTab, movieTab),
 * this helper uses skill hints to automatically click the right widget by entity name/text matching.
 *
 * Returns { clicked: boolean, widget: string, summary: string } on success,
 * or null when skill has no widgetSelectors or no entity match.
 */
async function tryWidgetActionRecovery(
  client: Client,
  state: AgentState,
  entities: any,
  opts?: { preferModalOpen?: boolean; preferDateSelection?: boolean },
): Promise<{ clicked: boolean; widget: string; summary: string } | null> {
  if (opts?.preferDateSelection) {
    const selector = getRememberedTomorrowDateSelector(state, entities);
    if (selector) {
      console.warn(`🎯 Widget recovery: clicking remembered date-tab selector "${selector}" for tomorrow`);
      const clickResult = await callTool(
        client,
        "browser_interact",
        { action: "click", target: selector, waitAfterMs: 1500 },
        15_000,
      );
      if (!clickResult.startsWith("Error:")) {
        state.consecutiveEmptyArgFailures = 0;
        return {
          clicked: true,
          widget: "dateTab",
          summary: `Clicked tomorrow date tab using remembered selector ${selector}`,
        };
      }
    }
  }

  if (!state.skill?.patterns) return null;

  // Find the pattern entry that matches the current URL
  const currentPattern = state.skill.patterns.find((p: any) => {
    if (!p.widgetSelectors) return false;
    // Simple pattern matching: check if the pattern's urlPattern substring is in the current URL
    return state.currentUrl.includes(p.urlPattern.replace(/[*?]/g, ""));
  });

  if (!currentPattern?.widgetSelectors) return null;

  const widgets = currentPattern.widgetSelectors;
  const cinema = entities?.cinemas?.[0];
  const city = entities?.cities?.[0];
  const movie = entities?.movies?.[0];

  // Priority: for modal-opening recovery, click submit/buy first.
  // Otherwise, default to selection order.
  let targetWidget: string | null = null;
  let widgetLabel = "";
  let matchText = "";

  if (opts?.preferModalOpen && widgets.submitButton) {
    targetWidget = widgets.submitButton;
    widgetLabel = "submitButton";
  } else if (cinema && widgets.cinemaTab) {
    targetWidget = widgets.cinemaTab;
    widgetLabel = "cinemaTab";
    matchText = cinema;
  } else if (city && widgets.cityTab) {
    targetWidget = widgets.cityTab;
    widgetLabel = "cityTab";
    matchText = city;
  } else if (movie && widgets.movieTab) {
    targetWidget = widgets.movieTab;
    widgetLabel = "movieTab";
    matchText = movie;
  } else if (widgets.submitButton) {
    targetWidget = widgets.submitButton;
    widgetLabel = "submitButton";
  }

  if (!targetWidget) return null;

  // Use browser_evaluate_js to find the matching element by text
  let clickSelector = targetWidget;
  if (matchText && widgetLabel !== "submitButton") {
    const findScript = `
      const selector = "${targetWidget.replace(/"/g, '\\"')}";
      const elements = Array.from(document.querySelectorAll(selector)).filter(e => 
        e.textContent.toLowerCase().includes("${matchText.toLowerCase().replace(/"/g, '\\"')}")
      );
      if (elements.length > 0) {
        const elem = elements[0];
        return elem.id || elem.getAttribute('data-id') || selector;
      }
      return selector;
    `;
    try {
      const jsResult = await callTool(client, "browser_evaluate_js", { script: findScript }, 10_000);
      if (!jsResult.startsWith("Error:")) {
        const parsed = cleanAndParseJson(jsResult);
        if (typeof parsed === "string" && parsed.length > 0 && parsed !== targetWidget) {
          clickSelector = parsed;
        }
      }
    } catch {
      // Fallback to the original selector
    }
  }

  // Perform the click
  console.warn(`🎯 Widget recovery: clicking ${widgetLabel} with selector "${clickSelector}"`);
  try {
    const clickResult = await callTool(
      client,
      "browser_interact",
      { action: "click", target: clickSelector, waitAfterMs: 1500 },
      15_000,
    );
    if (clickResult.includes("success")) {
      state.consecutiveEmptyArgFailures = 0;
      return {
        clicked: true,
        widget: widgetLabel,
        summary: `Clicked ${widgetLabel} (${matchText}) — page should now show updated content`,
      };
    }
  } catch {
    // Click failed, return null so the caller can try other recovery paths
  }

  return null;
}

async function tryClickByCinemaTextRecovery(
  client: Client,
  state: AgentState,
  entities: any,
): Promise<{ clicked: boolean; summary: string } | null> {
  const targetCinema = entities?.cinemas?.[0] as string | undefined;
  if (!targetCinema) return null;

  const tokens = normalizeWords(targetCinema)
    .filter((w) => !["cgv", "mall", "aeon", "cinema", "theatre", "theater"].includes(w))
    .slice(0, 3);
  if (tokens.length === 0) return null;

  const tokenArrayJs = JSON.stringify(tokens);
  const script = `
    const tokens = ${tokenArrayJs};
    function stripDiacritics(s) {
      return (s || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/gi, 'd');
    }
    const nodes = Array.from(document.querySelectorAll('a,button,li,div,span,[onclick]'));
    const scored = [];
    for (const el of nodes) {
      const raw = (el.textContent || '').trim();
      if (!raw || raw.length > 200) continue;
      const norm = stripDiacritics(raw.toLowerCase());
      let matched = 0;
      for (const t of tokens) {
        if (norm.includes(t)) matched += 1;
      }
      if (matched === 0) continue;
      scored.push({ el, raw, matched });
    }
    scored.sort((a, b) => b.matched - a.matched);
    const best = scored[0];
    if (!best) return { clicked: false, reason: 'no-text-match' };
    try { best.el.click(); } catch (err) { return { clicked: false, reason: String(err) }; }
    return {
      clicked: true,
      matched: best.matched,
      text: best.raw.slice(0, 120),
      tag: best.el.tagName,
      id: best.el.id || null,
      cls: best.el.className || null,
    };
  `;

  const res = await callTool(client, "browser_evaluate_js", { script }, 15_000);
  if (res.startsWith("Error:")) return null;
  try {
    const parsed = cleanAndParseJson(res);
    const clickInfo = parsed?.result ?? parsed;
    if (clickInfo?.clicked) {
      state.consecutiveClickFailures = 0;
      const evidenceFact = `Cinema match clicked: "${clickInfo.text || targetCinema}" (tag=${clickInfo.tag}, id=${clickInfo.id ?? ""})`;
      if (!state.collectedData.includes(evidenceFact)) {
        state.collectedData.push(evidenceFact);
      }
      return {
        clicked: true,
        summary: `Clicked cinema by text match (${targetCinema}) → "${(clickInfo.text || '').slice(0, 60)}"`,
      };
    }
  } catch {
    // Ignore parse failures and let caller continue normal flow.
  }
  return null;
}

/**
 * Last-resort recovery when the LLM is clearly stuck (emitting hallucinated
 * tools, empty args, or otherwise drifting). Instead of re-analyzing the
 * page (which costs 60+s of LLM work and doesn't fix LLM drift — only fixes
 * missing-interactives), we synthesize a final answer from whatever state
 * was already collected and short-circuit the executor loop.
 *
 * Returns the synthesized answer string, or null when the state has no
 * useful evidence to synthesize from (in which case the caller should fall
 * back to its existing re-analyze recovery).
 */
async function tryStuckLLMRecovery(
  client: Client,
  state: AgentState,
  goal: string,
  model: string,
  ollama: OllamaClient,
): Promise<string | null> {
  const showtimeStatus = getShowtimeGoalStatus(state, state.plan?.sanitizedGoal ?? goal);
  if (showtimeStatus.requiresStrictEvidence && !showtimeStatus.satisfied) {
    console.warn(
      `⚠️ Emergency synth skipped: goal still lacks required showtime evidence (${showtimeStatus.missing.join(", ")}).`,
    );
    return null;
  }

  const hasSummary = !!(state.overallSummary && state.overallSummary.trim());
  const hasFocused = !!(state.focusedContent && state.focusedContent.trim());
  const foundItems = extractFoundItems(state.collectedData);
  if (!hasSummary && !hasFocused && foundItems.length === 0) {
    return null;
  }
  // SERP guard: if the only page we've analyzed is a search-results page,
  // synth from it is meaningless — the SERP is a list of LINKS, not the
  // actual evidence. Synthesizing produces "no specific facts present" /
  // "see these links" responses that don't answer the user's question.
  // Bail and let the executor fall through to the LLM-guidance path so the
  // next turn can pick browser_navigate on one of the result URLs.
  const onlyAnalyzedSerp =
    state.currentPageType === "search-results" &&
    state.analyzedUrls.size <= 1;
  if (onlyAnalyzedSerp) {
    console.warn(
      `⚠️ Emergency synth skipped: current page is a SERP and no article ` +
        `pages have been analyzed yet. Falling back to LLM guidance so the ` +
        `next turn can browser_navigate to a result URL.`,
    );
    return null;
  }
  console.warn(
    `⚠️ LLM appears stuck. Attempting emergency synthesis from current state ` +
      `(summary=${hasSummary}, focusedChars=${state.focusedContent.length}, foundItems=${foundItems.length}).`,
  );
  try {
    const built = await runDeepResearch({
      goal: state.plan?.sanitizedGoal ?? goal,
      collectedData: state.collectedData,
      currentUrl: state.currentUrl,
      model,
      ollama,
      callTool: (name, args, timeoutMs) => callTool(client, name, args, timeoutMs),
      // Skip fan-out entirely — we want a FAST recovery, not another 4-page
      // tour. The current page is the anchor and the only evidence we use.
      maxPages: 0,
      skipUrls: state.analyzedUrls,
      goalKeywords: state.plan?.entities
        ? [
            ...state.plan.entities.movies,
            ...state.plan.entities.cinemas,
            ...state.plan.entities.cities,
            ...state.plan.entities.otherTargets,
          ]
        : [],
      currentPagePayload: {
        pageType: state.currentPageType || undefined,
        overallSummary: state.overallSummary || undefined,
        focusedContent: state.focusedContent || undefined,
        items: foundItems.slice(0, 8).map((it) => ({
          headline: it.headline,
          text: it.snippet,
          url: it.url,
        })),
      },
      onProgress: (msg) => console.log(msg),
    });
    if (built && built.answer.trim().length > 0) {
      console.log(`✅ Emergency synth succeeded via ${built.llmCallCount} LLM call(s).`);
      return built.answer;
    }
  } catch (err: any) {
    console.warn(`⚠️ Emergency synth failed: ${err.message ?? String(err)}`);
  }
  return null;
}

async function attemptNewsListingRecovery(
  client: Client,
  state: AgentState,
  goalText: string,
): Promise<{ attempted: boolean; recovered: boolean; summary: string }> {
  const quality = getNewsQualityStatus(state, goalText);
  if (!quality.shortfall || !quality.requestedItemCount) {
    return { attempted: false, recovered: false, summary: "No news shortfall detected." };
  }
  if (state.newsListingRecoveryCount >= 4) {
    return {
      attempted: false,
      recovered: false,
      summary: `Recovery budget exhausted (${quality.foundItemCount}/${quality.requestedItemCount} items).`,
    };
  }

  state.newsListingRecoveryCount++;
  const beforeCount = quality.foundItemCount;

  for (let attempt = 0; attempt < 3; attempt++) {
    await callTool(
      client,
      "browser_evaluate_js",
      {
        script: "const before = Math.max(document.body?.scrollHeight || 0, document.documentElement?.scrollHeight || 0); window.scrollTo(0, before); await new Promise(r => setTimeout(r, 1500)); const after = Math.max(document.body?.scrollHeight || 0, document.documentElement?.scrollHeight || 0); return { before, after, grew: after > before + 50, scrollY: window.scrollY };",
      },
      10000,
    );

    const analyzeResult = await callTool(client, "browser_analyze_page", { maxChunks: 8, forceReanalyze: true }, 30000);
    if (analyzeResult.startsWith("Error:")) {
      break;
    }

    try {
      clearStaleSelectors(state);
      const parsed = cleanAndParseJson(analyzeResult);
      const stats = ingestAnalyzeResult(state, parsed, goalText);
      const afterCount = getCollectedFoundItemCount(state);
      if (stats.storedCount > 0 && quality.requiredThreshold && afterCount >= quality.requiredThreshold) {
        return {
          attempted: true,
          recovered: true,
          summary: `Recovered via infinite scroll (${beforeCount} → ${afterCount} items).`,
        };
      }
    } catch {
      break;
    }
  }

  for (const url of getFallbackNewsListingUrls(state).slice(0, 2)) {
    const navResult = await callTool(client, "browser_navigate", { url }, 20000);
    if (navResult.startsWith("Error:")) continue;
    try {
      ingestNavigationResult(state, cleanAndParseJson(navResult));
    } catch {
      continue;
    }

    const analyzeResult = await callTool(client, "browser_analyze_page", { maxChunks: 8 }, 30000);
    if (analyzeResult.startsWith("Error:")) continue;
    try {
      clearStaleSelectors(state);
      const parsed = cleanAndParseJson(analyzeResult);
      ingestAnalyzeResult(state, parsed, goalText);
      const afterCount = getCollectedFoundItemCount(state);
      if (quality.requiredThreshold && afterCount >= quality.requiredThreshold) {
        return {
          attempted: true,
          recovered: true,
          summary: `Recovered via fallback listing page ${url} (${beforeCount} → ${afterCount} items).`,
        };
      }
    } catch {
      // Ignore and continue to the next candidate.
    }
  }

  const afterCount = getCollectedFoundItemCount(state);
  return {
    attempted: true,
    recovered: afterCount > beforeCount,
    summary: `Recovery attempted but still below threshold (${afterCount}/${quality.requestedItemCount} items).`,
  };
}

function extractGoalKeywords(goal: string): string[] {
  const stopwords = new Set([
    "the", "a", "an", "and", "or", "but", "if", "then", "else", "to", "in",
    "on", "at", "by", "for", "with", "about", "against", "between", "into",
    "through", "during", "before", "after", "above", "below", "from", "up",
    "down", "out", "over", "under", "again", "further", "once",
    "here", "there", "when", "where", "why", "how", "all", "any", "both",
    "each", "few", "more", "most", "other", "some", "such", "no", "nor",
    "not", "only", "own", "same", "so", "than", "too", "very", "s", "t",
    "can", "will", "just", "don", "should", "now", "go", "get", "give",
    "find", "movie", "movies", "showtimes", "schedule", "scheduler", "available",
    "vn", "com"
  ]);

  return goal
    .toLowerCase()
    .split(/[^a-z0-9]+/i)
    .filter((word) => word.length > 2 && !stopwords.has(word));
}

function scoreInteractiveElement(el: any, keywords: string[]): number {
  let score = 0;
  const elText = (el.text || "").toLowerCase();
  const elId = (el.id || "").toLowerCase();
  const elOnclick = (el.onclick || "").toLowerCase();
  const elHref = (el.href || "").toLowerCase();
  const elCss = (el.cssSelector || "").toLowerCase();

  const haystack = `${elText} ${elId} ${elOnclick} ${elHref} ${elCss}`;

  for (const keyword of keywords) {
    if (haystack.includes(keyword)) {
      score += 10;
      if (elText.includes(keyword)) score += 5;
      if (elId.includes(keyword)) score += 5;
    }
  }

  // Common booking/scheduler keywords in Vietnamese/English
  if (
    elText.includes("mua vé") ||
    elText.includes("booking") ||
    elText.includes("ticket") ||
    elText.includes("chiếu") ||
    elText.includes("lịch") ||
    elText.includes("xem")
  ) {
    score += 8;
  }

  return score;
}

function buildFocusedContentForPrompt(state: AgentState): string {
  const promptBudget = Math.max(1000, config.content.focusedContentPromptChars);
  const perChunk = Math.max(500, config.content.focusedContentPromptChunkChars);
  const maxChunks = Math.max(1, config.content.focusedContentPromptMaxChunks);

  let source = state.focusedContent || "";
  if (state.focusedContentSpilled && state.focusedContentFile) {
    try {
      if (fs.existsSync(state.focusedContentFile)) {
        source = fs.readFileSync(state.focusedContentFile, "utf8");
      }
    } catch (err: any) {
      console.warn(`⚠️ Failed to read spilled focused content file (${state.focusedContentFile}): ${err.message}`);
    }
  }

  if (!source) return "";
  if (source.length <= promptBudget) {
    return source;
  }

  // Smart chunking: split on semantic section boundaries (headings, HR, blank-line
  // separated blocks) so each chunk carries complete context. This prevents the LLM
  // from seeing a link detached from its section heading and mis-classifying it.
  const sections = source.split(/(?=^#{1,3}\s|\n---\n|\n\*\*\*\n)/m).filter(Boolean);

  if (sections.length <= 1) {
    // Fallback: no clear section boundaries — use stride-based sampling
    const sampleCount = Math.min(maxChunks, Math.max(2, Math.ceil(promptBudget / perChunk)));
    const stride = Math.max(perChunk, Math.floor((source.length - perChunk) / Math.max(sampleCount - 1, 1)));
    const sampled: string[] = [];
    for (let i = 0; i < sampleCount; i++) {
      const start = i === sampleCount - 1
        ? Math.max(0, source.length - perChunk)
        : Math.min(i * stride, Math.max(0, source.length - perChunk));
      const end = Math.min(source.length, start + perChunk);
      sampled.push(`\n[Chunk ${i + 1}/${sampleCount}]\n${source.slice(start, end)}`);
    }
    return sampled.join("\n").slice(0, promptBudget);
  }

  // Pick sections that fit within the budget, prioritizing longer sections
  // (more content-rich) while preserving document order.
  const scored = sections.map((s, idx) => ({ text: s, idx, len: s.length }));
  scored.sort((a, b) => b.len - a.len); // longest first

  const picked: { text: string; idx: number }[] = [];
  let totalLen = 0;
  for (const sec of scored) {
    if (picked.length >= maxChunks) break;
    const addLen = Math.min(sec.len, perChunk);
    if (totalLen + addLen > promptBudget) continue;
    picked.push({ text: sec.text.slice(0, perChunk), idx: sec.idx });
    totalLen += addLen;
  }

  // Restore document order so context reads naturally
  picked.sort((a, b) => a.idx - b.idx);

  return picked
    .map((p, i) => `\n[Section ${i + 1}/${picked.length}]\n${p.text}`)
    .join("\n")
    .slice(0, promptBudget);
}

function buildPrompt(state: AgentState, step: number): string {
  const historyStr = state.history
    .slice(-5) // only last 5 steps to save tokens
    .map((h) => `Step ${h.step}: ${h.action} → ${h.result.slice(0, 250)}`)
    .join("\n") || "No actions yet.";

  // On the final summarize sub-task, show ALL collected data (no item cap)
  // so the LLM actually has the content to synthesize.
  const isFinalSummarizeStep =
    state.plan !== null &&
    state.currentSubTaskIndex >= state.plan.subTasks.length - 1 &&
    state.collectedData.length > 0;

  const collected = state.collectedData.length > 0
    ? `\nCollected Data So Far (${state.collectedData.length} items):\n${state.collectedData.map((d, i) => `${i + 1}. ${d}`).join("\n")}`
    : "";

  const pageContext = state.overallSummary
    ? `Page Summary: ${state.overallSummary.slice(0, 300)}\nPage Type: ${state.currentPageType}\nContent Selectors: ${state.currentContentSelectors.join(", ") || "none learned yet"}`
    : `Current URL: ${state.currentUrl}`;

  // On the final summarize step, omit focusedContent (it's just the last page;
  // the real data is in collectedData above) to save context space.
  const focusedForPrompt = !isFinalSummarizeStep ? buildFocusedContentForPrompt(state) : "";
  const focusedBlock = focusedForPrompt
    ? `\nFocused Page Content${state.focusedContentSpilled ? ` (chunk-sampled from ${state.focusedContentChars} chars)` : ""}:\n${focusedForPrompt}`
    : "";

  const dateStr = new Date().toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });

  // Active sub-task block (only when a plan exists)
  let subTaskBlock = "";
  if (state.plan && state.plan.subTasks.length > 0) {
    const subTask = state.plan.subTasks[state.currentSubTaskIndex] ?? state.plan.subTasks[state.plan.subTasks.length - 1];
    const remaining = subTask.stepBudget - state.subTaskStepCount;
    const completedTitles = state.completedSubTasks.map((st, i) => `  ${i + 1}. ✅ ${st.title}`).join("\n");
    const pendingTitles = state.plan.subTasks
      .slice(state.currentSubTaskIndex + 1)
      .map((st, i) => `  ${state.currentSubTaskIndex + i + 2}. ⏳ ${st.title}`)
      .join("\n");
    subTaskBlock = `
== GOAL PLAN ==
Strategy: ${state.plan.strategy} — ${state.plan.strategyRationale}
Sanitized goal: ${state.plan.sanitizedGoal}

== ACTIVE SUB-TASK ${state.currentSubTaskIndex + 1}/${state.plan.subTasks.length} ==
Title: ${subTask.title}
Intent: ${subTask.intent}
Success criteria: ${subTask.successCriteria}
Suggested tools: ${subTask.suggestedTools.join(", ")}
Step budget remaining: ${remaining > 0 ? remaining : "⚠ OVER BUDGET — wrap up or advance"}
${completedTitles ? `\nCompleted:\n${completedTitles}` : ""}
${pendingTitles ? `Upcoming:\n${pendingTitles}` : ""}
${isFinalSummarizeStep ? `\n⚠ FINAL STEP: You MUST call complete NOW with a real, detailed answer built from the \"Collected Data So Far\" section above (${state.collectedData.length} items collected). Do NOT write placeholder text like \"will be generated here\" — write the ACTUAL content the user asked for. The answer field MUST include EVERY item from the collected data (all ${state.collectedData.length}), each with its headline + brief description + Source URL. Do NOT stop after 3 or 5 — list ALL of them.` : `\nWhen this sub-task is complete, add "advance_subtask": true to your JSON (optionally "subtask_result": "summary").`}
`;
  }

  return `Goal: ${state.plan?.sanitizedGoal ?? goal}
Current Date: ${dateStr}
Step: ${step}/${maxSteps}${subTaskBlock}

${pageContext}${focusedBlock}${collected}

Recent Actions:
${historyStr}

What is the next action? Return ONLY the action JSON.`;
}

// ---------------------------------------------------------------------------
// Main agent loop
// ---------------------------------------------------------------------------

async function runAgent() {
  const ollama = new OllamaClient();
  if (!(await ollama.isAvailable())) {
    console.error("❌ Ollama is not running!");
    process.exit(1);
  }

  console.log(`Ollama URL: ${ollama.getBaseUrl()}`);

  const transport = new StdioClientTransport({
    command: "npx",
    args: ["tsx", "src/index.ts"],
    cwd: repoRoot,
    stderr: "inherit",
  });

  const client = new Client(
    { name: "smart-browser-agent", version: "2.0.0" },
    { capabilities: {} }
  );

  await client.connect(transport);
  console.log("🔌 Connected to agent-eye MCP server!\n");

  const state: AgentState = {
    currentUrl: "about:blank",
    currentPageType: "unknown",
    currentContentSelectors: [],
    focusedContent: "",
    focusedContentSpilled: false,
    focusedContentFile: "",
    focusedContentChars: 0,
    focusedContentChunkChars: 0,
    focusedContentChunkCount: 0,
    overallSummary: "",
    collectedData: [],
    consecutiveExtractionFailures: 0,
    consecutiveClickFailures: 0,
    consecutiveEmptyArgFailures: 0,
    lastActionSignature: "",
    forcedReanalyzeUrl: "",
    analyzedUrls: new Set<string>(),
    forceReanalyzeCount: new Map<string, number>(),
    interactionCount: 0,
    consecutiveSerpDrift: 0,
    history: [],
    plan: null,
    currentSubTaskIndex: 0,
    subTaskStepCount: 0,
    subTaskFailureCount: 0,
    completedSubTasks: [],
    skill: null,
    evaluationRetried: false,
    newsListingRecoveryCount: 0,
  };

  // ---------------------------------------------------------------------------
  // Load domain skill (if available) for junk URL pattern checking
  // ---------------------------------------------------------------------------
  const skillManager = new SkillManager();
  // We don't know the domain yet, so we'll load it after first navigation
  // For now, just initialize to null; it will be populated after we navigate

  // Tracking for post-run evaluation
  let finalAnswer = "";
  let finalAnswerClean = ""; // after retry, if applicable
  const startTimeMs = Date.now();

  // ---------------------------------------------------------------------------
  // Pre-flight: run the GoalPlanner before the step loop
  // ---------------------------------------------------------------------------
  console.log("\n🗺️  Running GoalPlanner preamble...");
  try {
    state.plan = await planGoal({
      goal,
      model,
      ollama,
    });
    console.log(`✅ Plan ready: strategy="${state.plan.strategy}" | ${state.plan.subTasks.length} sub-tasks`);
    console.log(`📝 Sanitized goal: ${state.plan.sanitizedGoal}`);
    state.plan.subTasks.forEach((st, i) => {
      console.log(`   ${i + 1}. [budget:${st.stepBudget}] ${st.title} — ${st.successCriteria}`);
    });
    console.log();
  } catch (planErr: any) {
    console.warn(`⚠️ GoalPlanner failed (${planErr.message}), proceeding without plan.`);
  }

  try {
    for (let step = 1; step <= maxSteps; step++) {
      console.log(`\n--- 🌟 Step ${step} / ${maxSteps} ---`);

      let prompt = buildPrompt(state, step);

      let responseText = "";
      let attempts = 0;
      const maxGenerateAttempts = 3;
      let decision: any;

      // ----------------------------------------------------------------
      // Chunked-answer shortcut: when we're on the final sub-task AND we
      // already have a healthy pile of `Found:` items, don't ask the LLM
      // to write everything in one giant generation (that hits num_predict
      // and silently truncates). Instead, format the answer in fixed-size
      // chunks and synthesize a `complete` decision. Each LLM call has
      // bounded input AND bounded output; string concatenation has no
      // context-window limit.
      // ----------------------------------------------------------------
      const isFinalSubTask =
        state.plan !== null &&
        state.currentSubTaskIndex >= state.plan.subTasks.length - 1;
      const foundItemCount = extractFoundItems(state.collectedData).length;
      const CHUNKED_THRESHOLD = 5;
      const goalForOutput = state.plan?.sanitizedGoal ?? goal;
      const asksVideoMetrics = isVideoMetricsGoal(goalForOutput);
      const requestedItemCount = state.plan?.outputSpec.itemCount ?? null;
      const wantsTabularOutput = state.plan?.outputSpec.format === "table";
      const canUseChunkedBuilder =
        isFinalSubTask &&
        !asksVideoMetrics &&
        foundItemCount >= CHUNKED_THRESHOLD &&
        (wantsTabularOutput || (typeof requestedItemCount === "number" && requestedItemCount >= 3)) &&
        itemsLookRelevant(extractFoundItems(state.collectedData), goalForOutput, state.plan?.entities);
      if (canUseChunkedBuilder) {
        console.log(`📦 Final step has ${foundItemCount} items — using chunked answer builder (bypassing single-call LLM).`);
        try {
          const isNewsGoalForBuilder = !!(state.plan && /news|article|list|summarize|find/i.test(state.plan.sanitizedGoal || goal));
          const built = await buildChunkedAnswer({
            goal: state.plan?.sanitizedGoal ?? goal,
            collectedData: state.collectedData,
            model,
            ollama,
            // Fewer LLM calls = less latency. 10 items / batch 5 = 2 calls
            // instead of 4 (was batch 3). Skip intro for the same reason —
            // it adds a call without adding much user value.
            batchSize: 5,
            includeIntro: false,
            maxItems: state.plan?.outputSpec.itemCount ?? null,
            format: state.plan?.outputSpec.format === "table" ? "table" : "list",
            requireUrl: isNewsGoalForBuilder,
            onProgress: (msg) => console.log(msg),
          });
          if (built && built.answer.length > 0) {
            console.log(`✅ Chunked answer built: ${built.itemCount} items via ${built.llmCallCount} LLM calls${built.hadFallbacks ? " (some fallbacks)" : ""}.`);
            decision = {
              reasoning: `Chunked answer builder synthesized ${built.itemCount} items in ${built.llmCallCount} LLM calls.`,
              action: "complete",
              arguments: { answer: built.answer },
            };
            // Skip the regular LLM-driven attempts loop entirely.
            attempts = maxGenerateAttempts;
          }
        } catch (chunkErr: any) {
          console.warn(`⚠️ Chunked answer builder failed: ${chunkErr.message}. Falling back to normal final-step LLM call.`);
        }
      }

      // ----------------------------------------------------------------
      // Deep-research fan-out: when the goal is open-ended (no item count,
      // no table requested — e.g. "find information about Alphaus Cloud")
      // and we already accumulated several same-host URLs, single-call
      // synthesis over `Found:` snippets reads like a flat dump. Instead,
      // visit the top-N high-value sub-pages, micro-summarize each, then
      // run ONE bounded LLM call to produce a structured prose answer.
      // Each tool call is sync so RAM pressure stays predictable.
      // ----------------------------------------------------------------
      const wantsOpenEndedSummary =
        state.plan !== null &&
        !asksVideoMetrics &&
        (state.plan.outputSpec.format === "summary" || state.plan.outputSpec.format === "auto") &&
        (state.plan.outputSpec.itemCount === null || state.plan.outputSpec.itemCount === 0);
      const canRunDeepResearch =
        isFinalSubTask &&
        !canUseChunkedBuilder &&
        wantsOpenEndedSummary &&
        foundItemCount >= 3 &&
        !!state.currentUrl;
      if (canRunDeepResearch && !decision) {
        console.log(`🔬 Final step: deep-research fan-out (no item count, summary goal, ${foundItemCount} items collected).`);
        try {
          // Pass planner entities so the URL scorer biases toward goal-relevant
          // paths (e.g. "lynk-co-08" slugs over generic "/oto-xe-may" hubs).
          const planEntities = state.plan?.entities;
          const goalKeywords: string[] = planEntities
            ? [
                ...planEntities.movies,
                ...planEntities.cinemas,
                ...planEntities.cities,
                ...planEntities.otherTargets,
              ]
            : [];
          const built = await runDeepResearch({
            goal: state.plan?.sanitizedGoal ?? goal,
            collectedData: state.collectedData,
            currentUrl: state.currentUrl,
            model,
            ollama,
            callTool: (name, args, timeoutMs) => callTool(client, name, args, timeoutMs),
            maxPages: 4,
            skipUrls: state.analyzedUrls,
            goalKeywords,
            // Hand the already-analyzed current page to deep-research as
            // PRIMARY evidence. Without this, the synth LLM would only see
            // whichever sub-page the fan-out picked — and in cases where the
            // executor already landed on the correct entity page (e.g.
            // vnexpress /lynk-co-08-311) the fan-out picks generic parent
            // listings and answers from the WRONG page.
            currentPagePayload: state.overallSummary || state.focusedContent
              ? {
                  pageType: state.currentPageType || undefined,
                  overallSummary: state.overallSummary || undefined,
                  focusedContent: state.focusedContent || undefined,
                  // Use the same `Found:` items the executor already parsed
                  // for this page — they carry headlines + URLs the synth
                  // LLM can cite verbatim.
                  items: extractFoundItems(state.collectedData)
                    .slice(0, 8)
                    .map((it) => ({
                      headline: it.headline,
                      text: it.snippet,
                      url: it.url,
                    })),
                }
              : undefined,
            onProgress: (msg) => console.log(msg),
          });
          if (built && built.answer.length > 0 && built.pagesVisited > 0) {
            console.log(`✅ Deep research synthesized answer: visited ${built.pagesVisited} pages via ${built.llmCallCount} LLM call(s).`);
            decision = {
              reasoning: `Deep research visited ${built.pagesVisited} sub-pages and synthesized a structured summary.`,
              action: "complete",
              arguments: { answer: built.answer },
            };
            attempts = maxGenerateAttempts;
          }
        } catch (deepErr: any) {
          console.warn(`⚠️ Deep research failed: ${deepErr.message}. Falling back to normal final-step LLM call.`);
        }
      }

      while (attempts < maxGenerateAttempts) {
        attempts++;
        console.log(`🤔 Thinking (Attempt ${attempts}/${maxGenerateAttempts})...`);
        try {
          // On the final summarize step, give the model more headroom so it can
          // emit all N items (a 10-item Vietnamese/English summary with URLs is
          // ~2000-3500 tokens and easily exceeds the default 2048 num_predict).
          const isFinalStepGen =
            state.plan !== null &&
            state.currentSubTaskIndex >= state.plan.subTasks.length - 1 &&
            state.collectedData.length > 0;
          responseText = await ollama.generate({
            model,
            system: SYSTEM_PROMPT,
            prompt,
            temperature: 0.1,
            format: "json",
            options: isFinalStepGen ? { num_predict: 6144 } : undefined,
          });

          if (!responseText || responseText.trim().length === 0) {
            throw new Error("Empty response from local model");
          }

          decision = cleanAndParseJson(responseText);
          break; // Succeeded in generating and parsing!
        } catch (err: any) {
          console.warn(`⚠️ Generation/Parse attempt ${attempts} failed: ${err.message}`);

          if (attempts >= maxGenerateAttempts) {
            // Log the failure files on the final attempt
            const failDir = path.join(repoRoot, "debug-json-failures");
            if (!fs.existsSync(failDir)) fs.mkdirSync(failDir, { recursive: true });
            const logPath = path.join(failDir, `step-${step}-failed.txt`);
            fs.writeFileSync(logPath, responseText || "", "utf8");
            console.error(`❌ All JSON generation/parse attempts failed. Raw response saved to debug-json-failures/step-${step}-failed.txt`);

            // Before throwing fatal, try the emergency synthesis from
            // already-collected state. The model giving up on JSON output
            // doesn't mean we have to give up on the user — if we have
            // analyzed pages + `Found:` items, the deep-research synth path
            // can still produce a useful answer.
            const recovered = await tryStuckLLMRecovery(client, state, goal, model, ollama);
            if (recovered) {
              console.log(`✅ Recovered from JSON parse failure via emergency synth.`);
              decision = {
                reasoning: "Emergency synthesis after LLM JSON parse failure.",
                action: "complete",
                arguments: { answer: recovered },
              };
              break; // exit the attempts loop; outer complete handler will run
            }
            console.warn(
              "⚠️ JSON parse failed and emergency synth was skipped/unsuitable. " +
                "Falling back to forced page analysis instead of terminating run.",
            );
            decision = {
              reasoning: "JSON output failed repeatedly; forcing a fresh page analysis to recover.",
              action: "browser_analyze_page",
              arguments: { maxChunks: 6, forceReanalyze: true },
            };
            break;
          }

          console.warn("🔄 Pruning context to free up tokens and retrying generation...");
          // 1. Truncate focused content in state
          if (state.focusedContent.length > 2000) {
            state.focusedContent = state.focusedContent.slice(0, 2000);
            state.focusedContentChars = state.focusedContent.length;
            state.focusedContentSpilled = false;
            state.focusedContentFile = "";
            state.focusedContentChunkChars = 0;
            state.focusedContentChunkCount = 0;
            console.warn(`🧹 Truncated focusedContent to 2000 chars.`);
          }
          // 2. Remove the oldest items in history
          if (state.history.length > 2) {
            state.history = state.history.slice(-2);
            console.warn(`🧹 Pruned history to last 2 steps.`);
          }
          // 3. Clear some collected data if it is huge
          if (state.collectedData.length > 20) {
            const importantDateFacts = state.collectedData
              .filter((f) => f.startsWith("Date tab:"))
              .slice(0, 12);
            const importantWidgetFacts = state.collectedData
              .filter((f) => f.startsWith("Clickable widget:"))
              .slice(0, 8);
            const tailFacts = state.collectedData.slice(-20);
            state.collectedData = Array.from(
              new Set([...importantDateFacts, ...importantWidgetFacts, ...tailFacts]),
            );
            console.warn(`🧹 Pruned collectedData while preserving date/widget facts (${state.collectedData.length} kept).`);
          }

          // Rebuild prompt with the pruned state
          prompt = buildPrompt(state, step);
        }
      }

      // Normalization: if action is "complete" and answer is at root, move it to arguments
      if (decision.action === "complete" && decision.answer && !decision.arguments?.answer) {
        decision.arguments = { ...decision.arguments, answer: decision.answer };
      }

      // Record remembered facts into state memory
      if (Array.isArray(decision.remember) && decision.remember.length > 0) {
        let added = 0;
        for (const fact of decision.remember) {
          const trimmed = String(fact).trim();
          if (trimmed && !state.collectedData.includes(trimmed)) {
            state.collectedData.push(trimmed);
            added++;
          }
        }
        if (added > 0) {
          console.log(`🧠 LLM explicitly remembered ${added} new facts. Total memory size: ${state.collectedData.length}`);
        }
      }

      console.log(`👉 ${decision.reasoning ?? `(no reasoning) action=${decision.action}`}`);
      console.log(`🎬 ${decision.action}(${JSON.stringify(decision.arguments || {})})`);

      // --- Guard: premature or placeholder "complete" ---
      // Two cases to catch:
      //   A. Sub-tasks still remain AND answer is too short / same as reasoning.
      //   B. Answer is a placeholder regardless of remaining sub-tasks.
      if (decision.action === "complete") {
        const answerText = String(decision.arguments?.answer ?? "").trim();
        const reasoningText = String(decision.reasoning ?? "").trim();
        const goalLower = (state.plan?.sanitizedGoal ?? goal).toLowerCase();

        // Patterns that indicate a fake/placeholder answer
        const PLACEHOLDER_RE =
          /will be generated here|will be provided here|will be summarized here|will be compiled here|summary.*will be|will be written here|to be filled|insert.*here|\[summary\]|\[answer\]|placeholder/i;

        const remainingSubTasks = state.plan
          ? state.plan.subTasks.length - state.currentSubTaskIndex
          : 0;

        const isPremature =
          remainingSubTasks > 0 &&
          (answerText.length < 80 || answerText === reasoningText);

        const isPlaceholder = PLACEHOLDER_RE.test(answerText);

        // Specific completeness guard for video-metadata goals: if user asks
        // for likes/views/release date, reject "complete" unless the answer
        // contains concrete signals for those fields.
        const asksVideoMetrics =
          /youtube|video|official/.test(goalLower) &&
          /(likes?|thích|view|views|lượt\s*xem|release\s*date|ngày\s*phát\s*hành|date)/.test(goalLower);
        const hasViewSignal = /\b\d{1,3}(?:[.,]\d{3})*(?:\s*(?:views?|lượt\s*xem|M\s*views?|K\s*views?))\b/i.test(answerText);
        const hasLikeSignal = /\b\d{1,3}(?:[.,]\d{3})*(?:\s*(?:likes?|thích|like))\b/i.test(answerText) || /\blikes?\b|\blượt\s*thích\b/i.test(answerText);
        const hasDateSignal = /\b(?:19|20)\d{2}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b|\b\d{1,2}[\/\-]\d{1,2}[\/\-](?:19|20)?\d{2}\b/i.test(answerText);
        const hasFailureNarrative = /not\s+captured|not\s+available|could\s+not\s+extract|not\s+explicitly\s+provided|không\s+thể\s+trích\s+xuất/i.test(answerText);
        const isMissingRequestedMetrics =
          asksVideoMetrics &&
          ((!hasViewSignal || !hasDateSignal || !hasLikeSignal) || hasFailureNarrative);

        if (isPremature || isPlaceholder || isMissingRequestedMetrics) {
          const reason = isPlaceholder
            ? "placeholder answer detected"
            : isMissingRequestedMetrics
              ? "missing required video metrics (likes/views/release date)"
              : `${remainingSubTasks} sub-task(s) remaining, answer too short or missing`;
          console.warn(`⚠️ Complete blocked (${reason}). ${isPlaceholder ? "LLM must write the actual content." : "Forcing sub-task advance."}`);

          if (isPlaceholder && state.collectedData.length > 0) {
            // Inject a hard instruction into history so the next step forces a real answer
            const dataHint =
              `INSTRUCTION: Your previous complete was rejected because it contained placeholder text. ` +
              `You MUST now call complete with a REAL, detailed answer built from the collected data. ` +
              `Here is the data you have collected:\n` +
              state.collectedData.slice(0, 30).map((d, i) => `${i + 1}. ${d}`).join("\n");
            state.history.push({ step, action: "blocked_complete", result: dataHint });
          } else if (isPremature || isMissingRequestedMetrics) {
            // Advance the current sub-task and continue
            const currentSubTask = state.plan?.subTasks[state.currentSubTaskIndex];
            if (currentSubTask) {
              console.log(`\n🔀 Sub-task ${state.currentSubTaskIndex + 1} force-advanced: "${currentSubTask.title}"`);
              state.completedSubTasks.push(currentSubTask);
              state.currentSubTaskIndex++;
              state.subTaskStepCount = 0;
              state.subTaskFailureCount = 0;
            }
            state.history.push({
              step,
              action: "blocked_complete",
              result: isMissingRequestedMetrics
                ? "Complete blocked — missing required video metrics (likes/views/release date)"
                : "Premature complete blocked — continuing with plan",
            });
          }
          continue;
        }
      }

      // --- Handle complete ---
      if (decision.action === "complete") {
        const showtimeStatus = getShowtimeGoalStatus(state, state.plan?.sanitizedGoal ?? goal);
        if (showtimeStatus.requiresStrictEvidence && !showtimeStatus.satisfied) {
          const missing = showtimeStatus.missing.join(", ");
          console.warn(`⚠️ Blocking premature complete: missing required showtime evidence (${missing}).`);

          const recovery = await tryWidgetActionRecovery(client, state, state.plan?.entities);
          if (recovery?.clicked) {
            state.history.push({
              step,
              action: "blocked_complete",
              result: `Complete blocked — missing showtime evidence (${missing}). Recovery click: ${recovery.summary}`,
            });
            continue;
          }

          state.history.push({
            step,
            action: "blocked_complete",
            result:
              `Complete blocked — missing showtime evidence (${missing}). ` +
              `Use browser_analyze_page or browser_evaluate_js to capture real showtimes before completing.`,
          });
          continue;
        }

        const quality = getNewsQualityStatus(state, goal);
        if (quality.shortfall) {
          console.warn(`⚠️ Blocking premature complete: ${quality.foundItemCount}/${quality.requestedItemCount} items collected; need at least ${quality.requiredThreshold}.`);
          const recovery = await attemptNewsListingRecovery(client, state, goal);
          state.history.push({ step, action: "blocked_complete", result: recovery.summary });
          console.log(`🔁 ${recovery.summary}`);
          continue;
        }
        finalAnswer = decision.arguments?.answer || decision.reasoning;
        console.log("\n==================================================");
        console.log("🎉 Goal Reached!");
        console.log("==================================================");
        console.log(finalAnswer);
        console.log("==================================================\n");
        break;
      }

      // --- Loop guard: prevent repeated failed extraction loops ---
      const actionSignature = `${decision.action}:${JSON.stringify(decision.arguments || {})}`;
      // Normalized signature for loop detection: for tools where the response
      // depends only on page state (not on optional args like `limit`), reduce
      // the signature to the action name so the LLM can't bypass the guard by
      // toggling cosmetic arguments (e.g. dropping {"limit":50}).
      const normalizedSignature = `${computeNormalizedSignature(decision)}::${state.currentUrl}::ic=${state.interactionCount}`;
      const repeatingFailedExtraction =
        decision.action === "browser_extract_section"
        && actionSignature === state.lastActionSignature
        && state.consecutiveExtractionFailures >= 2;

      if (repeatingFailedExtraction) {
        if (state.forcedReanalyzeUrl !== state.currentUrl) {
          console.warn("⚠️ Repeated failed extraction detected. Forcing fresh page re-analysis.");
          decision = {
            reasoning: "Repeated extraction failures detected; forcing fresh analysis to refresh stale selectors.",
            action: "browser_analyze_page",
            arguments: { maxChunks: 8, forceReanalyze: true },
          };
        } else {
          console.warn("⚠️ Extraction still failing after re-analysis. Escalating to OCR fallback.");
          decision = {
            reasoning: "Extraction failed even after forced re-analysis; using OCR fallback.",
            action: "browser_ocr_chunk",
            arguments: {},
          };
        }
      }

      // Initialize resultText before guards
      let resultText = "";

      // --- Guard: prevent repeated browser_analyze_page on the same URL ---
      if (
        decision.action === "browser_analyze_page"
        && !decision.arguments?.forceReanalyze
        && state.analyzedUrls.has(state.currentUrl)
      ) {
        console.warn(`⚠️ Already analyzed ${state.currentUrl}. Redirecting to browser_evaluate_js for DOM inspection.`);
        resultText = `Error: This page was already analyzed. The page content and selectors are already available in your context. If you need to interact with dynamic elements, use browser_evaluate_js to inspect the DOM (e.g., document.querySelectorAll('.day')) or use browser_get_network_logs to discover API endpoints. Do NOT call browser_analyze_page again on the same page.`;
        state.history.push({ step, action: decision.action, result: resultText, signature: actionSignature, normalizedSignature });
        console.log(`📥 Result: ${resultText.slice(0, 120)}...`);
        await captureDebugScreenshot(client, step, decision.action);
        continue;
      }

      // --- Guard A: per-URL forceReanalyze cap (max 1 forceReanalyze per URL) ---
      if (
        decision.action === "browser_analyze_page"
        && decision.arguments?.forceReanalyze
        && (state.forceReanalyzeCount.get(state.currentUrl) ?? 0) >= 1
      ) {
        const count = state.forceReanalyzeCount.get(state.currentUrl) ?? 0;
        console.warn(`⚠️ Already ran forceReanalyze ${count}x on ${state.currentUrl}. Hard-redirecting to dynamic inspection.`);
        const knownSelectors = state.currentContentSelectors.slice(0, 5).join(", ") || "none";
        resultText =
          `Error: forceReanalyze has already been used on this URL. The static HTML analysis will not change — the data you need is loaded dynamically (JS-rendered).\n\n` +
          `Known selectors on this page: ${knownSelectors}\n\n` +
          `Switch tactics NOW. Pick exactly one:\n` +
          `  1) browser_get_network_logs({"filterType":"api","limit":50}) — find the AJAX endpoint serving the data.\n` +
          `  2) browser_evaluate_js({"script":"return await fetch('/path/from/network/logs').then(r=>r.json()).then(d => /* filter & return ONLY the rows you need */)"}) — call the API directly.\n` +
          `  3) browser_evaluate_js({"script":"return Array.from(document.querySelectorAll('[data-date],[data-time],.showtime,.day,.session-time,[onclick]')).slice(0,30).map(e=>({tag:e.tagName,id:e.id,cls:e.className,text:e.textContent.trim().slice(0,80),attrs:Object.fromEntries(Array.from(e.attributes).map(a=>[a.name,a.value]))}))"}) — inspect interactive widget elements.\n` +
          `  4) browser_ocr_chunk({}) — read the rendered widget visually.\n` +
          `  5) browser_interact({"action":"click","target":"<selector for a date/cinema tab>"}) — if you've identified the right tab from #3.\n` +
          `Do NOT call browser_analyze_page again on this URL.`;
        state.history.push({ step, action: decision.action, result: resultText, signature: actionSignature, normalizedSignature });
        console.log(`📥 Result: ${resultText.slice(0, 160)}...`);
        await captureDebugScreenshot(client, step, decision.action);
        continue;
      }

      // --- Guard B: identical-action loop detector (>= 3 matching signatures in last 6 steps) ---
      const recent = state.history.slice(-6);
      const sameCount = recent.filter(
        (h) => (h.normalizedSignature ?? h.signature) === normalizedSignature,
      ).length;
      if (sameCount >= 2 && decision.action !== "complete") {
        console.warn(`⚠️ Action "${decision.action}" repeated ${sameCount + 1}x with equivalent args in last 6 steps. Forcing escalation.`);
        const escalationMap: Record<string, { action: string; arguments: Record<string, unknown>; reasoning: string }> = {
          browser_analyze_page: {
            action: "browser_evaluate_js",
            arguments: {
              script:
                "return Array.from(document.querySelectorAll('[data-date],[data-time],.showtime,.day,.session-time,[onclick]')).slice(0,30).map(e=>({tag:e.tagName,id:e.id,cls:e.className,text:e.textContent.trim().slice(0,80)}))",
            },
            reasoning: "Loop detected on browser_analyze_page; inspecting dynamic widget elements via JS instead.",
          },
          browser_extract_section: {
            action: "browser_ocr_chunk",
            arguments: {},
            reasoning: "Loop detected on browser_extract_section; falling back to OCR.",
          },
          browser_interact: {
            action: "browser_evaluate_js",
            arguments: {
              script:
                "return Array.from(document.querySelectorAll('[onclick],button,a')).slice(0,30).map(e=>({tag:e.tagName,id:e.id,cls:e.className,text:e.textContent.trim().slice(0,60)}))",
            },
            reasoning: "Loop detected on browser_interact; inspecting clickable elements before retrying.",
          },
          browser_get_network_logs: {
            action: "browser_evaluate_js",
            arguments: {
              script:
                "return Array.from(document.querySelectorAll('[data-date],[data-day],.day,.calendar-day,.date,.cinema-tab,[onclick]')).slice(0,30).map(e=>({tag:e.tagName,id:e.id,cls:e.className,text:e.textContent.trim().slice(0,40),date:e.getAttribute('data-date')||e.getAttribute('data-day')||null}))",
            },
            reasoning:
              "Loop detected on browser_get_network_logs. Network logs are cumulative and won't change without new requests. Inspecting clickable date/cinema tabs so you can browser_interact next to trigger the schedule AJAX call.",
          },
        };
        const escalation = escalationMap[decision.action];
        if (escalation) {
          decision = {
            reasoning: escalation.reasoning,
            action: escalation.action,
            arguments: escalation.arguments,
          };
          console.log(`👉 [escalation] ${decision.reasoning}`);
          console.log(`🎬 ${decision.action}(${JSON.stringify(decision.arguments)})`);
        } else {
          resultText = `Error: You have called "${decision.action}" with equivalent arguments ${sameCount + 1} times in the last 6 steps. This is a loop — try a fundamentally different approach or call "complete" with what you have.`;
          state.history.push({ step, action: decision.action, result: resultText, signature: actionSignature, normalizedSignature });
          console.log(`📥 Result: ${resultText.slice(0, 160)}...`);
          continue;
        }
      }

      // --- Guard: after 2+ click failures, suggest browser_evaluate_js ---
      if (
        decision.action === "browser_interact"
        && decision.arguments?.action === "click"
        && state.consecutiveClickFailures >= 2
      ) {
        const dateRecovery = await tryWidgetActionRecovery(client, state, state.plan?.entities, {
          preferDateSelection: true,
        });
        if (dateRecovery?.clicked) {
          resultText = `Recovery: ${dateRecovery.summary}. Re-run browser_analyze_page to confirm the new page state.`;
          state.history.push({ step, action: "date_recovery_click", result: resultText });
          console.log(`📥 Result: ${resultText.slice(0, 120)}...`);
          await captureDebugScreenshot(client, step, "date_recovery_click");
          continue;
        }

        const clickRecovery = await tryClickByCinemaTextRecovery(client, state, state.plan?.entities);
        if (clickRecovery?.clicked) {
          resultText = `Recovery: ${clickRecovery.summary}. Re-run browser_analyze_page to confirm the new page state.`;
          state.history.push({ step, action: "click_recovery", result: resultText });
          console.log(`📥 Result: ${resultText.slice(0, 120)}...`);
          await captureDebugScreenshot(client, step, "click_recovery");
          continue;
        }

        console.warn(`⚠️ ${state.consecutiveClickFailures} consecutive click failures. Suggesting JS-based approach.`);
        resultText = `Error: Multiple click attempts have failed on this page. CSS selectors may not match the actual DOM. Instead of clicking, use browser_evaluate_js to: 1) Inspect available elements: document.querySelectorAll('[onclick]') or document.querySelectorAll('li.day'), 2) Click programmatically: document.querySelector('#elementId').click(), 3) Call page functions directly if discovered in the page source.`;
        state.history.push({ step, action: decision.action, result: resultText });
        state.consecutiveClickFailures++;
        console.log(`📥 Result: ${resultText.slice(0, 120)}...`);
        await captureDebugScreenshot(client, step, decision.action);
        continue;
      }

      // --- URL validation guard ---
      if (decision.action === "browser_navigate" && decision.arguments?.url) {
        const navUrl = decision.arguments.url as string;
        // Block obvious hallucinations: ..., <URL>, {URL}, etc.
        const invalidPatterns = /\.{3}|<|>|\[URL\]|\{|\}/;
        if (invalidPatterns.test(navUrl) || navUrl.includes("watch?v=...")) {
          console.warn(`⚠️ Invalid/hallucinated URL detected: "${navUrl}". Skipping navigate.`);
          resultText = `Error: Invalid URL "${navUrl}" — do not invent URLs. Use browser_search to find real URLs first.`;
          state.history.push({ step, action: decision.action, result: resultText });
          console.log(`📥 Result: ${resultText.slice(0, 120)}...`);
          await captureDebugScreenshot(client, step, decision.action);
          continue;
        }
      }

      // --- YouTube metrics guard: on search pages, always navigate via URL from search output ---
      // This avoids brittle CSS click selectors on dynamic SERP UIs and keeps the
      // flow aligned with the required watch-page metrics workflow.
      const goalForVideoMetrics = state.plan?.sanitizedGoal ?? goal;
      if (
        isVideoMetricsGoal(goalForVideoMetrics) &&
        state.currentPageType === "search-results" &&
        decision.action === "browser_interact"
      ) {
        const watchUrl = extractFirstWatchUrlFromFocusedContent(state.focusedContent);
        if (watchUrl) {
          console.log(`⚠️ Rewriting browser_interact on search-results to browser_navigate(${watchUrl}) for stable YouTube metrics extraction.`);
          decision = {
            reasoning: "Using a concrete watch URL from search results is more reliable than clicking dynamic result selectors.",
            action: "browser_navigate",
            arguments: { url: watchUrl },
          };
        }
      }

      // --- Schedule-goal SERP drift guard: proactively leave Google results ---
      // For cinema/showtime goals, staying on a SERP and doing search/interact/analyze
      // tends to loop. Redirect to the best CGV result URL before more drift.
      const showtimeStatusForSerpGuard = getShowtimeGoalStatus(state, state.plan?.sanitizedGoal ?? goal);
      if (
        state.currentPageType === "search-results" &&
        showtimeStatusForSerpGuard.requiresStrictEvidence &&
        !["browser_navigate", "complete"].includes(decision.action)
      ) {
        state.consecutiveSerpDrift += 1;
        const bestSerpUrl = pickBestSerpResultUrl(state);
        if (bestSerpUrl && (state.consecutiveSerpDrift >= 1 || decision.action === "browser_search")) {
          console.warn(
            `⚠️ SERP drift detected for schedule goal. Forcing browser_navigate(${bestSerpUrl}) instead of ${decision.action}.`,
          );
          decision = {
            reasoning:
              "Search-results drift detected on a schedule goal; navigating to the highest-scoring CGV result URL.",
            action: "browser_navigate",
            arguments: { url: bestSerpUrl },
          };
        }
      } else if (state.currentPageType !== "search-results") {
        state.consecutiveSerpDrift = 0;
      }

      // --- Generic-click guard for booking flows ---
      // Prevent LLM from clicking very broad selectors like "a" on movie pages,
      // which often navigates to unrelated movie links (observed cgv -> minions).
      if (
        decision.action === "browser_interact" &&
        decision.arguments?.action === "click" &&
        typeof decision.arguments?.target === "string"
      ) {
        const target = String(decision.arguments.target);
        const currentSubTask = state.plan?.subTasks[state.currentSubTaskIndex];
        const subTaskText = `${currentSubTask?.title ?? ""} ${currentSubTask?.intent ?? ""} ${currentSubTask?.successCriteria ?? ""}`;
        const isBookingFlow = isModalOrBookingSubTaskText(subTaskText)
          || /showtime|schedule|booking|cinema/i.test(String(state.plan?.sanitizedGoal ?? goal));

        if (isBookingFlow && isOverlyGenericClickTarget(target)) {
          const bookingSelector = getRememberedBookingButtonSelector(state);
          if (bookingSelector && bookingSelector !== target) {
            console.warn(
              `⚠️ Rewriting overly-generic click target "${target}" to remembered booking selector "${bookingSelector}".`,
            );
            decision = {
              ...decision,
              reasoning:
                "Generic click target was unsafe on booking flow; using remembered buy/booking selector instead.",
              arguments: {
                ...(decision.arguments ?? {}),
                target: bookingSelector,
              },
            };
          }
        }
      }

      // --- Execute tool ---
      const validTools = [
        "browser_navigate",
        "browser_search",
        "browser_interact",
        "browser_get_content",
        "browser_screenshot",
        "browser_evaluate_js",
        "browser_analyze_page",
        "browser_ocr_chunk",
        "browser_extract_section",
        "browser_get_network_logs",
        "complete"
      ];

      if (!validTools.includes(decision.action)) {
        console.warn(`⚠️ Hallucinated tool detected: "${decision.action}". Returning guidance to model.`);
        resultText = `Error: Tool "${decision.action}" does not exist. You must ONLY call one of the following valid tools: ${validTools.join(", ")}. If you have the answer and want to finish, use "complete" with the "answer" argument.`;
        // Treat a hallucinated tool the same as empty-args for the loop guard:
        // both are signs the LLM is drifting. We want the recovery (synthesize
        // from collected state) to trigger after a small number of these, not
        // wait through a long alternating sequence of `click({})` / `browser_get_content({})`.
        state.consecutiveEmptyArgFailures += 1;
        console.warn(`⚠️ Drift counter: ${state.consecutiveEmptyArgFailures} consecutive bad calls.`);
        // Only fire emergency synth after >=2 consecutive bad calls — same
        // threshold the empty-args branch uses. A single hallucination is
        // common (gemma occasionally emits `click` instead of `browser_interact`)
        // and a SINGLE guidance message in the next prompt is usually enough
        // to recover. Firing synth on the very first hallucination caused a
        // regression where step 3 of a multi-step plan produced an empty
        // "no evidence" answer from a SERP page that had nothing to synthesize.
        if (state.consecutiveEmptyArgFailures >= 2) {
          // SERP escape first: if we're stuck on a search-results page, the
          // most useful action is to navigate to a real result URL — synth
          // from a SERP is meaningless (it's just a list of links). Try this
          // before the synth recovery; if it succeeds, the next loop turn
          // starts on an actual content page.
          const serpEscape = await tryForceNavigateFromSerp(client, state);
          if (serpEscape.navigated) {
            resultText = `${resultText}\n\n--- SERP escape: ${serpEscape.summary} ---\nThe browser has been navigated for you. On the next turn, call browser_analyze_page to inspect the new page.`;
            state.history.push({ step, action: "serp_escape_navigate", result: serpEscape.summary });
            console.log(`📥 Result: ${resultText.slice(0, 160)}...`);
            await captureDebugScreenshot(client, step, "serp_escape_navigate");
            continue;
          }

          // Widget recovery: if the skill knows about interactive widgets on this page,
          // try to click the right one (cinema, date, movie, etc.) based on entities.
          const widgetRecovery = await tryWidgetActionRecovery(client, state, state.plan?.entities);
          if (widgetRecovery?.clicked) {
            resultText = `${resultText}\n\n--- Widget recovery: ${widgetRecovery.summary} ---`;
            state.history.push({ step, action: "widget_recovery_click", result: widgetRecovery.summary });
            console.log(`📥 Result: ${resultText.slice(0, 160)}...`);
            await captureDebugScreenshot(client, step, "widget_recovery_click");
            continue;
          }

          const recovered = await tryStuckLLMRecovery(
            client,
            state,
            goal,
            model,
            ollama,
          );
          if (recovered) {
            finalAnswer = recovered;
            console.log("\n==================================================");
            console.log("🎉 Goal Reached (emergency synth from current state)!");
            console.log("==================================================");
            console.log(finalAnswer);
            console.log("==================================================\n");
            break;
          }
        }
      } else {
        // --- Pre-flight argument validation ---
        // Catches the very common LLM failure mode "browser_interact({})" /
        // "browser_navigate({})" BEFORE the MCP layer returns a noisy zod
        // error. Three benefits over letting MCP fail:
        //   1. Specific repair hint per tool (which arg, which tool to call
        //      first to discover the right value).
        //   2. We can track consecutive empty-args calls and force a
        //      browser_analyze_page refresh after two in a row — that's the
        //      observed loop in the user logs ("interact({}) → get_content
        //      → interact({}) → ...").
        //   3. Saves an MCP round-trip on every wasted step.
        const argError = validateToolArgs(decision.action, (decision.arguments ?? {}) as Record<string, unknown>);
        if (argError) {
          state.consecutiveEmptyArgFailures += 1;
          // Show the ACTUAL args the LLM passed (truncated). Previously this
          // logged "({})" which was misleading when the args were the wrong
          // shape but non-empty (e.g. browser_extract_section({selectors:[...]})
          // vs the legacy section-name validator). The real args help debug
          // recurring shape mistakes.
          const argsPreview = JSON.stringify(decision.arguments ?? {}).slice(0, 200);
          console.warn(`⚠️ Tool args invalid (${state.consecutiveEmptyArgFailures} in a row): ${decision.action}(${argsPreview})`);

          // After 2 consecutive empty-args (or hallucinated-tool) failures the
          // LLM is clearly stuck. Prefer synthesizing a final answer from
          // already-collected state over re-analyzing the page — re-analyze
          // costs 60+s of LLM work and doesn't fix LLM DRIFT, only fixes
          // missing-interactives. If we have no analyzed state at all, fall
          // back to the old force-reanalyze behavior.
          if (
            state.consecutiveEmptyArgFailures >= 2 &&
            state.currentUrl &&
            state.currentUrl !== "about:blank"
          ) {
            // SERP escape first — same rationale as the hallucinated-tool
            // branch. The LLM keeps emitting `browser_navigate({})` or
            // `browser_interact({})` while we're on a Google SERP; instead
            // of force-reanalyzing the SERP (which gives the LLM the same
            // view it just had), pick the next un-visited result URL and
            // navigate there. The article page will give the next LLM turn
            // real content to work with.
            const serpEscape = await tryForceNavigateFromSerp(client, state);
            if (serpEscape.navigated) {
              resultText = `${argError}\n\n--- SERP escape: ${serpEscape.summary} ---\nThe browser has been navigated for you. On the next turn, call browser_analyze_page to inspect the new page.`;
              state.history.push({ step, action: "serp_escape_navigate", result: serpEscape.summary });
              console.log(`📥 Result: ${resultText.slice(0, 160)}...`);
              await captureDebugScreenshot(client, step, "serp_escape_navigate");
              continue;
            }

            // Widget recovery: if the skill knows about interactive widgets on this page,
            // try to click the right one (cinema, date, movie, etc.) based on entities.
            const widgetRecovery = await tryWidgetActionRecovery(client, state, state.plan?.entities);
            if (widgetRecovery?.clicked) {
              resultText = `${argError}\n\n--- Widget recovery: ${widgetRecovery.summary} ---`;
              state.history.push({ step, action: "widget_recovery_click", result: widgetRecovery.summary });
              console.log(`📥 Result: ${resultText.slice(0, 160)}...`);
              await captureDebugScreenshot(client, step, "widget_recovery_click");
              continue;
            }

            const recovered = await tryStuckLLMRecovery(
              client,
              state,
              goal,
              model,
              ollama,
            );
            if (recovered) {
              finalAnswer = recovered;
              console.log("\n==================================================");
              console.log("🎉 Goal Reached (emergency synth from current state)!");
              console.log("==================================================");
              console.log(finalAnswer);
              console.log("==================================================\n");
              break;
            }
            // No usable state to synthesize from → fall back to forcing a
            // fresh page analysis so the next LLM turn has a clean view.
            console.warn(`⚠️ Forcing browser_analyze_page(forceReanalyze=true) to break the empty-args loop.`);
            try {
              const refresh = await callTool(
                client,
                "browser_analyze_page",
                { maxChunks: 4, forceReanalyze: true },
                60_000,
              );
              resultText = `${argError}\n\n--- Forced page re-analysis (use interactives[] from this output to fill the required argument): ---\n${refresh.slice(0, 4000)}`;
            } catch (refreshErr: any) {
              resultText = `${argError}\n\n(Also tried to force-refresh page analysis but it failed: ${refreshErr.message})`;
            }
            state.consecutiveEmptyArgFailures = 0;
          } else {
            resultText = argError;
          }
          state.history.push({ step, action: decision.action, result: resultText });
          console.log(`📥 Result: ${resultText.slice(0, 160)}...`);
          await captureDebugScreenshot(client, step, decision.action);
          continue;
        }
        // Reset counter on any well-formed tool call.
        state.consecutiveEmptyArgFailures = 0;

        console.log(`📞 Calling ${decision.action}...`);
        // browser_analyze_page involves many LLM calls — give it up to 10 minutes
        const toolTimeout = decision.action === "browser_analyze_page" ? 600_000 : 60_000;
        try {
          resultText = await callTool(client, decision.action, decision.arguments || {}, toolTimeout);
        } catch (err: any) {
          resultText = `Tool error: ${err.message}`;
        }
      }

      let toolSucceeded = true;

      // --- Cinema-selection safety net for browser_evaluate_js drift ---
      // The LLM often hand-writes broken JS with nested quotes when trying to
      // filter for a cinema name. Detect (a) a JS syntax/tool error OR
      // (b) an empty result array during a cinema-selection subtask and
      // deterministically click the target cinema via text match (with
      // diacritic normalisation) before continuing.
      if (decision.action === "browser_evaluate_js") {
        const currentSubTask = state.plan?.subTasks[state.currentSubTaskIndex];
        const subTaskText = `${currentSubTask?.title ?? ""} ${currentSubTask?.intent ?? ""} ${currentSubTask?.successCriteria ?? ""}`.toLowerCase();
        const isCinemaSelectionTask =
          /cinema|theatre|theater|site|rạp|rap|tan\s*phu/.test(subTaskText) ||
          state.currentSubTaskIndex >= (state.plan?.subTasks.length ?? 0) - 2;
        let jsFailedOrEmpty = false;
        if (resultText.startsWith("Error:") || resultText.startsWith("Tool error:")) {
          jsFailedOrEmpty = true;
        } else {
          try {
            const p = JSON.parse(resultText);
            if (Array.isArray(p?.result) && p.result.length === 0) jsFailedOrEmpty = true;
          } catch {
            jsFailedOrEmpty = true;
          }
        }
        if (isCinemaSelectionTask && jsFailedOrEmpty) {
          const clickRecovery = await tryClickByCinemaTextRecovery(client, state, state.plan?.entities);
          if (clickRecovery?.clicked) {
            const recoveryText = `Recovery: ${clickRecovery.summary}. Re-run browser_analyze_page(forceReanalyze=true) to confirm cinema-focused state.`;
            state.history.push({ step, action: "cinema_recovery_click", result: recoveryText });
            console.log(`📥 Result: ${recoveryText.slice(0, 160)}...`);
            await captureDebugScreenshot(client, step, "cinema_recovery_click");
            continue;
          }
        }
      }

      // --- Parse results and update state ---
      try {
        const parsed = JSON.parse(resultText);
        if (parsed.isError) {
          toolSucceeded = false;
        }
        if (decision.action === "browser_interact" && parsed.success === false) {
          toolSucceeded = false;
        }

        if (decision.action === "browser_navigate" || decision.action === "browser_search") {
          // Reset page context for new page
          state.currentUrl = parsed.finalUrl || parsed.pageUrl || parsed.url || state.currentUrl;

          // Load skill for this domain (used for junk pattern checking)
          try {
            const domain = state.currentUrl.split("://")[1]?.split("/")[0];
            if (domain) {
              state.skill = skillManager.loadSkill(domain);
              if (state.skill && state.skill.junkUrlPatterns && state.skill.junkUrlPatterns.length > 0) {
                console.log(`🛡️ Loaded skill for ${domain}: ${state.skill.junkUrlPatterns.length} junk patterns`);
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
              `📦 Focused content spilled: ${state.focusedContentChars} chars across ${state.focusedContentChunkCount} chunks (${state.focusedContentChunkChars} chars/chunk), preview in memory.`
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

            for (const el of parsed.interactives) {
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
            const remaining = parsed.interactives.filter(
              (el: any) => !dateTabSelectors.has(el.cssSelector),
            );
            goalKeywords = extractGoalKeywords(goal);
            const remainingWithScores = remaining.map((el: any) => ({
              el,
              score: scoreInteractiveElement(el, goalKeywords)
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
            console.log(`🎯 Auto-stored ${topInteractives.length}/${parsed.interactives.length} interactive widget selectors (real ids/onclick/data-* from the live DOM).`);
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

      console.log(`📥 Result: ${resultText.slice(0, 120)}...`);
      const finalSignature = `${decision.action}:${JSON.stringify(decision.arguments || {})}`;
      const finalNormalizedSignature = `${computeNormalizedSignature(decision)}::${state.currentUrl}::ic=${state.interactionCount}`;
      state.history.push({ step, action: decision.action, result: resultText, signature: finalSignature, normalizedSignature: finalNormalizedSignature });
      state.lastActionSignature = finalSignature;

      // --- Post-tool: advance sub-task when LLM requested it ---
      // Advancement happens AFTER the tool returns so the tool result is already
      // recorded and visible in the next step's history/context.
      if (toolSucceeded && decision.advance_subtask && state.plan && state.plan.subTasks.length > 0) {
        const currentSubTask = state.plan.subTasks[state.currentSubTaskIndex];
        if (currentSubTask) {
          const quality = getNewsQualityStatus(state, goal);
          const isFinalSubTask = state.currentSubTaskIndex >= state.plan.subTasks.length - 1;
          const canEnforceNewsThreshold = state.currentSubTaskIndex > 0 && shouldEnforceNewsCollectionThreshold(currentSubTask);
          if (quality.shortfall && !isFinalSubTask && canEnforceNewsThreshold) {
            console.warn(`⚠️ Blocking sub-task advance: only ${quality.foundItemCount}/${quality.requestedItemCount} news items collected.`);
            const recovery = await attemptNewsListingRecovery(client, state, goal);
            state.history.push({ step, action: "blocked_advance_subtask", result: recovery.summary });
            console.log(`🔁 ${recovery.summary}`);
            // After a SUCCESSFUL recovery the threshold may now be satisfied.
            // If so, advance the sub-task immediately so the next step's
            // chunked-builder / deep-research final-step shortcuts can fire —
            // otherwise the executor sits on the same sub-task forever, asks
            // the LLM to handle a too-large prompt, and dies on JSON parse.
            const postRecoveryQuality = getNewsQualityStatus(state, goal);
            if (recovery.recovered && !postRecoveryQuality.shortfall) {
              const subtaskResult = String(decision.subtask_result ?? "completed (via news listing recovery)");
              console.log(`✅ Sub-task ${state.currentSubTaskIndex + 1} auto-advanced after recovery: "${currentSubTask.title}" → ${subtaskResult}`);
              state.completedSubTasks.push(currentSubTask);
              state.currentSubTaskIndex++;
              state.subTaskStepCount = 0;
              state.subTaskFailureCount = 0;
              if (!state.collectedData.includes(subtaskResult) && subtaskResult !== "completed") {
                state.collectedData.push(`✅ ${currentSubTask.title}: ${subtaskResult}`);
              }
            }
            continue;
          }
          const goalForVideoMetrics = state.plan?.sanitizedGoal ?? goal;
          const subTaskText = `${currentSubTask.title} ${currentSubTask.intent} ${currentSubTask.successCriteria}`.toLowerCase();
          const isMetricsSubTask = /likes?|views?|release\s*date|metrics|video/.test(subTaskText);
          if (isVideoMetricsGoal(goalForVideoMetrics) && isMetricsSubTask) {
            const evidenceBlob = `${state.focusedContent}\n${state.collectedData.join("\n")}\n${resultText}`;
            if (!hasVideoMetricsEvidence(evidenceBlob)) {
              console.warn("⚠️ Blocking sub-task advance: missing concrete likes/views/release-date evidence.");
              state.history.push({
                step,
                action: "blocked_advance_subtask",
                result: "Advance blocked — extract concrete likes, views, and release date first (watch page + OCR/JS if needed).",
              });
              continue;
            }
          }

          // --- Generic evidence verification for SPA workflows ---
          // Block advance if the sub-task requires specific interactions (select/filter/click)
          // but the expected entities/signals are not yet present in the page
          const evidenceCheck = verifySubTaskEvidence(currentSubTask, state, state.plan?.entities);
          const isSPASubTask =
            /select|filter|pick|choose|open|click|interact/.test(
              `${currentSubTask.title} ${currentSubTask.intent}`.toLowerCase(),
            ) &&
            (state.plan?.outputSpec?.requiresInteraction === true || /cinema|showtime|date|schedule|booking/.test(subTaskText));
          if (!evidenceCheck.ok && isSPASubTask) {
            console.warn(`⚠️ Blocking sub-task advance: ${evidenceCheck.reason}`);

            const isModalTask = isModalOrBookingSubTaskText(
              `${currentSubTask.title} ${currentSubTask.intent} ${currentSubTask.successCriteria}`,
            );
            const isShowtimeExtractionTask = /\bextract\b|\blist\b|all\s+available\s+showtimes|final\s+showtime/.test(
              `${currentSubTask.title} ${currentSubTask.intent} ${currentSubTask.successCriteria}`.toLowerCase(),
            );
            if (isModalTask) {
              const recovery = await tryWidgetActionRecovery(client, state, state.plan?.entities, {
                preferModalOpen: true,
              });
              if (recovery?.clicked) {
                state.history.push({
                  step,
                  action: "blocked_advance_subtask",
                  result: `Advance blocked — ${evidenceCheck.reason}. Recovery click: ${recovery.summary}`,
                });
                continue;
              }
            }
            if (isShowtimeExtractionTask) {
              const recovery = await tryWidgetActionRecovery(client, state, state.plan?.entities, {
                preferDateSelection: true,
              });
              if (recovery?.clicked) {
                state.history.push({
                  step,
                  action: "blocked_advance_subtask",
                  result: `Advance blocked — ${evidenceCheck.reason}. Recovery click: ${recovery.summary}`,
                });
                continue;
              }
            }

            state.history.push({
              step,
              action: "blocked_advance_subtask",
              result: `Advance blocked — ${evidenceCheck.reason}`,
            });
            continue;
          }

          const subtaskResult = String(decision.subtask_result ?? "completed");
          console.log(`\n✅ Sub-task ${state.currentSubTaskIndex + 1} done: "${currentSubTask.title}" → ${subtaskResult}`);
          state.completedSubTasks.push(currentSubTask);
          state.currentSubTaskIndex++;
          state.subTaskStepCount = 0;
          state.subTaskFailureCount = 0;
          if (!state.collectedData.includes(subtaskResult) && subtaskResult !== "completed") {
            state.collectedData.push(`✅ ${currentSubTask.title}: ${subtaskResult}`);
          }
        }
      }

      // --- Post-tool: sub-task budget / failure re-plan guard ---
      if (state.plan && state.plan.subTasks.length > 0) {
        const currentSubTask = state.plan.subTasks[state.currentSubTaskIndex];
        if (currentSubTask) {
          state.subTaskStepCount++;
          const budgetExceeded = state.subTaskStepCount > currentSubTask.stepBudget + 2; // +2 tolerance
          if (budgetExceeded) {
            state.subTaskFailureCount++;
            console.warn(`⚠️ Sub-task "${currentSubTask.title}" over budget (${state.subTaskStepCount}/${currentSubTask.stepBudget} steps). Failure count: ${state.subTaskFailureCount}`);

            const maxReplanCount = 2;
            if (state.subTaskFailureCount >= 2 && state.plan.replanCount < maxReplanCount) {
              console.warn(`🔄 Re-planning (attempt ${state.plan.replanCount + 1}/${maxReplanCount})...`);
              try {
                const newPlan = await planGoal({
                  goal,
                  model,
                  ollama,
                  replanCount: state.plan.replanCount + 1,
                  maxReplanCount,
                  completedSubTaskIds: state.completedSubTasks.map((st) => st.id),
                });
                state.plan = newPlan;
                state.currentSubTaskIndex = 0;
                state.subTaskStepCount = 0;
                state.subTaskFailureCount = 0;
                console.log(`✅ Re-plan ready: ${newPlan.subTasks.length} remaining sub-tasks`);
              } catch (replanErr: any) {
                console.warn(`⚠️ Re-plan failed (${replanErr.message}), continuing with collected data.`);
              }
            }
          }
        }
      }

      // Capture screenshot
      await captureDebugScreenshot(client, step, decision.action);
    }
  } finally {
    // Run post-eval evaluator and self-correction retry (if enabled and score is low)
    if (doEvaluate && finalAnswer && state.plan) {
      const durationMs = Date.now() - startTimeMs;
      try {
        console.log("\n📊 Post-run evaluation...");
        const evalReport = evaluateRunHeuristic({
          answer: finalAnswer,
          goal: state.plan.sanitizedGoal || goal,
          expectedItemCount: state.plan.outputSpec.itemCount ?? undefined,
          currentUrl: state.currentUrl,
          collectedDataCount: state.collectedData.length,
        });

        // Print summary
        console.log(`📊 Run score: ${evalReport.score.toFixed(2)} — ${evalReport.itemCount} items, ${evalReport.junkItems.length} junk, ${evalReport.duplicateUrls.size} duplicates`);
        if (evalReport.notes.length > 0) {
          evalReport.notes.forEach((note) => console.log(`   • ${note}`));
        }

        finalAnswerClean = finalAnswer;
        let usedRetry = false;

        const expectedCount = state.plan.outputSpec.itemCount ?? undefined;
        const hasCoverageShortfall = typeof expectedCount === "number"
          ? evalReport.itemCount < Math.max(1, Math.ceil(expectedCount * 0.8))
          : false;

        if ((evalReport.score < 0.75 || hasCoverageShortfall || evalReport.junkItems.length > 0) && !state.evaluationRetried) {
          console.log(`\n🔁 Retrying final answer: score=${evalReport.score.toFixed(2)}, shortfall=${hasCoverageShortfall}, junk=${evalReport.junkItems.length}...`);
          state.evaluationRetried = true;

          try {
            const cleanedData = state.collectedData.filter(
              (line) =>
                !line.startsWith("Found:") ||
                !evalReport.junkItems.some((junkItem) => line.includes(junkItem.url || ""))
            );

            if (cleanedData.length < state.collectedData.length || hasCoverageShortfall || evalReport.score < 0.75) {
              const isNewsGoalForRetry = !!(state.plan && /news|article|list|summarize|find/i.test(state.plan.sanitizedGoal || goal));
              const built = await buildChunkedAnswer({
                goal: state.plan.sanitizedGoal || goal,
                collectedData: cleanedData,
                model,
                ollama,
                batchSize: 5,
                includeIntro: false,
                maxItems: state.plan.outputSpec.itemCount ?? null,
                format: state.plan.outputSpec.format === "table" ? "table" : "list",
                requireUrl: isNewsGoalForRetry,
                onProgress: (msg) => console.log(`   ${msg}`),
              });

              if (built && built.answer.length > 0) {
                // Re-evaluate the cleaned answer
                const cleanEval = evaluateRunHeuristic({
                  answer: built.answer,
                  goal: state.plan.sanitizedGoal || goal,
                  expectedItemCount: state.plan.outputSpec.itemCount ?? undefined,
                  currentUrl: state.currentUrl,
                });

                if (cleanEval.score > evalReport.score) {
                  console.log(`\n✅ Retry successful: score improved from ${evalReport.score.toFixed(2)} → ${cleanEval.score.toFixed(2)}`);
                  console.log("\n==================================================");
                  console.log("🎉 Final Answer (Retried)");
                  console.log("==================================================");
                  console.log(built.answer);
                  console.log("==================================================\n");
                  finalAnswerClean = built.answer;
                  usedRetry = true;
                  evalReport.score = cleanEval.score;
                  evalReport.itemCount = cleanEval.itemCount;
                  evalReport.junkItems = cleanEval.junkItems;
                } else {
                  console.log(`⚠️ Retry did not improve score (${cleanEval.score.toFixed(2)}), keeping original`);
                }
              }
            }
          } catch (retryErr: any) {
            console.warn(`⚠️ Self-correction retry failed: ${retryErr.message}`);
          }
        }

        // Log the run if enabled
        const domain = state.currentUrl.split("://")[1]?.split("/")[0] ?? "unknown";
        const runEntry: RunLogEntry = {
          timestamp: new Date().toISOString(),
          goal,
          sanitizedGoal: state.plan.sanitizedGoal,
          domain,
          strategy: state.plan.strategy,
          itemCount: evalReport.itemCount,
          expectedCount: evalReport.expectedCount,
          junkCount: evalReport.junkItems.length,
          heuristicScore: evalReport.score,
          finalScore: evalReport.score,
          durationMs,
          evaluatorVersion: "heuristic",
          hadRetry: usedRetry,
          retryCount: usedRetry ? 1 : 0,
        };

        if (llmEvaluate) {
          // Optionally run LLM-judge on borderline scores
          try {
            // LLM judge skipped for now in this release to keep Q4 RAM headroom
            // Can enable with: if (evalReport.score >= 0.4 && evalReport.score < 0.8)
          } catch {
            // Silently ignore LLM-judge errors
          }
        }

        const learningGoal = state.plan.sanitizedGoal || goal;
        if (isNewsCollectionGoal(learningGoal) && evalReport.score >= 0.75 && !hasCoverageShortfall) {
          const parsedItems = parseNumberedItemsWithUrl(finalAnswerClean || finalAnswer);
          const junkUrls = evalReport.junkItems
            .map((item) => item.url)
            .filter((url): url is string => !!url);
          const junkUrlSet = new Set(junkUrls.map((url) => normalizeUrlForDistinctness(url)));
          const successfulUrls = parsedItems
            .map((item) => item.url)
            .filter((url): url is string => !!url)
            .filter((url) => !junkUrlSet.has(normalizeUrlForDistinctness(url)));

          if (successfulUrls.length > 0 || junkUrls.length > 0) {
            const learned = skillManager.recordRunUrlOutcomes(domain, {
              successfulUrls,
              junkUrls,
            });
            if (learned.articlePatternsAdded > 0 || learned.junkPatternsAdded > 0) {
              console.log(
                `🧠 Learned URL patterns for ${domain}: +${learned.articlePatternsAdded} article, +${learned.junkPatternsAdded} junk patterns.`,
              );
            }
          }
        }

        appendRunLog(runEntry);
      } catch (evalErr: any) {
        console.warn(`⚠️ Post-run evaluation failed: ${evalErr.message}`);
      }
    }

    await client.close();
    console.log("\n🔒 Agent session closed.");
  }
}

function formatResult(action: string, parsed: any): string {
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

runAgent().catch((err) => {
  console.error("Fatal error:", err);
});
