import * as fs from "node:fs";
import { config } from "../config.js";
import { isShowtimeExtractionReady } from "./agent-evidence.js";
import { isNewsCollectionGoal } from "./general-agent-state.js";
import type { GeneralAgentState } from "./general-agent-state.js";

export function extractGoalKeywords(goal: string): string[] {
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

export function scoreInteractiveElement(el: any, keywords: string[]): number {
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

export function buildFocusedContentForPrompt(state: GeneralAgentState): string {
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

export function buildPrompt(
  state: GeneralAgentState,
  step: number,
  goal: string,
  maxSteps: number,
): string {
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
    // Detect if we're on a cinema schedule page during an extraction sub-task.
    // Inject a prominent warning to prevent the LLM from navigating away to a movie detail page.
    const subTaskLower = `${subTask.title} ${subTask.intent}`.toLowerCase();
    const isShowtimeExtractSubTask =
      /extract|find.*showtime|list.*showtime|showtime.*list|get.*showtime|collect.*showtime/.test(subTaskLower) &&
      !/navigate|go\s+to|open.*page/.test(subTaskLower);
    const onCinemaSchedulePage = isShowtimeExtractionReady(state);
    const cinemaPageWarning =
      isShowtimeExtractSubTask && onCinemaSchedulePage
        ? `
⚠ CINEMA PAGE WARNING: You are currently on a cinema schedule page (${state.currentUrl}). This page ALREADY contains the showtimes for ALL movies. DO NOT click any movie title link or navigate to a movie detail page — doing so will lose all schedule data. Instead, use browser_evaluate_js to find the target movie in the DOM by keyword and extract its showtimes directly from this page.
`
        : "";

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
${pendingTitles ? `Upcoming:\n${pendingTitles}` : ""}${cinemaPageWarning}
${
  isFinalSummarizeStep
    ? isNewsCollectionGoal(state.plan?.sanitizedGoal || goal)
      ? `\n⚠ FINAL STEP: You MUST call complete NOW with a real, detailed answer built from the \"Collected Data So Far\" section above (${state.collectedData.length} items collected). Do NOT write placeholder text like \"will be generated here\" — write the ACTUAL content the user asked for. The answer field MUST include EVERY item from the collected data (all ${state.collectedData.length}), each with its headline + brief description + Source URL. Do NOT stop after 3 or 5 — list ALL of them.`
      : `\n⚠ FINAL STEP: You have reached the final sub-task. If you have collected the specific information requested by the goal, call complete now with a direct, detailed answer containing the requested details (with direct source URLs where available). Do NOT include internal logs, navigation steps, mapping selectors, or unrelated items in your final answer.`
    : `\nWhen this sub-task is complete, add "advance_subtask": true to your JSON (optionally "subtask_result": "summary").`
}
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
