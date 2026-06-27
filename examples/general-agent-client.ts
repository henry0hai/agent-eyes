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
1. browser_navigate: { "url": "https://..." }  — navigate to a URL
2. browser_search: { "query": "..." }  — search engine query
3. browser_interact: { "action": "click"|"type"|"select"|"press", "target": "ID or selector", "value": "..." }  — interact with elements
4. browser_get_content: {}  — get current page markdown content (full page, use sparingly)
5. browser_screenshot: {}  — capture a screenshot
6. browser_evaluate_js: { "script": "..." }  — run JavaScript on the page
7. browser_analyze_page: { "maxChunks": 8 }  — analyze page structure, learn CSS selectors.
8. browser_ocr_chunk: {} — SMART: use OCR to find visual text and DOM chunking to return element bounding boxes. Use this to find elements without relying on fragile CSS selectors.
9. browser_extract_section: { "selectors": [".css-selector"] }  — extract ONLY specific sections.
10. complete: { "answer": "..." }  — finish and return the final answer

WORKFLOW RULES:
- When you use browser_search, the search results will be provided directly in the focused content. DO NOT call browser_analyze_page after browser_search.
- To visit a link from search results, use browser_navigate with the URL. DO NOT use browser_interact to click search results.
- After navigating to a new non-search page → ALWAYS call browser_analyze_page OR browser_ocr_chunk first to understand the page structure.
- browser_analyze_page returns: pageType, contentSelectors, focusedContent (already extracted!), overallSummary.
- browser_ocr_chunk returns: visual OCR text and dom chunks with coordinates.
- If focusedContent from browser_analyze_page has enough info → use it directly, don't call more tools.
- For subsequent reads of the same page → use browser_extract_section with the learned selectors.
- Collect data incrementally; when you have all required data → call complete.
- NEVER call browser_get_content or browser_analyze_page more than once per page visit without navigating.

Respond ONLY with JSON (no markdown fences, no preamble):
{
  "reasoning": "brief explanation",
  "action": "tool_name",
  "arguments": { ... }
}`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function cleanAndParseJson(raw: string): any {
  let cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  cleaned = cleaned
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/, "")
    .trim();
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    throw new Error(`No JSON found in: ${raw}`);
  }
  
  let jsonSubStr = cleaned.slice(firstBrace, lastBrace + 1);
  
  // Escape raw control characters (like literal tabs or newlines) inside JSON string values
  jsonSubStr = jsonSubStr.replace(/"(?:\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"/g, (match) => {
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

  return JSON.parse(jsonSubStr);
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
  history: Array<{ step: number; action: string; result: string }>;
}

function buildPrompt(state: AgentState, step: number): string {
  const historyStr = state.history
    .slice(-5) // only last 5 steps to save tokens
    .map((h) => `Step ${h.step}: ${h.action} → ${h.result.slice(0, 250)}`)
    .join("\n") || "No actions yet.";

  const collected = state.collectedData.length > 0
    ? `\nCollected Data So Far (${state.collectedData.length} items):\n${state.collectedData.slice(-8).join("\n")}`
    : "";

  const pageContext = state.overallSummary
    ? `Page Summary: ${state.overallSummary.slice(0, 300)}\nPage Type: ${state.currentPageType}\nContent Selectors: ${state.currentContentSelectors.join(", ") || "none learned yet"}`
    : `Current URL: ${state.currentUrl}`;

  const focusedBlock = state.focusedContent
    ? `\nFocused Page Content:\n${state.focusedContent.slice(0, 12000)}`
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
      });

      let decision: any;
      try {
        decision = cleanAndParseJson(responseText);
      } catch {
        console.warn("⚠️ JSON parse failed, retrying...");
        responseText = await ollama.generate({
          model,
          system: `Output ONLY JSON: { "reasoning": "...", "action": "...", "arguments": {} }`,
          prompt: `Re-format this as clean JSON:\n${responseText}`,
          temperature: 0.0,
        });
        decision = cleanAndParseJson(responseText);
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

      // --- Execute tool ---
      console.log(`📞 Calling ${decision.action}...`);
      let resultText = "";
      // browser_analyze_page involves many LLM calls — give it up to 10 minutes
      const toolTimeout = decision.action === "browser_analyze_page" ? 600_000 : 60_000;
      try {
        resultText = await callTool(client, decision.action, decision.arguments || {}, toolTimeout);
      } catch (err: any) {
        resultText = `Tool error: ${err.message}`;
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
          console.log(`🔍 Extracted ${sections.length} sections, ${parsed.totalChars} total chars`);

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
