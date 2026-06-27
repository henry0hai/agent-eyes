#!/usr/bin/env node

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as fs from "node:fs";
import { OllamaClient } from "../src/ai/ollama-client.js";

// Setup root directories
const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

// Parse command line arguments
const args = process.argv.slice(2);
const hasScreenshot = args.includes("--screenshot");
const goal = args.filter(a => a !== "--screenshot")[0] || "go to vnexpress.net, get 10 news articles, and write a short summary.";
const model = process.env.OLLAMA_MODEL || "gemma4:e4b-it-q4_K_M";
const maxSteps = 12;
const debugScreenshots = hasScreenshot || process.env.DEBUG_SCREENSHOTS === "true";

console.log(`🤖 Starting General Browser Agent`);
console.log(`🎯 Goal: "${goal}"`);
console.log(`🧠 Local Model: "${model}"`);
console.log(`📸 Debug Screenshots: ${debugScreenshots ? "ENABLED" : "DISABLED"}`);

const SYSTEM_PROMPT = `You are an AI Browser Agent driving a real web browser through tool calls to accomplish a goal.

At each step, you receive:
1. The current URL.
2. The current simplified page content (optimized HTML/Markdown).
3. The history of actions you have executed so far.

Your task is to analyze the current state and decide the NEXT action to perform.
You MUST respond with a JSON object in this exact schema, without any markdown wrappers or extra text:
{
  "reasoning": "brief explanation of why you are taking this action",
  "action": "browser_navigate" | "browser_search" | "browser_interact" | "browser_get_content" | "browser_screenshot" | "browser_evaluate_js" | "complete",
  "arguments": {
    // specify arguments for the tool, OR if action is "complete", specify:
    "answer": "your final detailed response to the user containing the results"
  }
}

Tool specifications:
1. browser_navigate: { "url": "https://..." }
2. browser_search: { "query": "..." }
3. browser_interact: { "action": "click" | "type" | "select" | "press", "target": "numeric ID or CSS selector", "value": "text to type/select", "key": "key to press" }
4. browser_get_content: {}
5. browser_screenshot: {}
6. browser_evaluate_js: { "script": "...", "restricted": true, "unsafe": false }

Rules:
- To click links or type in forms, use the interactive element IDs shown in the page content (e.g. "[ID: 1]" implies target "1").
- Check search engine results pages (like Google/Bing search results) very carefully! Often the search result snippets, titles, or direct answer cards contain the exact information you need (e.g. stock prices, current events, quick facts). If you find the answer directly in the search results page, call "complete" immediately with the answer instead of clicking or navigating further.
- Once you have successfully gathered all the information needed to answer the goal, call "complete" with your final answer.
- Always output JSON only. Do not add markdown codeblocks.`;

function cleanAndParseJson(raw: string): any {
  // Strip <think>...</think> block if present
  let cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();

  cleaned = cleaned
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/, "")
    .trim();

  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    throw new Error(`Invalid JSON output: ${raw}`);
  }

  return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
}

