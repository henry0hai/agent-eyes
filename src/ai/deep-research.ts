/**
 * Deep Research Fan-Out
 *
 * For open-ended "tell me about X" goals (no item count, no table requested),
 * the agent often ends with a pile of `Found:` items whose URLs point at sub-
 * pages of the same site (Octo, Ripple, careers, blog, etc). Single-call LLM
 * synthesis over those `Found:` lines tends to be a flat dump because each
 * item only carries a short snippet — the LLM never actually sees what each
 * sub-page says.
 *
 * This module:
 *   1. Picks the primary domain anchor (current page host)
 *   2. Scores same-host candidate URLs from `Found:` items, prefers high-
 *      value paths (`/company`, `/about`, `/octo`, `/products`, ...)
 *      over noise (`/privacy`, `/glossary`, search URLs, mailto, ...)
 *   3. Visits top-N pages via the executor's `callTool` adapter:
 *        browser_navigate → browser_analyze_page (small maxChunks)
 *   4. Builds a per-page micro-summary from `overallSummary` + `items[]` +
 *      a clipped slice of `focusedContent`
 *   5. Synthesizes ONE structured prose answer (sections: Overview &
 *      mission / Key credentials / Products & services / Notable links).
 *
 * It runs sync, one page at a time (so OOM-prone hardware stays calm) and
 * still uses the chunked-answer-builder idea: each LLM call has bounded
 * input AND bounded output, and concatenation is pure string ops.
 */

import type { OllamaClient } from "./ollama-client.js";
import { extractFoundItems, type ParsedItem } from "./chunked-answer-builder.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Adapter type that matches the executor's `callTool(client, name, args, t)`
 * but with `client` already bound — so this module stays MCP-client-agnostic.
 */
