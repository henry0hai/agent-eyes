/**
 * Run Evaluator — score agent runs to detect junk items and inform the learning loop.
 *
 * Heuristic Evaluator (fast, no LLM):
 *   - Scores 0-1 on coverage, URL validity, junk rate, distinct sources, hallucination markers.
 *   - Identifies junk items (nav-like headlines, single-segment hub URLs for news goals).
 *   - Detects duplicate URLs and missing source citations.
 *
 * LLM-as-Judge Evaluator (optional, gated by LLM_EVALUATE=true):
 *   - Uses a single batched LLM call to rate relevance, completeness, hallucination-free.
 *   - Higher quality signal but adds ~30-60s on 9B Q4 models.
 */

import type { OllamaClient } from "./ollama-client.js";

// ---------------------------------------------------------------------------
// Heuristic evaluator types and helpers
// ---------------------------------------------------------------------------

export interface ParsedAnswerItem {
  index: number;
  text: string;
  url: string;
}

export type UrlConfidence = "high" | "low" | "missing";

export interface HeuristicEvalReport {
  score: number; // 0-1
  itemCount: number;
  expectedCount?: number;
  junkItems: ParsedAnswerItem[];
  duplicateUrls: Set<string>;
  missingUrlCount: number;
  hasHallucinations: boolean;
  notes: string[];
}

export interface LlmEvalReport {
  score: number; // 0-1
  relevance: number; // 0-1
  completeness: number; // 0-1
  hallucination_free: number; // 0-1
  itemQuality: Map<number, "high" | "medium" | "low" | "junk">;
  urlValidity: Map<number, "valid" | "invalid" | "missing">;
  reasoning: string;
}

// ---------------------------------------------------------------------------
// Heuristic evaluator helpers (reused from tests/eval/agent-eval.test.ts)
// ---------------------------------------------------------------------------

export function parseNumberedItemsWithUrl(answer: string): ParsedAnswerItem[] {
  const out: ParsedAnswerItem[] = [];
  const lines = answer.split(/\r?\n/);
  let currentItem: ParsedAnswerItem | null = null;

  for (const line of lines) {
    const match = line.match(/^\s*(\d+)\.\s+(.*)$/);
    if (match) {
      if (currentItem) {
        out.push(currentItem);
      }
      currentItem = {
        index: Number(match[1]),
        text: match[2],
        url: "",
      };
    } else if (currentItem) {
      currentItem.text += "\n" + line;
    }
  }
  if (currentItem) {
    out.push(currentItem);
  }

  // Extract URLs from text
  for (const item of out) {
    const urlMatch = item.text.match(/https?:\/\/[^\s)>]+/i);
    item.url = urlMatch?.[0] ?? "";
    item.text = item.text.trim();
  }

  return out;
}

