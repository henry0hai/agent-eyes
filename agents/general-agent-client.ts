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
import * as fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  evidenceUrlContext,
  extractFirstWatchUrlFromFocusedContent,
  getRememberedBookingButtonSelector,
  getShowtimeGoalStatus,
  hasVideoMetricsEvidence,
  isModalOrBookingSubTaskText,
  isNavigateAwayDuringExtraction,
  isOverlyGenericClickTarget,
  isVideoMetricsGoal,
  verifySubTaskEvidence,
} from "../src/ai/agent-evidence.js";
import { tryBuildFinalStepShortcut } from "../src/ai/agent-final-step.js";
import { computeNormalizedSignature } from "../src/ai/agent-loop-utils.js";
import { callTool } from "../src/ai/agent-mcp-call.js";
import { runPostRunEvaluation } from "../src/ai/agent-post-eval.js";
import { buildPrompt } from "../src/ai/agent-prompt-builder.js";
import {
  attemptNewsListingRecovery,
  pickBestSerpResultUrl,
  tryClickByCinemaTextRecovery,
  tryExtractShowtimesWithLLM,
  tryForceNavigateFromSerp,
  tryGoogleSearchDisambiguation,
  tryResolveMovieTitleMatch,
  tryStuckLLMRecovery,
  tryWidgetActionRecovery,
} from "../src/ai/agent-recovery.js";
import { SYSTEM_PROMPT } from "../src/ai/agent-system-prompt.js";
import { applyToolResult } from "../src/ai/agent-tool-result-handlers.js";
import { getNewsQualityStatus, type GeneralAgentState } from "../src/ai/general-agent-state.js";
import { planGoal } from "../src/ai/goal-planner.js";
import { shouldEnforceNewsCollectionThreshold } from "../src/ai/news-gathering.js";
import { OllamaClient } from "../src/ai/ollama-client.js";
import { SkillManager } from "../src/ai/skill-manager.js";
import { validateToolArgs } from "../src/ai/tool-arg-validator.js";
import { cleanAndParseJson } from "../src/utils/json-parse.js";

type AgentState = GeneralAgentState;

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

// SYSTEM_PROMPT now lives in src/ai/agent-system-prompt.ts
// callTool wrapper now lives in src/ai/agent-mcp-call.ts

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

// state helpers now live in src/ai/general-agent-state.ts
// recovery strategies (SERP escape, widget click, cinema-text click, stuck-LLM synth, news-listing retry)
// now live in src/ai/agent-recovery.ts