export type DeepResearchCallTool = (
  name: string,
  args: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<string>;

export interface DeepResearchInput {
  /** Original (or sanitized) user goal. Used to phrase per-page extraction prompts. */
  goal: string;
  /** All accumulated `Found:`/page facts gathered during the run. */
  collectedData: string[];
  /** The URL the executor is currently sitting on. Anchors the primary domain. */
  currentUrl: string;
  /** Ollama model id, e.g. "gemma4:e4b-it-q4_K_M". */
  model: string;
  ollama: OllamaClient;
  /** Bound MCP tool caller. */
  callTool: DeepResearchCallTool;
  /** Max sub-pages to visit. Default 4. */
  maxPages?: number;
  /** Skip these URLs (already visited / current page). Optional. */
  skipUrls?: Set<string>;
  /**
   * Extra keywords (besides those auto-derived from `goal`) used to bias the
   * URL scorer toward goal-relevant paths. Pass entity names from the planner
   * (e.g. `[...entities.movies, ...entities.cinemas, ...entities.otherTargets]`).
   */
  goalKeywords?: string[];
  /**
   * Already-analyzed payload of the current page. When provided, it is
   * treated as the PRIMARY evidence source and prepended to the synth
   * prompt regardless of whether the fan-out finds additional candidates.
   *
   * This prevents the failure mode where the executor lands on the correct
   * entity page (e.g. `/lynk-co-08-311`), analyzes it, then deep-research
   * fans out to a generic parent listing (`/oto-xe-may`) and synthesizes an
   * answer from the WRONG page — even though the right page was already in
   * hand. Pass the same payload the executor stored after `browser_analyze_page`.
   */
  currentPagePayload?: {
    pageType?: string;
    overallSummary?: string;
    focusedContent?: string;
    items?: Array<{ headline?: string; text?: string; url?: string }>;
  };
  /** Hard limit on per-page focused-content slice fed to the synth prompt. Default 1500. */
  perPagePreviewChars?: number;
  /** Hard limit on overall synth-prompt size. Default 8000. */
  maxSynthPromptChars?: number;
  /** Progress hook. */
  onProgress?: (msg: string) => void;
}

export interface DeepResearchResult {
  answer: string;
  pagesVisited: number;
  /** Total LLM calls (only the final synth call here — per-page calls are tool calls, not LLM). */
  llmCallCount: number;
  /** Audit trail: which URLs were visited, plus a short per-page summary. */
  visited: Array<{ url: string; ok: boolean; summary: string }>;
}

// ---------------------------------------------------------------------------
// URL scoring
// ---------------------------------------------------------------------------

const HIGH_VALUE_SEGMENTS = [
  "company", "about", "team",
  "product", "products", "solution", "solutions", "service", "services",
  "pricing", "plans", "platform", "features",
  "octo", "ripple", "core",
  "case-stud", "casestud", "customers", "clients",
  "career", "careers", "jobs",
];

const NOISE_SEGMENTS = [
  "privacy", "ispolicy", "terms", "cookie", "legal",
  "glossary", "faq", "help", "support", "sitemap",
  "login", "signin", "signup", "register",
  "rss", "feed", "share", "subscribe",
];

const NOISE_HOSTS = new Set([
  "twitter.com", "x.com", "facebook.com", "linkedin.com", "instagram.com",
  "youtube.com", "github.com", "google.com", "docs.google.com",
]);

const STOPWORDS = new Set([
  // Short connectives (length 2-3) that survive the length>=2 filter but add
  // no goal signal. Numeric tokens like "08" are intentionally NOT here —
  // they're often product-model identifiers.
  "in", "on", "at", "of", "to", "by", "as", "is", "it", "be", "do", "if",
  "or", "no", "so", "us", "we", "an", "am", "my", "me", "ok",
  "its", "out", "any", "all", "how", "why", "who", "too", "not", "yes",
  "the", "and", "for", "with", "from", "into", "that", "this", "these", "those",
  "what", "where", "which", "when", "while", "about", "above", "below", "between",
  "have", "has", "had", "are", "was", "were", "been", "being", "will", "would",
  "should", "could", "may", "might", "must", "can", "did", "does", "doing", "done",
  "you", "your", "yours", "they", "them", "their", "his", "her", "him", "she", "he",
  "find", "give", "show", "list", "summary", "summarize", "summarise", "tell",
  "help", "need", "want", "search", "look", "looking", "current", "price", "prices",
  "info", "information", "details", "detail",
  "and/or", "etc", "etc.", "vs", "vs.", "versus",
]);

/**
 * Turn a free-text goal + extra entity strings into a small set of slug-style
 * keyword tokens that we can match against URL paths. Tokens are lowercased,
 * stripped to alphanumerics, filtered to length >= 2, and de-duped.
 *
 * Exposed for testing.
 */
export function deriveGoalKeywords(goal: string, extra: string[] = []): string[] {
  const out = new Set<string>();
  const push = (raw: string) => {
    // Split on non-alphanumeric, including unicode-punct boundaries.
    const parts = raw
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "") // strip diacritics
      .split(/[^a-z0-9]+/);
    for (const p of parts) {
      if (p.length < 2) continue;
      if (STOPWORDS.has(p)) continue;
      // Numbers alone (e.g. "08") are useful for product models — keep them.
      out.add(p);
    }
  };
  push(goal);
  for (const e of extra) push(e);
  return Array.from(out);
}

/** Normalize a URL path for slug-token matching. */
function pathTokens(path: string): string[] {
  return path
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((p) => p.length >= 2);
}

function safeUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/** Score a same-host candidate URL. Higher = better. Negative = drop. */
function scoreCandidate(
  rawUrl: string,
  primaryHost: string,
  currentUrl: string,
  goalKeywords: string[],
): number {
  const u = safeUrl(rawUrl);
  if (!u) return -100;
  if (!/^https?:$/.test(u.protocol)) return -100;
  if (u.host !== primaryHost) {
    return NOISE_HOSTS.has(u.host) ? -100 : -50; // off-host = much lower priority
  }
  if (rawUrl === currentUrl || u.href === currentUrl) return -100;

  const path = u.pathname.toLowerCase();
  if (path === "/" || path === "/en" || path === "/en/" || path === "") return -10;

  // Parent-listing penalty: when the candidate's path is a strict prefix of
  // the current URL's path, it's almost certainly a parent index/listing
  // (e.g. current=/oto-xe-may/v-car/dong-xe/lynk-co-08-311, candidate=/oto-xe-may).
  // Drilling UP from an entity page back into the listing is never useful —
  // the listing has shorter, vaguer content than the page we already analyzed.
  const currentPath = safeUrl(currentUrl)?.pathname.toLowerCase() ?? "";
  if (currentPath && path !== currentPath && currentPath.startsWith(path + "/")) {
    return -50;
  }

  let score = 0;
  for (const seg of HIGH_VALUE_SEGMENTS) {
    if (path.includes(`/${seg}`)) score += 5;
  }
  for (const seg of NOISE_SEGMENTS) {
    if (path.includes(`/${seg}`)) score -= 10;
  }
  // Blog posts are useful but noisy — keep them but at lower priority than product pages
  if (path.includes("/blog/")) score -= 3;
  // Goal-keyword bias: heavy weight when the slug references entities the
  // user explicitly asked about (e.g. "lynk", "co", "08", "octo").
  if (goalKeywords.length > 0) {
    const tokens = new Set(pathTokens(path));
    let kwHits = 0;
    for (const kw of goalKeywords) {
      if (tokens.has(kw)) kwHits += 1;
    }
    score += kwHits * 6;
  }
  // Short, clean paths are usually anchor pages (`/octo`, `/company`).
  const segments = path.split("/").filter(Boolean);
  if (segments.length <= 2) score += 2;
  if (segments.length >= 5) score -= 2;
  // Query strings are usually search/filter pages, not landing pages.
  if (u.search.length > 0) score -= 4;
  return score;
}

