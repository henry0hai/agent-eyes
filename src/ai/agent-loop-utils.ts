import { filterUsefulItems as filterNewsItems } from "./news-gathering.js";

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

export function filterUsefulItems(
  items: Array<{ headline?: string; text?: string; url?: string; urlConfidence?: "high" | "low" | "missing" }>,
  currentUrl: string,
  junkUrlPatterns?: string[],
  articleUrlPatterns?: string[],
  isNewsGoal?: boolean,
  hardRejectNewsUrlPatterns: string[] = [],
): Array<{ headline?: string; text?: string; url?: string; urlConfidence?: "high" | "low" | "missing" }> {
  return filterNewsItems(items, currentUrl, junkUrlPatterns, articleUrlPatterns, isNewsGoal, hardRejectNewsUrlPatterns);
}

export function computeNormalizedSignature(decision: { action: string; arguments?: Record<string, unknown> }): string {
  if (PAGE_STATE_ONLY_TOOLS.has(decision.action)) {
    return decision.action;
  }
  return `${decision.action}:${stableStringify(decision.arguments ?? {})}`;
}