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
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as fs from "node:fs";
import { OllamaClient } from "../src/ai/ollama-client.js";
import { planGoal, type GoalPlan, type SubTask } from "../src/ai/goal-planner.js";
import { buildChunkedAnswer, extractFoundItems } from "../src/ai/chunked-answer-builder.js";
import { jsonrepair } from "jsonrepair";

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

const args = process.argv.slice(2);
const hasScreenshot = args.includes("--screenshot");
const goal = args.filter((a) => a !== "--screenshot")[0] ||
  "go to vnexpress.net, get 10 news articles, and write a short summary.";
const model = process.env.OLLAMA_MODEL || "gemma4:e4b-it-q4_K_M";
const maxSteps = 20;
const debugScreenshots = hasScreenshot || process.env.DEBUG_SCREENSHOTS === "true";

console.log(`🤖 Starting Smart Browser Agent (3-Phase)`);
console.log(`🎯 Goal: "${goal}"`);
console.log(`🧠 Local Model: "${model}"`);
console.log(`📸 Debug Screenshots: ${debugScreenshots ? "ENABLED" : "DISABLED"}`);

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
  const result = await client.callTool({ name, arguments: toolArgs }, undefined, options);
  const textContent = (result as any).content?.find((c: any) => c.type === "text")?.text;
  if ((result as any).isError) {
    return `Error: ${textContent ?? "Unknown tool error"}`;
  }
  return textContent ?? JSON.stringify(result);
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
const NAV_BOILERPLATE_PATTERNS = [
  /^(home|all|more|menu|search|login|logout|sign\s*in|sign\s*up|register|account|profile|cart|wishlist|help|support|faq|contact|about|privacy|terms|cookie|sitemap)$/i,
  /^(couldn['’]?t\s+play\s+content|playback\s+error|error\s*\d+|help\s*center)$/i,
  /^(coming\s*soon|now\s*showing|now\s*playing|see\s*more|view\s*all|read\s*more|next|previous|prev|back|skip)$/i,
  /^(en|vi|jp|ko|cn|fr|de|es|pt|ru|tr|it|ar)$/i,
  /^[\s\-\u2013\u2014|•·]*$/,
];

const JUNK_URL_PATTERNS = [
  /(^|\.)help\./i,
  /\/help(\/|$)/i,
  /\/support(\/|$)/i,
  /\/faq(\/|$)/i,
  /\/contact(\/|$)/i,
  /\/privacy(\/|$)/i,
  /\/terms(\/|$)/i,
  /\/cookie/i,
];

function isNavLikeHeadline(headline: string): boolean {
  const trimmed = headline.trim();
  if (trimmed.length < 8) return true;
  return NAV_BOILERPLATE_PATTERNS.some((re) => re.test(trimmed));
}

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

export function filterUsefulItems(
  items: Array<{ headline?: string; text?: string; url?: string }>,
  currentUrl: string,
): Array<{ headline?: string; text?: string; url?: string }> {
  return items.filter((item) => {
    const headline = (item.headline || item.text || "").trim();
    const bodyText = String(item.text ?? "").trim();
    if (!headline) return false;
    if (isNavLikeHeadline(headline)) return false;
    if (/couldn['’]?t\s+play\s+content|playback\s+error|error\s*\d+/i.test(`${headline} ${bodyText}`)) {
      return false;
    }
    const url = item.url;
    if (url && url === currentUrl) return false;
    if (url && JUNK_URL_PATTERNS.some((re) => re.test(url))) return false;
    return true;
  });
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
  overallSummary: string;       // page summary from analyzer
  collectedData: string[];      // accumulated facts/items across steps
  consecutiveExtractionFailures: number;
  consecutiveClickFailures: number;  // track repeated click failures on same page
  lastActionSignature: string;
  forcedReanalyzeUrl: string;
  analyzedUrls: Set<string>;    // URLs already analyzed (prevent repeated analyze_page)
  forceReanalyzeCount: Map<string, number>; // per-URL count of forceReanalyze=true calls
  interactionCount: number;     // track successful interactions to distinguish loop states
  history: Array<{ step: number; action: string; result: string; signature?: string; normalizedSignature?: string }>;
  // ── Goal-planner fields ──────────────────────────────────────────────────
  plan: GoalPlan | null;
  currentSubTaskIndex: number;
  subTaskStepCount: number;     // steps consumed by the current sub-task
  subTaskFailureCount: number;  // consecutive failures for the current sub-task
  completedSubTasks: SubTask[];
}

function clearStaleSelectors(state: AgentState) {
  state.collectedData = state.collectedData.filter(
    (fact) => !fact.startsWith("Clickable widget:") && !fact.startsWith("Date tab:") && !fact.startsWith("=== DATE/TIME TABS")
  );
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
  const focusedBlock = (!isFinalSummarizeStep && state.focusedContent)
    ? `\nFocused Page Content:\n${state.focusedContent.slice(0, 8000)}`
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
    overallSummary: "",
    collectedData: [],
    consecutiveExtractionFailures: 0,
    consecutiveClickFailures: 0,
    lastActionSignature: "",
    forcedReanalyzeUrl: "",
    analyzedUrls: new Set<string>(),
    forceReanalyzeCount: new Map<string, number>(),
    interactionCount: 0,
    history: [],
    plan: null,
    currentSubTaskIndex: 0,
    subTaskStepCount: 0,
    subTaskFailureCount: 0,
    completedSubTasks: [],
  };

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
        (wantsTabularOutput || (typeof requestedItemCount === "number" && requestedItemCount >= 3));
      if (canUseChunkedBuilder) {
        console.log(`📦 Final step has ${foundItemCount} items — using chunked answer builder (bypassing single-call LLM).`);
        try {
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
            throw err;
          }

          console.warn("🔄 Pruning context to free up tokens and retrying generation...");
          // 1. Truncate focused content in state
          if (state.focusedContent.length > 2000) {
            state.focusedContent = state.focusedContent.slice(0, 2000);
            console.warn(`🧹 Truncated focusedContent to 2000 chars.`);
          }
          // 2. Remove the oldest items in history
          if (state.history.length > 2) {
            state.history = state.history.slice(-2);
            console.warn(`🧹 Pruned history to last 2 steps.`);
          }
          // 3. Clear some collected data if it is huge
          if (state.collectedData.length > 20) {
            state.collectedData = state.collectedData.slice(-20);
            console.warn(`🧹 Pruned collectedData facts to last 20 items.`);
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

      console.log(`👉 ${decision.reasoning}`);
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
        console.log("\n==================================================");
        console.log("🎉 Goal Reached!");
        console.log("==================================================");
        console.log(decision.arguments?.answer || decision.reasoning);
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
      } else {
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
          } else {
            state.currentPageType = "unknown";
            state.focusedContent = "";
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
          state.consecutiveExtractionFailures = 0;
          state.analyzedUrls.add(state.currentUrl);  // track analyzed URLs
          if (decision.arguments?.forceReanalyze) {
            state.forcedReanalyzeUrl = state.currentUrl;
            state.forceReanalyzeCount.set(
              state.currentUrl,
              (state.forceReanalyzeCount.get(state.currentUrl) ?? 0) + 1,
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
            const filtered = filterUsefulItems(parsed.items, state.currentUrl);
            // Cap auto-stored items at the user-requested count (+2 safety margin)
            // so a goal like "list 5 news" never bloats memory with 10 items.
            const requested = state.plan?.outputSpec.itemCount ?? null;
            const capPerPage =
              typeof requested === "number" && requested > 0
                ? Math.min(requested + 2, 20)
                : 10;
            const toStore = filtered.slice(0, capPerPage);
            for (const item of toStore) {
              const snippet = item.text ? ` — ${String(item.text).slice(0, 200)}` : "";
              const itemFact = `Found: ${item.headline || item.text || 'item'}${snippet}${item.url ? ` (${item.url})` : ''}`;
              if (!state.collectedData.includes(itemFact)) {
                state.collectedData.push(itemFact);
              }
            }
            if (filtered.length > 0) {
              console.log(`🧠 Auto-stored ${toStore.length} item facts from page analysis (filtered ${parsed.items.length - filtered.length} junk${requested ? `, capped at ${capPerPage} per user request of ${requested}` : ""}).`);
            } else if (parsed.items.length > 0) {
              console.log(`🧹 Filtered out all ${parsed.items.length} items as junk (nav links / boilerplate).`);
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
            const monthNames = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
            const fullMonthNames = ["January","February","March","April","May","June","July","August","September","October","November","December"];
            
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

              const fact = `Date tab: ${human} → click selector "${el.cssSelector}"`
                + (el.onclick ? ` (onclick=${el.onclick})` : "");
              
              scoredDateTabs.push({ fact, selector: el.cssSelector, score, diffDays });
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
          console.log(`📝 Focused content: ${state.focusedContent.length} chars`);

        } else if (decision.action === "browser_extract_section") {
          // Targeted extraction — update focused content with the extracted sections
          const sections = parsed.sections || [];
          state.focusedContent = sections
            .filter((s: any) => s.content && s.content !== "(no elements matched)")
            .map((s: any) => `### ${s.selector}\n${s.content}`)
            .join("\n\n");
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

        } else if (decision.action === "browser_ocr_chunk") {
          state.focusedContent = `OCR Text:\n${parsed.ocrText}\n\nDOM Chunks:\n${JSON.stringify(parsed.domChunks, null, 2)}`;
          state.currentPageType = "ocr-analyzed";
          console.log(`👁️ OCR Chunking complete: ${parsed.domChunksCount} chunks found.`);
        } else if (decision.action === "browser_interact") {
          // After clicking, reset focused content to force re-read
          const prevUrl = state.currentUrl;
          state.currentUrl = parsed.currentUrl || state.currentUrl;
          state.focusedContent = "";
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
