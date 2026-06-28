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
3. browser_interact: { "action": "click"|"type"|"select"|"press", "target": "ID or selector", "value": "..." }  — interact with elements
4. browser_get_content: {}  — get current page markdown content (full page, use sparingly)
5. browser_screenshot: {}  — capture a screenshot
6. browser_evaluate_js: { "script": "..." }  — run JavaScript on the page
7. browser_analyze_page: { "maxChunks": 8 }  — analyze page structure, learn CSS selectors.
  - Force refresh mode: { "maxChunks": 8, "forceReanalyze": true } when cached selectors appear stale.
8. browser_ocr_chunk: { "region": { "x": 0, "y": 0, "width": 1920, "height": 200 } } — SMART: use OCR + semantic DOM chunking to read visual text and element bounding boxes. Use optional "region" to extract only a specific visual area. Great for reading video metadata, article stats, etc.
9. browser_extract_section: { "selectors": [".css-selector"] }  — extract ONLY specific sections.
10. complete: { "answer": "..." }  — finish and return the final answer

WORKFLOW RULES:
- When you use browser_search, the search results will be provided directly in the focused content. DO NOT call browser_analyze_page after browser_search.
- To visit a link from search results, use browser_navigate with the URL from the results. NEVER invent or guess URLs — only use URLs provided in search results.
- After navigating to a new non-search page → ALWAYS call browser_analyze_page OR browser_ocr_chunk first to understand the page structure.
- browser_analyze_page returns: pageType, contentSelectors, focusedContent (already extracted!), overallSummary, AND items[] (structured array of {headline, text, url, image, links} per matched element — these are your citable sources).
- browser_extract_section returns sections[] where each section has items[] with the same structured fields.
- browser_ocr_chunk returns: visual OCR text and semantic dom chunks with text, coordinates, and selectors.
- If focusedContent from browser_analyze_page has enough info → use it directly, don't call more tools.
- OCR FALLBACK: If browser_analyze_page returns less than 1000 chars of focusedContent on a page that should have visible content, try browser_ocr_chunk as a fallback — it reads text directly from the rendered screen.
- For subsequent reads of the same page → use browser_extract_section with the learned selectors.
- STALE SKILL GUARD: If browser_extract_section fails repeatedly (no matches / very low chars) on same page, call browser_analyze_page with forceReanalyze=true once.
- LOOP GUARD: Do not repeat the same browser_extract_section with identical args more than 2 times. Escalate to browser_analyze_page(forceReanalyze) then browser_ocr_chunk.
- Collect data incrementally; when you have all required data → call complete.
- NEVER call browser_get_content or browser_analyze_page more than once per page visit without navigating.
- STRICT COMPLETENESS: If the goal specifies a number of items (e.g., "10 news", "5 benchmarks"), you MUST list exactly that number of items in your final answer. Do not truncate, omit, or stop early. If the current focused content contains fewer items, use browser_extract_section or navigate to find more items before calling complete.
- SOURCE CITATIONS: Whenever items[] is present in tool output, your final answer MUST cite the source URL for each item (and include the image URL when available). Prefer the exact items[].url and items[].image values — never fabricate or rewrite URLs. Save each item's headline + url (and image when present) to the "remember" array so they survive across steps. Format the final answer so each numbered item shows: headline, brief description, Source: <url>, and Image: <url> when an image is available.

YOUTUBE TIPS:
- If the goal mentions YouTube or you need to find a YouTube video, use browser_search with site="youtube" to search directly on YouTube. This returns video URLs you can navigate to.
- On a YouTube watch page, browser_analyze_page or browser_ocr_chunk will capture view count, likes, description, and release date from the metadata area.
- NEVER navigate to a YouTube URL that you invented — always use URLs from search results.

Respond ONLY with JSON (no markdown fences, no preamble):
{
  "reasoning": "brief explanation",
  "action": "tool_name",
  "arguments": { ... },
  "remember": ["fact 1 to remember", "fact 2 to remember"] // optional list of facts to save in long-term memory
}

MEMORY RULES:
- Use the "remember" array to store key facts (like article summaries, metrics, values) you have discovered.
- These facts are preserved in "Collected Data So Far" across all future steps, even if you navigate or reset the page view.
- This lets you gather N items (e.g. 10 news) incrementally: search/read, remember some facts, then find more and remember those, until you have all N.
- When you have enough facts stored in memory to fulfill the goal, call complete and use them to construct your answer.`;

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
  lastActionSignature: string;
  forcedReanalyzeUrl: string;
  history: Array<{ step: number; action: string; result: string }>;
}

function buildPrompt(state: AgentState, step: number): string {
  const historyStr = state.history
    .slice(-5) // only last 5 steps to save tokens
    .map((h) => `Step ${h.step}: ${h.action} → ${h.result.slice(0, 250)}`)
    .join("\n") || "No actions yet.";

  const collected = state.collectedData.length > 0
    ? `\nCollected Data So Far (${state.collectedData.length} items):\n${state.collectedData.map((d, i) => `${i + 1}. ${d}`).join("\n")}`
    : "";

  const pageContext = state.overallSummary
    ? `Page Summary: ${state.overallSummary.slice(0, 300)}\nPage Type: ${state.currentPageType}\nContent Selectors: ${state.currentContentSelectors.join(", ") || "none learned yet"}`
    : `Current URL: ${state.currentUrl}`;

  const focusedBlock = state.focusedContent
    ? `\nFocused Page Content:\n${state.focusedContent.slice(0, 25000)}`
    : "";

  const dateStr = new Date().toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });

  return `Goal: ${goal}