export function normalizeUrlForDistinctness(url: string): string {
  return url
    .toLowerCase()
    .replace(/#.*$/, "")
    .replace(/[?&](utm_[^=]+|ref|source)=[^&]*/g, "")
    .replace(/\?$/, "")
    .replace(/\/$/, "");
}

function isLikelyJunkNewsItem(item: ParsedAnswerItem, isNewsGoal: boolean): boolean {
  const t = item.text.toLowerCase();
  const u = item.url.toLowerCase();
  // Known low-signal artifacts
  if (t.includes("couldn\u2019t play content") || t.includes("couldn't play content")) return true;
  if (u.includes("help.") || u.includes("/help/")) return true;
  if (u.includes("/support/")) return true;
  if (!item.url && isNewsGoal) return true;

  // Generic section/category meta-description phrases in the item text.
  // These indicate the item is describing what a page section *is about*
  // rather than reporting actual news facts.
  if (isNewsGoal) {
    if (/\bthis\s+(?:section|page|category|area|hub)\s+(?:provides?|contains?|covers?|includes?|offers?|features?|presents?|shows?)/i.test(t)) return true;
    if (/\b(?:information|info)\s+(?:regarding|about|on|related\s+to)\b/i.test(t)
      && !/\b(?:said|told|reported|revealed|announced|confirmed|denied|warned)\b/i.test(t)) return true;
    if (/\bstay\s+(?:updated|informed|tuned)\b/i.test(t)) return true;
    if (/\b(?:browse|explore|discover)\s+(?:more|all|our|the)\b/i.test(t)) return true;
  }

  // Ad / promotional content markers
  if (/\bsponsored\b/i.test(t)) return true;
  if (/\badvertis(?:ement|ing)\b/i.test(t)) return true;
  if (/\bpromoted?\s+(?:content|post|article)\b/i.test(t)) return true;
  if (/\bquảng\s*cáo\b/i.test(t)) return true;
  if (/\btài\s*trợ\b/i.test(t)) return true;

  return false;
}

function matchesLearnedUrlPatterns(url: string, patterns?: string[]): boolean {
  if (!patterns || patterns.length === 0) return false;
  for (const pattern of patterns) {
    try {
      if (new RegExp(pattern, "i").test(url)) {
        return true;
      }
    } catch {
      // Ignore invalid regex patterns
    }
  }
  return false;
}

export function isLikelyArticleUrl(url: string, domain?: string, articleUrlPatterns?: string[]): boolean {
  try {
    if (matchesLearnedUrlPatterns(url, articleUrlPatterns)) {
      return true;
    }

    const u = new URL(url);
    const path = u.pathname;
    const hostname = u.hostname;
    const segments = path.split("/").filter(Boolean);

    // Bare domains/subdomains (homepage/landing pages) are never articles
    if (segments.length === 0) {
      return false;
    }

    // Reject common hub/section subdomains and paths
    if (/^(podcast|newsletter|video|photos?|gallery|stream)\./i.test(hostname)) {
      return false;
    }
    if (/\/(podcast|newsletter|video|videos|photo|photos|gallery|tag|tags|topic|topics|chu-de|chude)(\/|$)/i.test(path)) {
      return false;
    }
    if (/\/vne-go(\/|$)/i.test(path)) {
      return false;
    }
    if (/^\/(tin-moi-nhat(?:\.html?)?|latest|news|thoi-su)\/?$/i.test(path)) {
      return false;
    }

    // Accept URLs with numeric ID suffix
    if (/\d{5,}\.html?$/i.test(path)) return true;
    if (/\/\d{5,}(\/|$|\.html)/i.test(path)) return true;

    // Accept URLs with date segments (YYYY/MM or similar)
    if (/\/(19|20)\d{2}\/\d{1,2}\//.test(path)) return true;

    // Accept URLs with long article slug that includes numeric ID (common for news sites)
    // Pattern: slug + numeric string (5+ digits) + optional extension
    // Examples: /article-title-100260630113335529.htm, /slug-with-12345/
    if (/[a-z0-9\-]{8,}\d{5,}[a-z0-9\-]*(?:\.html?|\/)$/i.test(path)) return true;

    // Vietnamese news sites often use /section/slug-1234567.htm(.html)
    if (/\/[a-z0-9\-]+\/[a-z0-9\-]{8,}-\d{4,}\.(?:html?|htm)$/i.test(path)) return true;

    // Accept long slugs (20+ chars total, but must include digits for news)
    if (/\/[a-z0-9\-]{20,}(?:\.html?|\/)$/i.test(path)) {
      // Reject if it's just a short word slug without numeric ID
      if (!/\d{4,}/.test(path)) return false;
      return true;
    }

    // Reject single-segment hub/category paths (like /spotlight, /infographics, /video, /photo, /thoi-tiet, /related-1)
    if (segments.length === 1 && /^[a-z0-9\-]{1,30}$/i.test(segments[0])) {
      const hasLongId = /\d{5,}/.test(segments[0]);
      const isHtmlWithId = /\.html?$/i.test(segments[0]) && /\d/.test(segments[0]);
      if (!hasLongId && !isHtmlWithId) {
        return false;
      }
    }

    // Reject short .htm/.html files without numeric IDs (hub pages)
    if (/\.html?$/i.test(path)) {
      // If it's a short file with no numeric ID, likely a hub
      const pathWithoutExt = path.replace(/\.html?$/i, '');
      if (pathWithoutExt.length < 30 && !/\d{4,}/.test(pathWithoutExt)) {
        return false;
      }
    }

    return true;
  } catch {
    return true;
  }
}

export function getUrlConfidence(url: string, domain?: string, articleUrlPatterns?: string[]): UrlConfidence {
  if (!url) return "missing";
  return isLikelyArticleUrl(url, domain, articleUrlPatterns) ? "high" : "low";
}

// ---------------------------------------------------------------------------
// Heuristic evaluator
// ---------------------------------------------------------------------------

export interface HeuristicEvalInput {
  answer: string;
  goal: string;
  expectedItemCount?: number;
  currentUrl?: string;
  collectedDataCount?: number;
}

/**
 * Score the final answer without calling an LLM.
 * Detects coverage, URL validity, junk items, duplicates, hallucinations.
 */
export function evaluateRunHeuristic(input: HeuristicEvalInput): HeuristicEvalReport {
  const { answer, goal, expectedItemCount, currentUrl } = input;
  const notes: string[] = [];

  // Parse numbered items
  const parsedItems = parseNumberedItemsWithUrl(answer);
  const itemCount = parsedItems.length;

  // Check if goal is article-focused (for junk detection)
  const isNewsGoal =
    /news|article|list|summarize|find/i.test(goal) &&
    (typeof expectedItemCount === "number" ? expectedItemCount >= 1 : /\d/.test(goal));

  // Identify junk items
  const junkItems: ParsedAnswerItem[] = [];
  const lowConfidenceItems: ParsedAnswerItem[] = [];
  for (const item of parsedItems) {
    if (isLikelyJunkNewsItem(item, isNewsGoal)) {
      junkItems.push(item);
      notes.push(`Junk flagged (no URL or help link): item #${item.index}`);
      continue;
    }

    // For news goals, keep low-confidence URLs but score them lower.
    if (isNewsGoal && item.url) {
      if (getUrlConfidence(item.url) === "low") {
        lowConfidenceItems.push(item);
        notes.push(`Low-confidence article URL: item #${item.index} — ${item.url}`);
      }
    }
  }

  // Detect duplicate URLs
  const normalizedUrls = new Map<string, number>();
  const duplicateUrls = new Set<string>();
  for (const item of parsedItems) {
    if (!item.url) continue;
    const norm = normalizeUrlForDistinctness(item.url);
    const count = (normalizedUrls.get(norm) ?? 0) + 1;
    normalizedUrls.set(norm, count);
    if (count > 1) {
      duplicateUrls.add(item.url);
      notes.push(`Duplicate URL detected: ${item.url}`);
    }
  }

  // Count missing URLs
  const missingUrlCount = parsedItems.filter((it) => !it.url).length;
  if (missingUrlCount > 0) {
    notes.push(`${missingUrlCount} items without source URL`);
  }
  if (expectedItemCount && itemCount < expectedItemCount) {
    notes.push(`Coverage shortfall: ${itemCount}/${expectedItemCount} items collected`);
  }

  // Check for hallucination markers
  const hallucMarkers = [
    /placeholder/i,
    /will be generated/i,
    /not available/i,
    /couldn't extract/i,
    /couldn't play/i,
  ];
  const hasHallucinations = hallucMarkers.some((m) => m.test(answer));
  if (hasHallucinations) {
    notes.push("Hallucination markers detected in answer");
  }

  // Compute weighted score (sum to 1.0)
  let score = 0; // Start at 0, will sum to 1.0

  // Coverage: 35%
  if (expectedItemCount && expectedItemCount > 0) {
    const coverage = Math.min(itemCount / expectedItemCount, 1.0);
    score += coverage * 0.35;
  } else {
    score += 0.35; // No expectation set; give full points
  }

  // URL validity: 20%
  const urlValidityScore = parsedItems.reduce((sum, item) => {
    const confidence = getUrlConfidence(item.url);
    if (confidence === "high") return sum + 1.0;
    if (confidence === "low") return sum + 0.6;
    return sum;
  }, 0);
  const urlValidity = itemCount > 0 ? urlValidityScore / itemCount : 1.0;
  score += urlValidity * 0.2;

  // Junk rate: 25%
  const junkRate = itemCount > 0 ? 1.0 - junkItems.length / itemCount : 1.0;
  score += junkRate * 0.25;

  // Distinct sources: 10%
  const distinctUrls = new Set(
    parsedItems.filter((it) => it.url).map((it) => normalizeUrlForDistinctness(it.url)),
  ).size;
  const distinctRate = itemCount > 0 ? Math.min(distinctUrls / itemCount, 1.0) : 1.0;
  score += distinctRate * 0.1;

  // No hallucinations: 10%
  const hallucPenalty = hasHallucinations ? 0.5 : 1.0;
  score += hallucPenalty * 0.1;

  // Clamp to [0, 1]
  score = Math.max(0, Math.min(1, score));

  return {
    score,
    itemCount,
    expectedCount: expectedItemCount,
    junkItems,
    duplicateUrls,
    missingUrlCount,
    hasHallucinations,
    notes,
  };
}

// ---------------------------------------------------------------------------
// LLM-as-judge evaluator (optional)
// ---------------------------------------------------------------------------

export interface LlmEvalInput {
  answer: string;
  goal: string;
  ollama: OllamaClient;
  model: string;
}

export async function evaluateRunLlm(input: LlmEvalInput): Promise<LlmEvalReport> {
  const { answer, goal, ollama, model } = input;

  const prompt = `User goal: ${goal}

Agent's final answer:
${answer}

Rate this answer on:
1. Relevance (0-1): Does each item actually address the goal?
2. Completeness (0-1): Are all requested items present? (If goal says "10 news", is there 10?)
3. Hallucination-free (0-1): No placeholder text, "will be generated", or "not available" filler?

For each numbered item, also classify:
- itemQuality: "high" (specific, relevant) | "medium" (okay, but vague) | "low" (tangential) | "junk" (nav/category)
- urlValidity: "valid" (real article) | "invalid" (hub/nav URL) | "missing" (no URL)

Return valid JSON (no markdown, no code blocks):
{
  "relevance": 0.85,
  "completeness": 0.9,
  "hallucination_free": 0.95,
  "reasoning": "Each item is a real news story with valid URLs...",
  "itemScores": [
    { "index": 1, "itemQuality": "high", "urlValidity": "valid" },
    { "index": 2, "itemQuality": "medium", "urlValidity": "valid" },
    ...
  ]
}`;

  let responseText = "";
  try {
    responseText = await ollama.generate({
      model,
      system: "You are a strict content quality evaluator. Rate accuracy, completeness, and hallucinations.",
      prompt,
      temperature: 0.0,
      format: "json",
      options: { num_predict: 1024 },
    });
  } catch (err) {
    console.warn(`⚠️ LLM evaluator failed: ${err}`);
    // Return a neutral report on failure
    return {
      score: 0.5,
      relevance: 0.5,
      completeness: 0.5,
      hallucination_free: 0.5,
      itemQuality: new Map(),
      urlValidity: new Map(),
      reasoning: "LLM evaluator failed; unable to compute score",
    };
  }

  try {
    const parsed = JSON.parse(responseText);
    const itemQuality = new Map<number, "high" | "medium" | "low" | "junk">();
    const urlValidity = new Map<number, "valid" | "invalid" | "missing">();

    if (Array.isArray(parsed.itemScores)) {
      for (const item of parsed.itemScores) {
        if (typeof item.index === "number") {
          itemQuality.set(item.index, item.itemQuality ?? "medium");
          urlValidity.set(item.index, item.urlValidity ?? "missing");
        }
      }
    }

    const relevance = Math.max(0, Math.min(1, parsed.relevance ?? 0.5));
    const completeness = Math.max(0, Math.min(1, parsed.completeness ?? 0.5));
    const hallucination_free = Math.max(0, Math.min(1, parsed.hallucination_free ?? 0.5));
    const score = (relevance + completeness + hallucination_free) / 3;

    return {
      score,
      relevance,
      completeness,
      hallucination_free,
      itemQuality,
      urlValidity,
      reasoning: parsed.reasoning ?? "",
    };
  } catch (parseErr) {
    console.warn(`⚠️ LLM evaluator JSON parse failed: ${parseErr}`);
    return {
      score: 0.5,
      relevance: 0.5,
      completeness: 0.5,
      hallucination_free: 0.5,
      itemQuality: new Map(),
      urlValidity: new Map(),
      reasoning: "Failed to parse LLM response",
    };
  }
}
