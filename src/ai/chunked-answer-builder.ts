/**
 * ChunkedAnswerBuilder — write a long final answer in fixed-size chunks.
 *
 * Problem: For goals like "summarize 10 news", a single LLM generation call is
 * capped by `num_predict` (typically 2048-4096 tokens). A 10-item Vietnamese
 * summary with snippets + URLs easily exceeds that and gets silently truncated.
 *
 * Solution: split the collected items into batches of N (e.g. 3) and ask the
 * LLM to format ONE batch at a time. Each call has bounded input (the batch
 * items + tiny instructions) AND bounded output (~N items worth of text, well
 * inside any reasonable num_predict). We concatenate the partial responses in
 * a normal JavaScript string — string concatenation has no context-window
 * limit, so the final answer can be arbitrarily long.
 *
 * This mirrors the "chunked read → chunked write" pattern: just as we read
 * large pages in chunks via the page analyzer, we now WRITE large answers in
 * chunks via this builder.
 */

import type { OllamaClient } from "./ollama-client.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ChunkedAnswerInput {
  /** Original user goal (used to phrase the intro and orient each chunk). */
  goal: string;
  /** All collected facts from the agent run. Only "Found:" lines are formatted. */
  collectedData: string[];
  /** Ollama model id, e.g. "gemma4:e4b-it-q4_K_M". */
  model: string;
  ollama: OllamaClient;
  /** Items per LLM call. Smaller = safer, slower. Default 3. */
  batchSize?: number;
  /** Emit an intro paragraph before the list. Default true. */
  includeIntro?: boolean;
  /** Per-chunk generation budget. Default 1024 (enough for ~3 items with summaries). */
  perChunkNumPredict?: number;
  /** Hard cap on items rendered. If null/undefined, render all `Found:` items. */
  maxItems?: number | null;
  /** Output format. "list" (default) = numbered markdown list. "table" = markdown table. */
  format?: "list" | "table";
  /**
   * If true, drop items without a URL before rendering. Useful for news/article
   * goals where every item must be citable. Default false (preserve all items).
   */
  requireUrl?: boolean;
  /** Optional progress hook. */
  onProgress?: (msg: string) => void;
}

export interface ParsedItem {
  /** The raw line from collectedData. */
  raw: string;
  /** Best-effort parsed fields. */
  headline: string;
  snippet: string;
  url: string;
}

function truncateAtWordBoundary(text: string, maxChars: number): string {
  const normalized = text.trim();
  if (normalized.length <= maxChars) return normalized;
  const slice = normalized.slice(0, maxChars + 1);
  const match = slice.match(/^(.*)\s+\S*$/);
  const safeCut = match && match[1].length > Math.floor(maxChars * 0.6) ? match[1] : normalized.slice(0, maxChars);
  return `${safeCut.trimEnd()}...`;
}

// ---------------------------------------------------------------------------
// Parser: turn "Found: <headline> — <snippet> (<url>)" back into fields
// ---------------------------------------------------------------------------

const FOUND_PREFIX = /^Found:\s+/;

/** Parse a single `Found: ...` line back into headline/snippet/url. */
export function parseFoundLine(line: string): ParsedItem | null {
  if (!FOUND_PREFIX.test(line)) return null;
  const body = line.replace(FOUND_PREFIX, "");

  // Trailing "(https://...)" is the URL.
  let url = "";
  let rest = body;
  const urlMatch = body.match(/\s*\((https?:\/\/[^\s)]+)\)\s*$/);
  if (urlMatch) {
    url = urlMatch[1];
    rest = body.slice(0, urlMatch.index).trim();
  }

  // " — " separates headline from snippet (em-dash, en-dash, or hyphen with spaces).
  const sepMatch = rest.match(/\s+[—–-]\s+/);
  let headline = rest;
  let snippet = "";
  if (sepMatch && sepMatch.index !== undefined) {
    headline = rest.slice(0, sepMatch.index).trim();
    snippet = rest.slice(sepMatch.index + sepMatch[0].length).trim();
  }

  return {
    raw: line,
    headline: headline.trim(),
    snippet: snippet.trim(),
    url: url.trim(),
  };
}