async function runAgent() {
  const ollama = new OllamaClient();
  if (!(await ollama.isAvailable())) {
    console.error("❌ Ollama server is not running! Make sure to start Ollama on your machine.");
    process.exit(1);
  }

  // Setup transport to launch the agent-eye MCP server
  const transport = new StdioClientTransport({
    command: "npx",
    args: ["tsx", "src/index.ts"],
    cwd: repoRoot,
    stderr: "inherit",
  });

  const client = new Client(
    { name: "general-browser-agent", version: "1.0.0" },
    { capabilities: {} }
  );

  await client.connect(transport);
  console.log("🔌 Connected to agent-eye MCP server!");

  const history: Array<{ step: number; action: string; result: string }> = [];
  let currentUrl = "about:blank";
  let currentContent = "No page loaded yet. You should navigate to a URL or search first.";

  try {
    for (let step = 1; step <= maxSteps; step++) {
      console.log(`\n--- 🌟 Step ${step} / ${maxSteps} ---`);

      // 1. Build prompt for the LLM
      const prompt = `Goal: ${goal}

Current URL: ${currentUrl}

Current Page Content Snapshot:
${currentContent.slice(0, 15000)}

Action History:
${history.map((h) => `Step ${h.step}: Call ${h.action} -> Result: ${h.result.slice(0, 300)}`).join("\n") || "No actions taken yet."}

What is the next action? Return ONLY the action JSON.`;

      // 2. Call Ollama
      console.log(`🤔 Thinking...`);
      const responseText = await ollama.generate({
        model,
        system: SYSTEM_PROMPT,
        prompt,
        temperature: 0.1,
      });

      // 3. Parse decision
      let decision;
      try {
        decision = cleanAndParseJson(responseText);
      } catch (err) {
        console.warn(`⚠️ Failed to parse LLM JSON response. Raw output:\n${responseText}`);
        console.log(`Retrying with explicit JSON instruction...`);
        const retryText = await ollama.generate({
          model,
          system: "You must output JSON only matching: { \"reasoning\": \"...\", \"action\": \"...\", \"arguments\": {} }",
          prompt: `Parse this broken output into the clean JSON format:\n${responseText}`,
          temperature: 0.0,
        });
        decision = cleanAndParseJson(retryText);
      }

      console.log(`👉 Reasoning: ${decision.reasoning}`);
      console.log(`🎬 Next Action: ${decision.action} (${JSON.stringify(decision.arguments || {})})`);

      if (decision.action === "complete") {
        console.log("\n==================================================");
        console.log("🎉 Goal Reached!");
        console.log("==================================================");
        console.log(decision.arguments?.answer || decision.reasoning);
        console.log("==================================================");
        break;
      }

      // 4. Call the MCP tool
      console.log(`📞 Executing tool ${decision.action}...`);
      let resultText = "";
      try {
        const result = await client.callTool({
          name: decision.action,
          arguments: decision.arguments || {},
        });

        const textContent = (result as any).content?.find((c: any) => c.type === "text")?.text;
        if ((result as any).isError) {
          resultText = `Error: ${textContent ?? "Unknown tool error"}`;
        } else if (textContent) {
          try {
            const parsed = JSON.parse(textContent);
            if (decision.action === "browser_get_content") {
              resultText = `Success: Retrieved page content (${parsed.content?.length || 0} chars). URL: ${parsed.activeUrl}. Interactive elements: ${Object.keys(parsed.interactiveMap || {}).length}`;
            } else {
              resultText = JSON.stringify(parsed, null, 2);
            }
          } catch {
            resultText = textContent;
          }
        } else {
          resultText = JSON.stringify(result, null, 2);
        }
      } catch (err: any) {
        resultText = `Tool invocation exception: ${err.message}`;
      }

      console.log(`📥 Result received (${resultText.length} chars)`);
      history.push({ step, action: decision.action, result: resultText });

      // 5. Update browser page context state
      try {
        const contentResult = await client.callTool({
          name: "browser_get_content",
          arguments: { format: "simplified-html", includeInteractiveMap: true },
        });
        
        const textContent = (contentResult as any).content?.find((c: any) => c.type === "text")?.text;
        if (textContent) {
          const payload = JSON.parse(textContent);
          currentUrl = payload.activeUrl || currentUrl;
          currentContent = payload.content || currentContent;
        }
      } catch (err) {
        // Continue if fetching page content fails
      }

      // 5b. Capture debugging screenshot if requested
      if (debugScreenshots) {
        try {
          const screenshotResult = await client.callTool({
            name: "browser_screenshot",
            arguments: { fullPage: false },
          });
          const imageItem = (screenshotResult as any).content?.find((c: any) => c.type === "image");
          if (imageItem && imageItem.data) {
            const dir = path.join(repoRoot, "debug-screenshots");
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            const filename = path.join(dir, `step-${step}-${decision.action}.png`);
            fs.writeFileSync(filename, Buffer.from(imageItem.data, "base64"));
            console.log(`📸 Debug screenshot saved: debug-screenshots/step-${step}-${decision.action}.png`);
          }
        } catch (err: any) {
          console.warn(`⚠️ Failed to capture debug screenshot: ${err.message}`);
        }
      }
    }
  } finally {
    await client.close();
    console.log("\n🔒 Client closed. Browser session cleaned up.");
  }
}

runAgent().catch((err) => {
  console.error("Fatal run error:", err);
});