/**
 * Pick top-N candidate URLs from `Found:` items to deep-dive on.
 * Exposed for testing.
 */
export function pickCandidateUrls(opts: {
  items: ParsedItem[];
  currentUrl: string;
  skipUrls?: Set<string>;
  maxPages: number;
  goalKeywords?: string[];
}): string[] {
  const currentUrlObj = safeUrl(opts.currentUrl);
  const primaryHost = currentUrlObj?.host ?? "";
  if (!primaryHost) return [];

  const seen = new Set<string>();
  for (const u of opts.skipUrls ?? []) seen.add(canonicalize(u));
  seen.add(canonicalize(opts.currentUrl));

  type Scored = { url: string; score: number };
  const scored: Scored[] = [];
  const keywords = opts.goalKeywords ?? [];

  for (const it of opts.items) {
    if (!it.url) continue;
    const canon = canonicalize(it.url);
    if (seen.has(canon)) continue;
    seen.add(canon);
    const s = scoreCandidate(it.url, primaryHost, opts.currentUrl, keywords);
    if (s <= 0) continue;
    scored.push({ url: it.url, score: s });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, opts.maxPages).map((s) => s.url);
}

function canonicalize(rawUrl: string): string {
  const u = safeUrl(rawUrl);
  if (!u) return rawUrl;
  // Drop fragment + trailing slash for dedup.
  u.hash = "";
  let s = u.toString();
  if (s.endsWith("/")) s = s.slice(0, -1);
  return s.toLowerCase();
}

// ---------------------------------------------------------------------------
// Per-page micro-summary (no LLM — just structured field extraction)
// ---------------------------------------------------------------------------

interface AnalyzePagePayload {
  url?: string;
  pageType?: string;
  overallSummary?: string;
  focusedContent?: string;
  focusedContentFile?: string | null;
  items?: Array<{ headline?: string; text?: string; url?: string }>;
}

function parseAnalyzePayload(raw: string): AnalyzePagePayload | null {
  if (!raw || raw.startsWith("Error:")) return null;
  try {
    return JSON.parse(raw) as AnalyzePagePayload;
  } catch {
    return null;
  }
}

/** Build a compact textual summary of one sub-page for the synth prompt. */
export function buildPageSummary(
  url: string,
  payload: AnalyzePagePayload | null,
  perPagePreviewChars: number,
): string {
  if (!payload) {
    return `Page: ${url}\n  (analysis failed)`;
  }
  const pageType = payload.pageType ? `type=${payload.pageType}` : "";
  const overall = (payload.overallSummary || "").trim();
  const focused = (payload.focusedContent || "").trim();
  const focusedSlice = focused.length > perPagePreviewChars
    ? focused.slice(0, perPagePreviewChars).trimEnd() + "..."
    : focused;
  const itemLines = (payload.items ?? [])
    .slice(0, 6)
    .map((it) => {
      const head = (it.headline || "").trim();
      const text = (it.text || "").trim().slice(0, 140);
      const u = it.url ? ` (${it.url})` : "";
      if (!head && !text) return "";
      return `  - ${head}${head && text ? ": " : ""}${text}${u}`;
    })
    .filter(Boolean)
    .join("\n");

  const parts = [
    `Page: ${url}${pageType ? ` [${pageType}]` : ""}`,
    overall ? `Overall: ${overall}` : "",
    itemLines ? `Items:\n${itemLines}` : "",
    focusedSlice ? `Focused excerpt:\n${focusedSlice}` : "",
  ].filter(Boolean);
  return parts.join("\n");
}

