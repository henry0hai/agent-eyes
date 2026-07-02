/**
 * Post-run evaluation, self-correction retry, run-log write, and skill
 * URL-pattern learning. Extracted from `agents/general-agent-client.ts` to
 * keep the main runner focused on the step loop.
 *
 * Behaviour is unchanged: same score thresholds, same retry gating, same
 * skill learning path. Only structural — the whole block used to live in
 * the `finally` of `runAgent()`.
 */

import { buildChunkedAnswer } from "./chunked-answer-builder.js";
import { isNewsCollectionGoal, type GeneralAgentState } from "./general-agent-state.js";
import type { OllamaClient } from "./ollama-client.js";
import {
  evaluateRunHeuristic,
  normalizeUrlForDistinctness,
  parseNumberedItemsWithUrl,
} from "./run-evaluator.js";
import { appendRunLog, type RunLogEntry } from "./run-log.js";
import type { SkillManager } from "./skill-manager.js";

export interface PostRunEvaluationArgs {
  state: GeneralAgentState;
  finalAnswer: string;
  goal: string;
  model: string;
  ollama: OllamaClient;
  skillManager: SkillManager;
  startTimeMs: number;
  llmEvaluate: boolean;
}

export async function runPostRunEvaluation(args: PostRunEvaluationArgs): Promise<void> {
  const { state, finalAnswer, goal, model, ollama, skillManager, startTimeMs, llmEvaluate } = args;
  if (!state.plan) return;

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

    console.log(`📊 Run score: ${evalReport.score.toFixed(2)} — ${evalReport.itemCount} items, ${evalReport.junkItems.length} junk, ${evalReport.duplicateUrls.size} duplicates`);
    if (evalReport.notes.length > 0) {
      evalReport.notes.forEach((note) => console.log(`   • ${note}`));
    }

    let finalAnswerClean = finalAnswer;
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
            !evalReport.junkItems.some((junkItem) => line.includes(junkItem.url || "")),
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