Current Date: ${dateStr}
Step: ${step}/${maxSteps}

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
    lastActionSignature: "",
    forcedReanalyzeUrl: "",
    history: [],
  };

  try {
    for (let step = 1; step <= maxSteps; step++) {
      console.log(`\n--- 🌟 Step ${step} / ${maxSteps} ---`);

      const prompt = buildPrompt(state, step);

      console.log("🤔 Thinking...");
      let responseText = await ollama.generate({
        model,
        system: SYSTEM_PROMPT,
        prompt,
        temperature: 0.1,
        format: "json",
      });

      let decision: any;
      try {
        decision = cleanAndParseJson(responseText);
      } catch (err: any) {
        console.warn(`⚠️ First JSON parse attempt failed: ${err.message}`);
        // Ensure folder exists and log the raw string
        const failDir = path.join(repoRoot, "debug-json-failures");
        if (!fs.existsSync(failDir)) fs.mkdirSync(failDir, { recursive: true });
        const logPath1 = path.join(failDir, `step-${step}-attempt-1.txt`);
        fs.writeFileSync(logPath1, responseText, "utf8");
        console.warn(`📝 Raw response saved to: debug-json-failures/step-${step}-attempt-1.txt`);

        console.warn("🔄 Retrying to re-format response with local model...");
        try {
          responseText = await ollama.generate({
            model,
            system: `You are a JSON repair tool. You must ONLY output a valid JSON object matching the exact action schema: { "reasoning": "...", "action": "...", "arguments": {} }. Maintain the exact action and arguments from the input, but fix any JSON syntax errors (like unescaped quotes or missing braces). DO NOT invent new action names like "reformat" under any circumstances.`,
            prompt: `Re-format this as clean JSON, keeping the original action and reasoning:\n${responseText}`,
            temperature: 0.0,
            format: "json",
          });
          decision = cleanAndParseJson(responseText);
        } catch (retryErr: any) {
          const logPath2 = path.join(failDir, `step-${step}-attempt-2.txt`);
          fs.writeFileSync(logPath2, responseText, "utf8");
          console.error(`❌ Second JSON parse attempt failed: ${retryErr.message}`);
          console.error(`📝 Raw retry response saved to: debug-json-failures/step-${step}-attempt-2.txt`);
          throw retryErr; // crash or handle higher up
        }
      }

      // Normalization: if action is "complete" and answer is at root, move it to arguments
      if (decision.action === "complete" && decision.answer && !decision.arguments?.answer) {
        decision.arguments = { ...decision.arguments, answer: decision.answer };
      }

      // Record remembered facts into state memory
      if (Array.isArray(decision.remember)) {
        for (const fact of decision.remember) {
          const trimmed = String(fact).trim();
          if (trimmed && !state.collectedData.includes(trimmed)) {
            state.collectedData.push(trimmed);
          }
        }
        console.log(`🧠 Stored ${decision.remember.length} facts in memory. Total: ${state.collectedData.length}`);
      }

      console.log(`👉 ${decision.reasoning}`);
      console.log(`🎬 ${decision.action}(${JSON.stringify(decision.arguments || {})})`);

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

      // --- URL validation guard ---
      let resultText = "";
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

      // --- Parse results and update state ---
      try {
        const parsed = JSON.parse(resultText);

        if (decision.action === "browser_navigate" || decision.action === "browser_search") {
          // Reset page context for new page
          state.currentUrl = parsed.finalUrl || parsed.pageUrl || parsed.url || state.currentUrl;
          state.overallSummary = "";
          state.currentContentSelectors = [];
          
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
          console.log(`📍 Navigated to: ${state.currentUrl}`);

        } else if (decision.action === "browser_analyze_page") {
          // Full page analysis result — this is the key phase
          state.currentUrl = parsed.url || state.currentUrl;
          state.currentPageType = parsed.pageType || "other";
          state.currentContentSelectors = parsed.contentSelectors || [];
          state.overallSummary = parsed.overallSummary || parsed.sections?.map((s: any) => s.description).join("; ") || "";
          state.focusedContent = parsed.focusedContent || "";
          state.consecutiveExtractionFailures = 0;
          if (decision.arguments?.forceReanalyze) {
            state.forcedReanalyzeUrl = state.currentUrl;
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
          state.focusedContent = "";
          state.overallSummary = "";
          state.currentPageType = "unknown";
        }

        // Compact result for history
        resultText = formatResult(decision.action, parsed);

      } catch {
        // resultText is already plain text
      }

      console.log(`📥 Result: ${resultText.slice(0, 120)}...`);
      state.history.push({ step, action: decision.action, result: resultText });
      state.lastActionSignature = `${decision.action}:${JSON.stringify(decision.arguments || {})}`;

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
    default:
      return JSON.stringify(parsed).slice(0, 200);
  }
}

runAgent().catch((err) => {
  console.error("Fatal error:", err);
});
