/**
 * Final-step decision shortcuts. When we're on the terminal sub-task with
 * enough gathered evidence, we bypass the normal single-call LLM synthesis
 * (which hits `num_predict` and silently truncates) with one of:
 *
 *   1. Chunked answer builder — fixed-size batches over `Found:` items,
 *      each with bounded input and bounded output.
 *   2. Deep-research fan-out  — visit top-N high-value sub-pages, micro-
 *      summarize each, then ONE bounded synthesis call.
 *
 * Returns a synthesized `complete` decision or `null` if neither shortcut
 * applies. The caller uses the returned decision directly and skips the
 * regular LLM retry loop.
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { isVideoMetricsGoal, itemsLookRelevant } from "./agent-evidence.js";
import { callTool } from "./agent-mcp-call.js";
import { buildChunkedAnswer, extractFoundItems } from "./chunked-answer-builder.js";
import { runDeepResearch } from "./deep-research.js";
import type { GeneralAgentState } from "./general-agent-state.js";
import type { OllamaClient } from "./ollama-client.js";

export interface FinalStepShortcutArgs {
  state: GeneralAgentState;
  goal: string;
  model: string;
  ollama: OllamaClient;
  client: Client;
}

export interface FinalStepDecision {
  reasoning: string;
  action: "complete";
  arguments: { answer: string };
}

const CHUNKED_THRESHOLD = 5;

/**
 * Try the chunked-answer builder shortcut. Returns a `complete` decision if
 * the builder produced non-empty output, otherwise null.
 */
async function tryChunkedAnswerShortcut(args: FinalStepShortcutArgs): Promise<FinalStepDecision | null> {
  const { state, goal, model, ollama } = args;
  const isFinalSubTask =
    state.plan !== null &&
    state.currentSubTaskIndex >= state.plan.subTasks.length - 1;
  const foundItemCount = extractFoundItems(state.collectedData).length;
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

  if (!canUseChunkedBuilder) return null;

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
      return {
        reasoning: `Chunked answer builder synthesized ${built.itemCount} items in ${built.llmCallCount} LLM calls.`,
        action: "complete",
        arguments: { answer: built.answer },
      };
    }
  } catch (chunkErr: any) {
    console.warn(`⚠️ Chunked answer builder failed: ${chunkErr.message}. Falling back to normal final-step LLM call.`);
  }
  return null;
}

/**
 * Try the deep-research fan-out shortcut for open-ended summary goals.
 * Returns a `complete` decision if the synth produced non-empty output,
 * otherwise null.
 */
async function tryDeepResearchShortcut(args: FinalStepShortcutArgs): Promise<FinalStepDecision | null> {
  const { state, goal, model, ollama, client } = args;
  const isFinalSubTask =
    state.plan !== null &&
    state.currentSubTaskIndex >= state.plan.subTasks.length - 1;
  const foundItemCount = extractFoundItems(state.collectedData).length;
  const goalForOutput = state.plan?.sanitizedGoal ?? goal;
  const asksVideoMetrics = isVideoMetricsGoal(goalForOutput);
  const wantsOpenEndedSummary =
    state.plan !== null &&
    !asksVideoMetrics &&
    (state.plan.outputSpec.format === "summary" || state.plan.outputSpec.format === "auto") &&
    (state.plan.outputSpec.itemCount === null || state.plan.outputSpec.itemCount === 0);
  const canRunDeepResearch =
    isFinalSubTask &&
    wantsOpenEndedSummary &&
    foundItemCount >= 3 &&
    !!state.currentUrl;

  if (!canRunDeepResearch) return null;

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
      return {
        reasoning: `Deep research visited ${built.pagesVisited} sub-pages and synthesized a structured summary.`,
        action: "complete",
        arguments: { answer: built.answer },
      };
    }
  } catch (deepErr: any) {
    console.warn(`⚠️ Deep research failed: ${deepErr.message}. Falling back to normal final-step LLM call.`);
  }
  return null;
}

/**
 * Try both final-step shortcuts in order (chunked answer → deep research)
 * and return the first synthesized decision, or null if neither applies.
 */
export async function tryBuildFinalStepShortcut(args: FinalStepShortcutArgs): Promise<FinalStepDecision | null> {
  const chunked = await tryChunkedAnswerShortcut(args);
  if (chunked) return chunked;
  return tryDeepResearchShortcut(args);
}