// ---------------------------------------------------------------------------
// Final synthesis prompt
// ---------------------------------------------------------------------------

const SYNTH_SYSTEM = `You are a research analyst. You write tight, well-structured prose summaries grounded ONLY in the provided per-page evidence. Never invent facts. Quote URLs verbatim. Output GitHub-flavored markdown.`;

function buildSynthPrompt(opts: {
  goal: string;
  primaryHost: string;
  pageSummaries: string[];
  maxChars: number;
}): string {
  // Trim the joined evidence to a hard cap so the prompt stays well within
  // num_ctx even when many pages were visited.
  let evidence = opts.pageSummaries.join("\n\n---\n\n");
  if (evidence.length > opts.maxChars) {
    evidence = evidence.slice(0, opts.maxChars).trimEnd() + "\n... (truncated)";
  }

  return `User goal: "${opts.goal}"
Primary site: ${opts.primaryHost}

Below is the evidence collected by visiting pages on the primary site. Each block describes ONE page. The FIRST block is the page the user is currently on — treat it as the most authoritative source for direct factual answers (prices, specs, dates, names, etc.).

${evidence}

Write a focused markdown answer to the user's goal. Choose section headings that actually fit the question — DO NOT force-fit unrelated sections. Use these as a guide:

- ## Summary — 1-3 sentences directly answering the goal.
- ## Key facts — specific numbers, dates, names, specs, quotes, and (if relevant) prices with their original currency/units (e.g. "1.469 tỷ", "USD 25,000"). One bullet per fact.
- ## Variants / Specs — if the page covers a product line, list each variant or trim and its notable attributes.
- ## Notable links — 3-6 URLs from the evidence with 1-line labels.

Rules:
- Stay grounded in the evidence; never invent a number, price, date, or URL.
- Quote prices with their original currency/unit (do not convert).
- Match the language of the user goal.
- If the goal explicitly asks for a price/cost and the evidence does not contain one, say so explicitly under "## Key facts" — do not pad with unrelated bullets.
- Each bullet stays under one sentence.
- Output ONLY the markdown sections. No preamble, no closing remarks, no markdown fences.`;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export async function runDeepResearch(
  input: DeepResearchInput,
): Promise<DeepResearchResult | null> {
  const {
    goal,
    collectedData,
    currentUrl,
    model,
    ollama,
    callTool,
    maxPages = 4,
    perPagePreviewChars = 1500,
    maxSynthPromptChars = 8000,
    onProgress,
    skipUrls,
    goalKeywords,
  } = input;

  const currentUrlObj = safeUrl(currentUrl);
  if (!currentUrlObj) {
    onProgress?.("🔬 Deep research aborted: invalid currentUrl");
    return null;
  }
  const primaryHost = currentUrlObj.host;

  const items = extractFoundItems(collectedData);
  const derivedKeywords = deriveGoalKeywords(goal, goalKeywords ?? []);
  const candidates = pickCandidateUrls({
    items,
    currentUrl,
    skipUrls,
    maxPages,
    goalKeywords: derivedKeywords,
  });

  // Seed pageSummaries with the current page (if we have its payload). This is
  // the most important evidence — the executor invested an analyze_page call
  // to get it, and it's the page the user landed on.
  const visited: DeepResearchResult["visited"] = [];
  const pageSummaries: string[] = [];
  if (input.currentPagePayload) {
    const currentSummary = buildPageSummary(
      currentUrl,
      input.currentPagePayload,
      perPagePreviewChars,
    );
    pageSummaries.push(currentSummary);
    visited.push({
      url: currentUrl,
      ok: true,
      summary: input.currentPagePayload.overallSummary ?? "(current page)",
    });
    onProgress?.(`🔬 Deep research: anchoring on current page ${currentUrl}`);
  }

  if (candidates.length === 0) {
    if (pageSummaries.length === 0) {
      onProgress?.(`🔬 Deep research aborted: no high-value same-host candidates on ${primaryHost}`);
      return null;
    }
    onProgress?.(`🔬 Deep research: no extra sub-pages worth visiting, synthesizing from current page only`);
  } else {
    onProgress?.(
      `🔬 Deep research: visiting ${candidates.length} pages on ${primaryHost}` +
        (derivedKeywords.length > 0 ? ` (keywords: ${derivedKeywords.slice(0, 6).join(", ")})` : ""),
    );
  }

  for (const url of candidates) {
    onProgress?.(`  → ${url}`);
    try {
      const navRes = await callTool("browser_navigate", { url }, 25000);
      if (navRes.startsWith("Error:")) {
        visited.push({ url, ok: false, summary: navRes });
        continue;
      }
      const analyzeRes = await callTool(
        "browser_analyze_page",
        { maxChunks: 4 },
        30000,
      );
      const payload = parseAnalyzePayload(analyzeRes);
      // Only fold successful analyses into the evidence the synth LLM sees —
      // pushing "(analysis failed)" placeholders pollutes the prompt and was
      // the root cause of the "visited 0 pages" but answer-still-rendered bug.
      if (payload === null) {
        visited.push({ url, ok: false, summary: "analyze returned no payload" });
        continue;
      }
      pageSummaries.push(buildPageSummary(url, payload, perPagePreviewChars));
      visited.push({
        url,
        ok: true,
        summary: payload.overallSummary ?? "",
      });
    } catch (err: any) {
      visited.push({ url, ok: false, summary: `error: ${err.message ?? String(err)}` });
    }
  }

  // If no page actually produced usable evidence, bail out — the executor's
  // fallback to a normal single-call LLM is better than emitting a synthesized
  // "(analysis failed)" answer to the user.
  if (pageSummaries.length === 0) {
    onProgress?.("🔬 Deep research aborted: zero pages produced usable evidence");
    return null;
  }

  // One bounded synth call.
  const prompt = buildSynthPrompt({
    goal,
    primaryHost,
    pageSummaries,
    maxChars: maxSynthPromptChars,
  });

  let answer = "";
  try {
    const raw = await ollama.generate({
      model,
      system: SYNTH_SYSTEM,
      prompt,
      temperature: 0.2,
      options: { num_predict: 2048 },
    });
    answer = raw
      .replace(/<think>[\s\S]*?<\/think>/gi, "")
      .replace(/^```(?:markdown|md)?\s*/im, "")
      .replace(/\s*```\s*$/, "")
      .trim();
  } catch (err: any) {
    onProgress?.(`🔬 Synth LLM call failed: ${err.message ?? String(err)} — using deterministic stitch.`);
    answer = deterministicStitch(goal, primaryHost, pageSummaries);
  }

  // Quality gate: the synth output must look like a markdown answer, not an
  // empty string or a one-liner. If it doesn't, bail to null so the executor
  // can fall back to its normal single-call LLM final answer.
  if (!looksLikeUsefulAnswer(answer)) {
    onProgress?.("🔬 Deep research aborted: synth answer too thin to return");
    return null;
  }

  return {
    answer,
    pagesVisited: visited.filter((v) => v.ok).length,
    llmCallCount: 1,
    visited,
  };
}

/**
 * Heuristic gate: an answer is "useful" if it's non-trivial in length AND has
 * either an explicit markdown heading OR at least two bulleted lines.
 * Catches the "(analysis failed)" stitch + empty-LLM cases.
 */
function looksLikeUsefulAnswer(answer: string): boolean {
  if (!answer) return false;
  const trimmed = answer.trim();
  if (trimmed.length < 80) return false;
  const hasHeading = /^#{1,6}\s+\S/m.test(trimmed);
  const bulletCount = (trimmed.match(/^\s*[-*]\s+\S/gm) ?? []).length;
  return hasHeading || bulletCount >= 2;
}

/** Last-resort fallback when the LLM call fails outright. */
function deterministicStitch(goal: string, primaryHost: string, pageSummaries: string[]): string {
  const header = `# Research notes for: ${goal}\nPrimary site: ${primaryHost}\n`;
  const body = pageSummaries.join("\n\n---\n\n");
  return `${header}\n${body}`;
}