/** Pull every parseable `Found:` line out of collectedData, preserving order. */
export function extractFoundItems(collectedData: string[]): ParsedItem[] {
  const out: ParsedItem[] = [];
  for (const line of collectedData) {
    const parsed = parseFoundLine(line);
    if (parsed) out.push(parsed);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Per-chunk LLM call
// ---------------------------------------------------------------------------

const CHUNK_SYSTEM = `You are a precise content formatter. You write short, accurate markdown for a numbered list of items. Output ONLY the formatted list entries — no preamble, no closing remarks, no markdown fences. Every entry MUST be exactly 3 lines: \`N. **Headline**\`, then an indented one-sentence description, then \`   Source: <URL>\`.`;

function buildChunkPrompt(opts: {
  goal: string;
  items: ParsedItem[];
  startNumber: number;
  totalItems: number;
  styleAnchor?: string;
}): string {
  const itemBlock = opts.items
    .map(
      (it, i) =>
        `Item ${opts.startNumber + i}:
  Headline: ${it.headline}
  Snippet: ${it.snippet || "(no snippet)"}
  URL: ${it.url || "(no url)"}`,
    )
    .join("\n\n");

  // A style anchor is the last well-formed entry from the PREVIOUS chunk.
  // Passing it forward keeps wording / sentence length / source label
  // consistent across the whole answer so the assembled output reads like
  // one document, not N independent micro-replies.
  const anchorBlock = opts.styleAnchor
    ? `\nReference for style (this is the previous entry — match its exact 3-line shape, sentence length, and label "Source:"):\n${opts.styleAnchor}\n`
    : "";

  return `User goal: "${opts.goal}"

You are formatting items ${opts.startNumber}-${opts.startNumber + opts.items.length - 1} of ${opts.totalItems} total.
${anchorBlock}
For each item below, produce a markdown entry in this EXACT shape (preserve numbering):

${opts.startNumber}. **<Headline translated/adapted to match the user goal's language if needed>**
   <One concise sentence describing the item using the snippet. If no snippet, write a one-sentence inferred description from the headline.>
   Source: <URL>

Items to format:

${itemBlock}

Output ONLY the ${opts.items.length} markdown entries, numbered ${opts.startNumber}-${opts.startNumber + opts.items.length - 1}, separated by blank lines. No intro, no outro, no fences.`;
}

async function formatChunk(
  opts: {
    goal: string;
    items: ParsedItem[];
    startNumber: number;
    totalItems: number;
    model: string;
    ollama: OllamaClient;
    perChunkNumPredict: number;
    styleAnchor?: string;
  },
): Promise<{ text: string; usedFallback: boolean; lastEntry: string | null }> {
  const prompt = buildChunkPrompt({
    goal: opts.goal,
    items: opts.items,
    startNumber: opts.startNumber,
    totalItems: opts.totalItems,
    styleAnchor: opts.styleAnchor,
  });

  let raw = "";
  try {
    raw = await opts.ollama.generate({
      model: opts.model,
      system: CHUNK_SYSTEM,
      prompt,
      temperature: 0.2,
      options: { num_predict: opts.perChunkNumPredict },
    });
  } catch {
    const fb = fallbackFormatChunk(opts.items, opts.startNumber);
    return { text: fb, usedFallback: true, lastEntry: extractLastEntry(fb) };
  }

  const cleaned = stripFences(raw).trim();
  const { text, usedFallback } = reconcileRenderedChunk({
    rawLlmOutput: cleaned,
    items: opts.items,
    startNumber: opts.startNumber,
  });
  return { text, usedFallback, lastEntry: extractLastEntry(text) };
}

/**
 * Parse a rendered chunk back into a map of { itemNumber → entry text }.
 *
 * An entry starts at a line matching `^N. ` (where N is a positive int) and
 * runs until the next such marker (or end of text). Blank lines INSIDE an
 * entry are preserved; surrounding whitespace is trimmed off each entry.
 *
 * This is what makes consistency-across-chunks possible: instead of treating
 * the LLM output as opaque text and hoping it complied with the format, we
 * deterministically pull out each numbered entry and verify it.
 */
export function parseRenderedEntries(text: string): Map<number, string> {
  const out = new Map<number, string>();
  if (!text) return out;
  const lines = text.split("\n");
  let currentNum: number | null = null;
  let buffer: string[] = [];
  const flush = () => {
    if (currentNum !== null) {
      const entry = buffer.join("\n").replace(/\s+$/g, "").trimEnd();
      if (entry.length > 0 && !out.has(currentNum)) {
        out.set(currentNum, entry);
      }
    }
  };
  for (const line of lines) {
    const m = line.match(/^\s*(\d+)\.\s+/);
    if (m) {
      flush();
      currentNum = Number(m[1]);
      buffer = [line.replace(/^\s+/, "")];
    } else if (currentNum !== null) {
      buffer.push(line);
    }
  }
  flush();
  return out;
}

/**
 * Take a (possibly drifted) LLM chunk output and the source items, and emit
 * a clean rendered chunk where:
 *   - every expected item number is present exactly once
 *   - entries appear in the original order (startNumber..startNumber+N-1)
 *   - any missing / malformed entries are deterministically filled in
 *
 * If we had to fill ≥ 1 entry, returns `usedFallback: true` so callers can
 * track partial-fallback rates without blowing the whole chunk away.
 */
export function reconcileRenderedChunk(opts: {
  rawLlmOutput: string;
  items: ParsedItem[];
  startNumber: number;
}): { text: string; usedFallback: boolean } {
  const parsed = parseRenderedEntries(opts.rawLlmOutput);
  const finalEntries: string[] = [];
  let filledCount = 0;

  for (let i = 0; i < opts.items.length; i++) {
    const wantNum = opts.startNumber + i;
    const item = opts.items[i];
    const llmEntry = parsed.get(wantNum);
    if (llmEntry && entryLooksValid(llmEntry, item)) {
      // Normalize leading number whitespace just in case (already trimmed by parse).
      finalEntries.push(llmEntry);
    } else {
      finalEntries.push(renderSingleFallback(item, wantNum));
      filledCount += 1;
    }
  }

  return {
    text: finalEntries.join("\n\n"),
    usedFallback: filledCount > 0,
  };
}

function entryLooksValid(entry: string, item: ParsedItem): boolean {
  // A valid entry must contain a Source: line that matches the item's URL
  // when the item has a URL (so the LLM can't silently swap URLs across
  // entries). When the item has no URL, just require any Source: line.
  if (!/^\s*Source:/m.test(entry)) return false;
  if (item.url) {
    return entry.includes(item.url);
  }
  return true;
}

function renderSingleFallback(item: ParsedItem, number: number): string {
  const headline = item.headline || "(no title)";
  const snippet = item.snippet
    ? truncateAtWordBoundary(item.snippet, 220)
    : "(no description available)";
  const source = item.url || "(no URL)";
  return `${number}. **${headline}**\n   ${snippet}\n   Source: ${source}`;
}

function extractLastEntry(rendered: string): string | null {
  const parsed = parseRenderedEntries(rendered);
  if (parsed.size === 0) return null;
  const maxKey = Math.max(...parsed.keys());
  return parsed.get(maxKey) ?? null;
}

function stripFences(s: string): string {
  return s
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:markdown|md)?\s*/im, "")
    .replace(/\s*```\s*$/, "")
    .trim();
}

/** Deterministic fallback formatter (no LLM) — used if the LLM call fails. */
function fallbackFormatChunk(items: ParsedItem[], startNumber: number): string {
  return items
    .map(
      (it, i) =>
        `${startNumber + i}. **${it.headline}**\n   ${it.snippet ? truncateAtWordBoundary(it.snippet, 200) : "(no description available)"}\n   Source: ${it.url || "(no URL)"}`,
    )
    .join("\n\n");
}

// ---------------------------------------------------------------------------
// Optional intro paragraph
// ---------------------------------------------------------------------------

const INTRO_SYSTEM = `You write a single concise opening sentence (no more) for a list of items. Output plain text only.`;

async function buildIntro(
  goal: string,
  itemCount: number,
  model: string,
  ollama: OllamaClient,
): Promise<string> {
  const prompt = `User goal: "${goal}"
Number of items to be listed: ${itemCount}
Today's date: ${new Date().toISOString().slice(0, 10)}

Write ONE opening sentence introducing the list. Match the language of the user goal. Do not enumerate or describe the items themselves. Plain text only, no markdown.`;

  try {
    const raw = await ollama.generate({
      model,
      system: INTRO_SYSTEM,
      prompt,
      temperature: 0.3,
      options: { num_predict: 200 },
    });
    return stripFences(raw).split("\n")[0]?.trim() ?? "";
  } catch {
    return `Here are the ${itemCount} items collected for your request:`;
  }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export interface ChunkedAnswerResult {
  /** Final assembled answer string. */
  answer: string;
  /** How many items were included. */
  itemCount: number;
  /** How many LLM calls were made. */
  llmCallCount: number;
  /** True if any chunk fell back to deterministic formatting. */
  hadFallbacks: boolean;
}

/**
 * Build a long final answer in fixed-size chunks.
 *
 * Returns `null` if there are not enough `Found:` items to justify chunking
 * (caller should fall back to the normal single-call answer path).
 */
export async function buildChunkedAnswer(
  input: ChunkedAnswerInput,
): Promise<ChunkedAnswerResult | null> {
  const {
    goal,
    collectedData,
    model,
    ollama,
    // Larger default batch → fewer LLM calls. Each call costs ~one round-trip
    // and a generation. Going from 3 → 5 cuts a 10-item job from 4 chunks to 2.
    batchSize = 5,
    // Default OFF: the intro is a separate LLM call that adds latency without
    // adding much value. Callers (e.g. the executor) can opt in if they want it.
    includeIntro = false,
    perChunkNumPredict = 2048,
    maxItems = null,
    format = "list",
    requireUrl = false,
    onProgress,
  } = input;

  let items = extractFoundItems(collectedData);
  // Defensive filter: drop items without URLs when caller requires them
  // (e.g. news/article goals). This catches stragglers that slipped through
  // upstream filtering.
  if (requireUrl) {
    const beforeCount = items.length;
    items = items.filter((it) => it.url && it.url.length > 0);
    if (items.length < beforeCount) {
      onProgress?.(`🧹 Dropped ${beforeCount - items.length} URL-less items (requireUrl)`);
    }
  }
  // URL-based dedup: items collected across multiple pages (or via news-listing
  // recovery) sometimes include the same article URL twice — e.g. once from
  // the main listing and once from a recovery listing. The post-run evaluator
  // flags these as "duplicates" and dings the score; instead, drop duplicates
  // here BEFORE the maxItems slice so the next unique item gets pulled in as
  // a replacement. URL comparison is case-insensitive. Items without a URL
  // are preserved (no dedup signal available).
  {
    const seen = new Set<string>();
    const beforeCount = items.length;
    items = items.filter((it) => {
      const key = it.url ? it.url.toLowerCase() : "";
      if (!key) return true;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (items.length < beforeCount) {
      onProgress?.(`🧹 Dropped ${beforeCount - items.length} duplicate-URL items`);
    }
  }
  if (items.length < 2) return null;
  if (typeof maxItems === "number" && maxItems > 0 && items.length > maxItems) {
    items = items.slice(0, maxItems);
  }

  // ---- Table format: deterministic, no LLM needed for the rows ----
  // Each row uses the page-analyzer snippet directly, so the output is bounded
  // and predictable. We optionally still ask the LLM for a one-sentence intro
  // so the table reads naturally.
  if (format === "table") {
    onProgress?.(`📊 Chunked table builder: rendering ${items.length} rows`);
    let llmCalls = 0;
    const parts: string[] = [];
    if (includeIntro) {
      const intro = await buildIntro(goal, items.length, model, ollama);
      llmCalls += 1;
      if (intro) parts.push(intro);
    }
    parts.push(renderMarkdownTable(items));
    return {
      answer: parts.join("\n\n").trim(),
      itemCount: items.length,
      llmCallCount: llmCalls,
      hadFallbacks: false,
    };
  }

  onProgress?.(`📝 Chunked answer builder: ${items.length} items in batches of ${batchSize}`);

  const parts: string[] = [];
  let llmCallCount = 0;
  let hadFallbacks = false;

  // 1. Intro (one short LLM call) — optional
  if (includeIntro) {
    const intro = await buildIntro(goal, items.length, model, ollama);
    llmCallCount += 1;
    if (intro) parts.push(intro);
  }

  // 2. Format each batch (one LLM call per batch). Each batch passes the
  //    last well-formed entry from the previous batch's output as a "style
  //    anchor" so wording, snippet length and Source-label stay consistent
  //    across chunks — that's what makes the concatenated answer read like
  //    one document rather than N independent micro-answers.
  let styleAnchor: string | undefined = undefined;
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    onProgress?.(`  → formatting items ${i + 1}-${i + batch.length} of ${items.length}`);
    const { text, usedFallback, lastEntry } = await formatChunk({
      goal,
      items: batch,
      startNumber: i + 1,
      totalItems: items.length,
      model,
      ollama,
      perChunkNumPredict,
      styleAnchor,
    });
    llmCallCount += 1;
    if (usedFallback) hadFallbacks = true;
    parts.push(text);
    if (lastEntry) styleAnchor = lastEntry;
  }

  // 3. Concatenate (pure string ops — no context-window limit applies here)
  const answer = parts.join("\n\n").trim();

  return {
    answer,
    itemCount: items.length,
    llmCallCount,
    hadFallbacks,
  };
}

// ---------------------------------------------------------------------------
// Table rendering (deterministic, no LLM)
// ---------------------------------------------------------------------------

function escapeCell(s: string): string {
  // Markdown table cells: replace newlines + pipe chars so the row stays on one line.
  return s.replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();
}

export function renderMarkdownTable(items: ParsedItem[]): string {
  const header = "| # | Title | Summary | Source |";
  const sep = "|---|-------|---------|--------|";
  const rows = items.map((it, i) => {
    const title = escapeCell(it.headline || "(no title)").slice(0, 120);
    const summary = escapeCell(it.snippet || "(no snippet)").slice(0, 200);
    const source = it.url ? `[link](${it.url})` : "(no url)";
    return `| ${i + 1} | ${title} | ${summary} | ${source} |`;
  });
  return [header, sep, ...rows].join("\n");
}
