import { filterUsefulItems } from "./agent-loop-utils.js";
import { extractFoundItems } from "./chunked-answer-builder.js";
import type { GoalPlan, SubTask } from "./goal-planner.js";
import {
  collectHardRejectedNewsUrls,
  getFallbackNewsListingUrls as getFallbackListingUrls,
  getNewsCollectionStatus,
  getRequiredItemThreshold as getRequiredNewsItemThreshold,
  isNewsCollectionGoal as isNewsCollectionGoalHelper,
  truncateAtWordBoundary as truncateAtWordBoundaryHelper,
} from "./news-gathering.js";

export interface GeneralAgentState {
  currentUrl: string;
  currentPageType: string;
  currentContentSelectors: string[];
  focusedContent: string;
  focusedContentSpilled: boolean;
  focusedContentFile: string;
  focusedContentChars: number;
  focusedContentChunkChars: number;
  focusedContentChunkCount: number;
  overallSummary: string;
  collectedData: string[];
  consecutiveExtractionFailures: number;
  consecutiveClickFailures: number;
  consecutiveEmptyArgFailures: number;
  extractStructuredTimeoutCount: number; // Track browser_extract_structured timeouts
  networkLogsCalledInSubtask: boolean; // Track if browser_get_network_logs was called for extraction sub-task
  lastActionSignature: string;
  forcedReanalyzeUrl: string;
  analyzedUrls: Set<string>;
  forceReanalyzeCount: Map<string, number>;
  interactionCount: number;
  consecutiveSerpDrift: number;
  history: Array<{ step: number; action: string; result: string; signature?: string; normalizedSignature?: string }>;
  plan: GoalPlan | null;
  currentSubTaskIndex: number;
  subTaskStepCount: number;
  subTaskFailureCount: number;
  completedSubTasks: SubTask[];
  skill: any | null;
  evaluationRetried: boolean;
  newsListingRecoveryCount: number;
  structuredItems?: Record<string, any[]>; // Structured extraction results by template
}

export function createInitialGeneralAgentState(): GeneralAgentState {
  return {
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
    networkLogsCalledInSubtask: false,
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
    structuredItems: {},
  };
}

export function clearStaleSelectors(state: GeneralAgentState): void {
  state.collectedData = state.collectedData.filter(
    (fact) => !fact.startsWith("Clickable widget:") && !fact.startsWith("Date tab:") && !fact.startsWith("=== DATE/TIME TABS")
  );
}

export function isNewsCollectionGoal(goalText: string): boolean {
  return isNewsCollectionGoalHelper(goalText);
}

export function truncateAtWordBoundary(text: string, maxChars: number): string {
  return truncateAtWordBoundaryHelper(text, maxChars);
}

export function getRequestedItemCount(state: GeneralAgentState): number | null {
  const requested = state.plan?.outputSpec?.itemCount ?? null;
  return typeof requested === "number" && requested > 0 ? requested : null;
}

export function getRequiredItemThreshold(requestedItemCount: number | null): number | null {
  return getRequiredNewsItemThreshold(requestedItemCount);
}

export function getCollectedFoundItemCount(state: GeneralAgentState): number {
  return extractFoundItems(state.collectedData).length;
}

export function getNewsQualityStatus(state: GeneralAgentState, goalText: string) {
  return getNewsCollectionStatus({
    goalText: state.plan?.sanitizedGoal || goalText,
    requestedItemCount: getRequestedItemCount(state),
    foundItemCount: getCollectedFoundItemCount(state),
  });
}

export function ingestAnalyzeResult(
  state: GeneralAgentState,
  parsed: any,
  goalText: string,
): { storedCount: number; filteredCount: number; totalCount: number; rejectedNewsUrls: string[] } {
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
    return { storedCount: 0, filteredCount: 0, totalCount: 0, rejectedNewsUrls: [] };
  }

  const isNewsGoal = isNewsCollectionGoal(state.plan?.sanitizedGoal || goalText);
  const rejectedNewsUrls = collectHardRejectedNewsUrls(
    items,
    isNewsGoal,
    state.skill?.hardRejectNewsUrlPatterns || [],
  );
  const filtered = filterUsefulItems(
    items,
    state.currentUrl,
    state.skill?.junkUrlPatterns || [],
    state.skill?.articleUrlPatterns || [],
    isNewsGoal,
    state.skill?.hardRejectNewsUrlPatterns || [],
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
    rejectedNewsUrls,
  };
}

export function ingestNavigationResult(state: GeneralAgentState, parsed: any): void {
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

export function getFallbackNewsListingUrls(state: GeneralAgentState): string[] {
  return getFallbackListingUrls(state.currentUrl, state.skill);
}