// keyword scoring & prompt-construction helpers now live in src/ai/agent-prompt-builder.ts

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
    extractStructuredTimeoutCount: 0,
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
    networkLogsCalledInSubtask: false, // Track if browser_get_network_logs was called for extraction sub-task
  };

  // ---------------------------------------------------------------------------
  // Load domain skill (if available) for junk URL pattern checking
  // ---------------------------------------------------------------------------
  const skillManager = new SkillManager();
  // We don't know the domain yet, so we'll load it after first navigation
  // For now, just initialize to null; it will be populated after we navigate

  // Tracking for post-run evaluation
  let finalAnswer = "";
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

      let prompt = buildPrompt(state, step, goal, maxSteps);

      let responseText = "";
      let attempts = 0;
      const maxGenerateAttempts = 3;
      let decision: any;

      // ----------------------------------------------------------------
      // Final-step shortcuts (chunked-answer builder + deep-research
      // fan-out). Both bypass single-call LLM synthesis when the final
      // sub-task has enough evidence. Implementation lives in
      // src/ai/agent-final-step.ts. If either produces a decision, skip
      // the regular LLM retry loop.
      // ----------------------------------------------------------------
      const shortcut = await tryBuildFinalStepShortcut({ state, goal, model, ollama, client });
      if (shortcut) {
        decision = shortcut;
        attempts = maxGenerateAttempts;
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

          // Tool normalization/rewriting mapper to recover from LLM top-level click/type/scroll/select hallucinations
          if (decision && typeof decision === "object") {
            const dec = decision as any;
            const action = String(dec.action || "").toLowerCase().trim();
            if (
              action === "click" || action === "click_link" || action === "browser_click" ||
              action === "type" || action === "browser_type" ||
              action === "select" || action === "hover" || action === "scroll" || action === "browser_scroll"
            ) {
              let normAction = "click";
              if (action.includes("type")) normAction = "type";
              else if (action.includes("select")) normAction = "select";
              else if (action.includes("hover")) normAction = "hover";
              else if (action.includes("scroll")) normAction = "scroll";

              console.log(`🪄 Rewriting hallucinated tool "${dec.action}" to "browser_interact" (${normAction}).`);
              dec.arguments = {
                action: normAction,
                target: dec.arguments?.target || dec.arguments?.selector || "",
                value: dec.arguments?.value || "",
                key: dec.arguments?.key || "",
              };
              dec.action = "browser_interact";
            }
          }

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
          prompt = buildPrompt(state, step, goal, maxSteps);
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
              state.networkLogsCalledInSubtask = false; // Reset for next sub-task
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
        let msg = `Error: This page was already analyzed. The page content and selectors are already available in your context. If you need to interact with dynamic elements, use browser_evaluate_js to inspect the DOM (e.g., document.querySelectorAll('.day')) or use browser_get_network_logs to discover API endpoints. Do NOT call browser_analyze_page again on the same page.`;
        const previousWidgets = state.collectedData
          .filter((f) => f.includes("Clickable widget:") || f.includes("Date tab:"))
          .slice(0, 15)
          .join("\n");
        if (previousWidgets) {
          msg += `\n\nHere are some of the known selectors found on this page during the previous analysis:\n${previousWidgets}`;
        }
        resultText = msg;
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
        const showtimeStatusForClickRecovery = getShowtimeGoalStatus(state, state.plan?.sanitizedGoal ?? goal);
        if (showtimeStatusForClickRecovery.requiresStrictEvidence && showtimeStatusForClickRecovery.missing.includes("cinema")) {
          const clickRecovery = await tryClickByCinemaTextRecovery(client, state, state.plan?.entities);
          if (clickRecovery?.clicked) {
            resultText = `Recovery: ${clickRecovery.summary}. Re-run browser_analyze_page to confirm the new page state.`;
            state.history.push({ step, action: "click_recovery", result: resultText });
            console.log(`📥 Result: ${resultText.slice(0, 120)}...`);
            await captureDebugScreenshot(client, step, "click_recovery");
            continue;
          }
        }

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

      // --- Guard: navigate-away during schedule extraction ---
      // The LLM sometimes clicks a detail-page link on a schedule/listing page,
      // which navigates AWAY from the schedule data. Detect this and rewrite
      // the decision to an in-place DOM extraction.
      {
        const currentSubTask = state.plan?.subTasks[state.currentSubTaskIndex];
        const subTaskText = `${currentSubTask?.title ?? ""} ${currentSubTask?.intent ?? ""}`;
        if (isNavigateAwayDuringExtraction(state, decision, subTaskText)) {
          // Extract the best search keyword from plan entities
          const entities = state.plan?.entities;
          const targetName = String(
            entities?.movies?.[0] ?? entities?.otherTargets?.[0] ?? "",
          ).toLowerCase();
          const searchKeyword = targetName
            ? targetName.split(/\s+/).filter(w => w.length > 2)[0] || targetName.slice(0, 10)
            : "";
          console.warn(
            `⚠️ Navigate-away guard: Blocked ${decision.action} (would leave schedule page). Rewriting to browser_evaluate_js DOM extraction${searchKeyword ? ` for "${searchKeyword}"` : ""}.`,
          );
          // Generic DOM search: find listing rows/sections, match by keyword,
          // extract time/link data. Works across different site structures.
          const kwFilter = searchKeyword
            ? `.find(e => e.textContent.toLowerCase().includes('${searchKeyword}'))`
            : `[0]`;
          decision = {
            reasoning: `Schedule page navigate-away blocked. Extracting schedule data from the current page DOM instead of navigating to a detail page.`,
            action: "browser_evaluate_js",
            arguments: {
              script:
                `return (() => {` +
                ` const rows = Array.from(document.querySelectorAll('section, article, [class*="item"], [class*="movie"], [class*="film"], [class*="event"], [class*="show"], li'));` +
                ` const hit = rows${kwFilter};` +
                ` if (!hit) return { found: false, allItems: rows.slice(0,15).map(e => (e.querySelector('h1,h2,h3,h4,a') || e).textContent.trim().slice(0,80)) };` +
                ` const links = Array.from(hit.querySelectorAll('a[href*="booking"],a[href*="tickets"],a[href*="seq"],a[href*="schedule"],.time,.showtime,.session-time,[class*="time"]'));` +
                ` const times = links.map(e => ({ text: e.textContent.trim(), href: e.getAttribute('href') || '' }));` +
                ` const title = (hit.querySelector('h1,h2,h3,h4,a') || hit).textContent.trim().slice(0,120);` +
                ` return { found: true, title, times, count: times.length };` +
                ` })()`,
            },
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
        "browser_extract_structured",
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

        // PRE-CALL GUARD: block browser_extract_structured if it has already timed out
        // This prevents wasting 60 seconds on a repeat timeout call
        if (decision.action === "browser_extract_structured" && state.extractStructuredTimeoutCount > 0) {
          resultText = `Error: browser_extract_structured blocked after ${state.extractStructuredTimeoutCount} timeout(s). The page is too large for LLM extraction. Use browser_get_network_logs to discover the schedule API endpoint, then call it via browser_evaluate_js fetch() instead.`;
          console.log(`🚫 Pre-call guard: ${resultText.slice(0, 120)}`);
        } else {
          console.log(`📞 Calling ${decision.action}...`);
          // browser_analyze_page involves many LLM calls — give it up to 10 minutes
          const toolTimeout = decision.action === "browser_analyze_page" ? 600_000 : 60_000;
          try {
            resultText = await callTool(client, decision.action, decision.arguments || {}, toolTimeout);
          } catch (err: any) {
            resultText = `Tool error: ${err.message}`;
          }
          // callTool never throws — detect timeout from the returned result string
          if (decision.action === "browser_extract_structured" && resultText.includes("timed out")) {
            state.extractStructuredTimeoutCount++;
            console.log(`⏱️ browser_extract_structured timeout #${state.extractStructuredTimeoutCount}. Further calls will be blocked.`);
          }

          // Track when browser_get_network_logs is called during extraction
          if (decision.action === "browser_get_network_logs") {
            const currentSubTask = state.plan?.subTasks[state.currentSubTaskIndex];
            const subTaskText = `${currentSubTask?.title ?? ""} ${currentSubTask?.intent ?? ""}`.toLowerCase();
            const isExtractionSubTask =
              /extract|find.*(?:showtime|schedule|time)|list.*(?:showtime|schedule)|get.*(?:showtime|schedule)|collect.*(?:showtime|schedule)/.test(subTaskText) &&
              !/navigate|go\s+to|open.*page/.test(subTaskText);
            if (isExtractionSubTask) {
              state.networkLogsCalledInSubtask = true;
              console.log(`📡 Marked: browser_get_network_logs called during extraction sub-task`);
            }
          }
        }
      }

      // --- ENFORCEMENT GUARD: browser_evaluate_js requires browser_get_network_logs first on extraction ---
      // On cinema/booking schedule pages, the CRITICAL RULE requires API discovery before DOM extraction.
      // Block browser_evaluate_js for extraction sub-tasks until browser_get_network_logs has been called.
      if (decision.action === "browser_evaluate_js") {
        const currentSubTask = state.plan?.subTasks[state.currentSubTaskIndex];
        const subTaskText = `${currentSubTask?.title ?? ""} ${currentSubTask?.intent ?? ""}`.toLowerCase();
        const isExtractionSubTask =
          /extract|find.*(?:showtime|schedule|time)|list.*(?:showtime|schedule)|get.*(?:showtime|schedule)|collect.*(?:showtime|schedule)/.test(subTaskText) &&
          !/navigate|go\s+to|open.*page|cinema|theatre/.test(subTaskText);

        if (isExtractionSubTask && !state.networkLogsCalledInSubtask) {
          resultText = `Error: browser_evaluate_js blocked until browser_get_network_logs is called first. CRITICAL RULE: On extraction sub-tasks, you MUST call browser_get_network_logs first to discover the API endpoint. Only if no API is found, then try extraction.`;
          console.log(`🚫 Enforcement guard: blocking browser_evaluate_js until network logs are checked (${resultText.slice(0, 120)}...)`);
          state.history.push({ step, action: decision.action, result: resultText });
          console.log(`📥 Result: ${resultText.slice(0, 160)}...`);
          await captureDebugScreenshot(client, step, decision.action);
          continue;
        }
      }

      // --- Deterministic network-log → fetch() follow-up for schedule pages ---
      // When browser_get_network_logs returns API entries during an extraction subtask,
      // automatically execute a fetch() to retrieve the data — don't leave it to the LLM.
      if (decision.action === "browser_get_network_logs") {
        const currentSubTask = state.plan?.subTasks[state.currentSubTaskIndex];
        const subTaskText = `${currentSubTask?.title ?? ""} ${currentSubTask?.intent ?? ""}`.toLowerCase();
        const isExtractionSubTask =
          /extract|find.*(?:showtime|schedule|time)|list.*(?:showtime|schedule)|get.*(?:showtime|schedule)/.test(subTaskText);
        if (isExtractionSubTask) {
          try {
            const logsPayload = JSON.parse(resultText);
            const logs: Array<{ url: string; method: string; resourceType: string }> = logsPayload?.logs ?? [];
            // Look for schedule/AJAX API endpoints
            const scheduleLog = logs.find((log) =>
              /ajax|schedule|showtime|cinema|film|movie|booking|ticket/i.test(log.url) &&
              (log.resourceType === "xhr" || log.resourceType === "fetch")
            );
            if (scheduleLog) {
              console.log(`🔌 Deterministic follow-up: found API endpoint in network logs: ${scheduleLog.url}`);
              const targetMovie = state.plan?.entities?.movies?.[0] ?? "";
              const fetchScript = `
                const response = await fetch(${JSON.stringify(scheduleLog.url)});
                const ct = response.headers.get('content-type') || '';
                let data;
                if (ct.includes('json')) {
                  data = await response.json();
                } else {
                  data = await response.text();
                }
                // Filter for movie if it's an array
                if (Array.isArray(data)) {
                  const keyword = ${JSON.stringify(targetMovie.toLowerCase())};
                  const filtered = keyword ? data.filter(item => JSON.stringify(item).toLowerCase().includes(keyword)).slice(0, 20) : data.slice(0, 20);
                  return { source: ${JSON.stringify(scheduleLog.url)}, count: data.length, results: filtered };
                }
                // If it's an object, return it directly (truncated)
                if (typeof data === 'object' && data !== null) {
                  const str = JSON.stringify(data).slice(0, 4000);
                  return { source: ${JSON.stringify(scheduleLog.url)}, data: JSON.parse(str) };
                }
                return { source: ${JSON.stringify(scheduleLog.url)}, text: String(data).slice(0, 2000) };
              `;
              const fetchResult = await callTool(client, "browser_evaluate_js", { script: fetchScript.trim(), restricted: false, unsafe: true }, 30_000);
              if (!fetchResult.startsWith("Error:")) {
                resultText = fetchResult;
                console.log(`✅ Deterministic API fetch succeeded (${fetchResult.length} chars)`);
              } else {
                console.warn(`⚠️ Deterministic fetch failed: ${fetchResult.slice(0, 100)}`);
              }
            }
          } catch {
            // ignore parse errors
          }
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
        const subTaskText = currentSubTask
          ? `${currentSubTask.title} ${currentSubTask.intent ?? ""} ${currentSubTask.successCriteria ?? ""}`.toLowerCase()
          : (state.plan?.sanitizedGoal ?? goal).toLowerCase();
        const isCinemaSelectionTask =
          (/cinema|theatre|theater|site|rạp|rap|tan\s*phu/.test(subTaskText) ||
            (state.plan?.strategy === "movie-first" &&
              state.currentSubTaskIndex >= (state.plan?.subTasks.length ?? 0) - 2)) &&
          !/extract|list|showtime|timetable/i.test(subTaskText);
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

      // --- Showtime/schedule extraction empty-result recovery ---
      if (decision.action === "browser_evaluate_js") {
        const currentSubTask = state.plan?.subTasks[state.currentSubTaskIndex];
        const subTaskText = currentSubTask
          ? `${currentSubTask.title} ${currentSubTask.intent ?? ""}`.toLowerCase()
          : (state.plan?.sanitizedGoal ?? goal).toLowerCase();
        const isExtractionSubTask =
          /extract|find.*(?:showtime|schedule|time)|list.*(?:showtime|schedule)|get.*(?:showtime|schedule)|collect.*(?:showtime|schedule)/.test(subTaskText) &&
          !/navigate|go\s+to|open.*page/.test(subTaskText);

        if (isExtractionSubTask) {
          let isEmpty = false;
          if (resultText.startsWith("Error:") || resultText.startsWith("Tool error:")) {
            isEmpty = true;
          } else {
            try {
              const p = JSON.parse(resultText);
              const res = p.result;
              if (
                res === null ||
                res === undefined ||
                (Array.isArray(res) && res.length === 0) ||
                (typeof res === "object" && Object.keys(res).length === 0) ||
                res === ""
              ) {
                isEmpty = true;
              }
            } catch {
              isEmpty = true;
            }
          }

          if (isEmpty) {
            const targetMovie = state.plan?.entities?.movies?.[0];
            let resolvedTitle: string | null = null;
            if (targetMovie) {
              resolvedTitle = await tryResolveMovieTitleMatch(client, state, targetMovie, model, ollama);
              if (resolvedTitle && resolvedTitle.toLowerCase() !== targetMovie.toLowerCase()) {
                const scriptToRun = decision.arguments.script as string;
                const escapeRegex = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const targetMovieRegex = new RegExp(escapeRegex(targetMovie), 'gi');
                if (targetMovieRegex.test(scriptToRun)) {
                  const rewrittenScript = scriptToRun.replace(targetMovieRegex, resolvedTitle);
                  console.log(`🔄 Automatically retrying showtime query with resolved/translated title: "${resolvedTitle}"`);
                  try {
                    const retryResult = await callTool(client, "browser_evaluate_js", { script: rewrittenScript }, 20000);
                    if (!retryResult.startsWith("Error:")) {
                      const p = JSON.parse(retryResult);
                      const res = p.result;
                      if (res !== null && res !== undefined && !(Array.isArray(res) && res.length === 0) && !(typeof res === "object" && Object.keys(res).length === 0) && res !== "") {
                        isEmpty = false;
                        resultText = retryResult;
                        console.log("✨ Successfully recovered showtimes using resolved title.");
                      }
                    }
                  } catch (e: any) {
                    console.warn(`⚠️ Retry showtime query failed: ${e.message}`);
                  }
                }
              }
            }

            if (isEmpty) {
              const titleToUse = resolvedTitle || targetMovie;
              if (titleToUse) {
                // --- Targeted DOM extractor (tries known CGV + generic cinema selectors before LLM) ---
                const keyword = (resolvedTitle || targetMovie || "").toLowerCase();
                const targetedScript = `
                  return (() => {
                    // CGV-specific: .products-grid-movie .item contains movie+showtimes
                    const containers = Array.from(document.querySelectorAll(
                      '.products-grid-movie .item, .film-item, .film-list, .film-list > li, .schedule-item, .movie-schedule-row'
                    ));
                    const results = [];
                    for (const c of containers) {
                      const titleEl = c.querySelector('h3, h4, .film-title, .film-name, .movie-title, .product-name');
                      if (!titleEl) continue;
                      const titleText = titleEl.textContent.trim();
                      if (!titleText.toLowerCase().includes(${JSON.stringify(keyword)})) continue;
                      // Get showtimes: CGV uses .tab-showtime li a, fallback to time elements and any HH:MM links
                      const timeEls = c.querySelectorAll('.tab-showtime li a, .film-showtimes a, time, a[href*="booking"], a[href*="ticket"]');
                      const times = Array.from(timeEls).map(a => ({
                        time: (a.textContent || a.getAttribute('datetime') || '').trim(),
                        href: a.getAttribute('href') || ''
                      })).filter(t => /[0-9]{1,2}:[0-9]{2}/.test(t.time) || t.href.includes('booking'));
                      if (times.length > 0) {
                        results.push({ title: titleText, times: times.slice(0, 20) });
                      }
                    }
                    return results;
                  })()
                `;
                const targetedResult = await callTool(client, "browser_evaluate_js", { script: targetedScript.trim() }, 15_000);
                if (!targetedResult.startsWith("Error:")) {
                  try {
                    const p = JSON.parse(targetedResult);
                    const res = p?.result;
                    if (Array.isArray(res) && res.length > 0) {
                      isEmpty = false;
                      resultText = targetedResult;
                      console.log(`✨ Targeted DOM extractor found ${res.length} movie schedule(s).`);
                    }
                  } catch { /* continue */ }
                }

                if (isEmpty) {
                  const fallbackExtractResult = await tryExtractShowtimesWithLLM(client, titleToUse, model, ollama);
                  if (fallbackExtractResult) {
                    isEmpty = false;
                    resultText = fallbackExtractResult;
                  }
                }
              }
            }

            if (isEmpty) {
              const targetCinema = state.plan?.entities?.cinemas?.[0];
              if (targetMovie && targetCinema) {
                const disambiguation = await tryGoogleSearchDisambiguation(client, state, targetMovie, targetCinema);
                if (disambiguation.redirectedUrl) {
                  isEmpty = false;
                  resultText = JSON.stringify({
                    url: disambiguation.redirectedUrl,
                    result: [],
                    message: `Could not find "${targetMovie}" at the current location. Google search suggested this URL instead: ${disambiguation.redirectedUrl}. The browser has been navigated there. On the next turn, analyze the page to find showtimes.`,
                  });
                }
              }
            }
          }

          if (isEmpty) {
            console.warn("⚠️ Showtime extraction JS returned empty/failed. Running generic DOM fallback scraper...");
            try {
              const fallbackScript =
                `return (() => {` +
                ` const titles = Array.from(document.querySelectorAll('h1, h2, h3, h4, .movie-title, .film-title, .film-name, .product-name, [class*="title"], a'))` +
                `   .map(e => e.textContent.trim())` +
                `   .filter(t => t.length > 5 && t.length < 100)` +
                `   .slice(0, 30);` +
                ` const uniqueTitles = [...new Set(titles)];` +
                // Query <time> elements (HTML5) AND CGV-specific .tab-showtime selectors
                ` const timeEls = document.querySelectorAll('time, .tab-showtime li a, .film-showtimes a, .showtime a, .session-time a, [class*="showtime"] a, [class*="time"] a, a[href*="booking"], a[href*="ticket"]');` +
                ` const times = Array.from(timeEls)` +
                `   .map(e => ({ text: (e.textContent||e.getAttribute('datetime')||'').trim(), href: e.getAttribute('href')||'' }))` +
                `   .filter(t => t.text.length > 0 && t.text.length < 20)` +
                `   .slice(0, 40);` +
                ` return {` +
                `   visibleTitles: uniqueTitles,` +
                `   visibleTimes: times` +
                ` };` +
                `})()`;
              const fallbackResult = await callTool(client, "browser_evaluate_js", { script: fallbackScript }, 20000);
              const parsedFallback = JSON.parse(fallbackResult);
              const recoveryData = parsedFallback.result || {};
              const visibleTitles = recoveryData.visibleTitles || [];
              const visibleTimes = recoveryData.visibleTimes || [];

              // Update focusedContent so the LLM gets the full visible listing
              state.focusedContent =
                `Generic page dump (because your JS query returned empty/failed):\n` +
                `Visible titles/items on page:\n` +
                visibleTitles.map((t: string) => `- ${t}`).join("\n") +
                `\n\nVisible times/slots on page:\n` +
                visibleTimes.join(", ");

              resultText = JSON.stringify({
                originalResult: resultText.startsWith("{") ? JSON.parse(resultText) : resultText,
                message: "No matches found with your selectors. Current page dump contains these visible titles: " + visibleTitles.join(", "),
              });
            } catch (fallbackErr: any) {
              console.warn(`⚠️ Fallback scraper failed: ${fallbackErr.message}`);
            }
          }
        }
      }


      // --- Parse results and update state ---
      // The giant per-tool parse+state-mutation switch lives in
      // src/ai/agent-tool-result-handlers.ts. It returns a compact
      // resultText suitable for the history + a toolSucceeded flag used
      // by the sub-task advance logic below.
      ({ toolSucceeded, resultText } = applyToolResult({ state, decision, resultText, skillManager, goal }));
      evidenceUrlContext.currentUrl = state.currentUrl;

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
              state.networkLogsCalledInSubtask = false; // Reset for next sub-task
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
          if (
            decision.action === "browser_extract_section"
            && state.consecutiveExtractionFailures > 0
          ) {
            console.warn("⚠️ Blocking sub-task advance: extraction returned empty/low-quality content.");
            state.history.push({
              step,
              action: "blocked_advance_subtask",
              result: "Advance blocked — browser_extract_section returned empty/low-quality content; re-analyze and extract with concrete selectors.",
            });
            continue;
          }

          const evidenceCheck = verifySubTaskEvidence(currentSubTask, state, state.plan?.entities);
          const isSPASubTask =
            /select|filter|pick|choose|open|click|interact|navigate|goto|deep-?link|search\s+or\s+navigate/.test(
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
          state.networkLogsCalledInSubtask = false; // Reset for next sub-task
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
    // Post-run evaluation + self-correction retry + skill URL learning
    // lives in src/ai/agent-post-eval.ts. It only runs if evaluation is
    // enabled AND we produced a final answer.
    if (doEvaluate && finalAnswer && state.plan) {
      await runPostRunEvaluation({
        state,
        finalAnswer,
        goal,
        model,
        ollama,
        skillManager,
        startTimeMs,
        llmEvaluate,
      });
    }

    await client.close();
    console.log("\n🔒 Agent session closed.");
  }
}

runAgent().catch((err) => {
  console.error("Fatal error:", err);
});
