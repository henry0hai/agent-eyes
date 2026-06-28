/**
 * PageAnalyzer — chunked HTML analysis and page structure discovery.
 *
 * Splits large pages into 8K-token chunks, summarizes each with a local LLM,
 * then builds a PageMap (page type + useful CSS selectors) that can be cached
 * as a domain skill file.
 */

import { load } from "cheerio";
import TurndownService from "turndown";
import { ANALYSIS_CHUNK_CHARS, estimateTokens } from "../utils/tokenizer.js";
import type { OllamaClient } from "./ollama-client.js";

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PageChunk {
  index: number;
  /** Markdown content of this chunk (~8K tokens) */
  content: string;
  /** LLM-generated summary of this chunk */
  summary?: string;
}

export interface PageSection {
  name: string;
  selector: string;
  description: string;
  priority: "high" | "medium" | "low";
}

export interface PageMap {
  url: string;
  domain: string;
  title: string;
  /** Coarse page type: "news-feed" | "article" | "search-results" | "form" | "other" */
  pageType: string;
  sections: PageSection[];
  /** CSS selectors for the main content areas */
  contentSelectors: string[];
  /** CSS selectors for noise (ads, navbars, footers, widgets) */
  noiseSelectors: string[];
  /** One-paragraph summary of the whole page */
  overallSummary: string;
}

// ---------------------------------------------------------------------------
// Chunking
// ---------------------------------------------------------------------------

/**
 * Strips noise from raw HTML and returns plain Markdown,
 * then splits into chunks of ~ANALYSIS_CHUNK_CHARS.
 */
export function chunkHtml(html: string): PageChunk[] {
  const $ = load(html);

  // Strip obvious noise before chunking
  const noiseSelectors = [
    "script", "style", "svg", "noscript", "template", "iframe", "canvas",
    "header", "footer", "nav", "[role='navigation']", "[role='banner']",
    "[role='contentinfo']", ".ads", ".adv", ".ad-container", ".banner",
    ".time-now", ".weather-day", ".weather-box",
  ];
  for (const s of noiseSelectors) {
    try { $(s).remove(); } catch { /* ignore */ }
  }

  // Preserve title
  const titleText = $("title").text().trim();
  $("head").remove();

  const bodyHtml = $.html();
  const md = turndown.turndown(bodyHtml);

  // Split into chunks on double-newline boundaries
  const chunks: PageChunk[] = [];
  let remaining = titleText ? `# ${titleText}\n\n${md}` : md;
  let index = 0;

  while (remaining.length > 0) {
    if (remaining.length <= ANALYSIS_CHUNK_CHARS) {
      chunks.push({ index, content: remaining });
      break;
    }

    // Try to cut at a paragraph boundary within the chunk window
    let cutAt = ANALYSIS_CHUNK_CHARS;
    const boundary = remaining.lastIndexOf("\n\n", ANALYSIS_CHUNK_CHARS);
    if (boundary > ANALYSIS_CHUNK_CHARS * 0.5) {
      cutAt = boundary + 2;
    }

    chunks.push({ index, content: remaining.slice(0, cutAt) });
    remaining = remaining.slice(cutAt);
    index++;
  }

  return chunks;
}

// ---------------------------------------------------------------------------
// Chunk summarization
// ---------------------------------------------------------------------------

const CHUNK_SUMMARY_SYSTEM = `You are a web page content analyst. Given a chunk of page content (in Markdown), write a concise 2–4 sentence summary describing:
1. What type of content is in this chunk (navigation links, article headlines, article body, comments, sidebar, ads, etc.)
2. Any notable CSS class names or IDs visible
3. Whether this chunk contains the main user-facing content or is boilerplate

Be factual and brief. Do not add any preamble. Output plain text only.`;

/**
 * Summarize each chunk using the local LLM.
 * Summaries are used to build the PageMap without re-reading all chunks.
 */
export async function summarizeChunks(
  chunks: PageChunk[],
  ollama: OllamaClient,
  model: string,
): Promise<PageChunk[]> {
  const summarized: PageChunk[] = [];

  for (const chunk of chunks) {
    console.log(`  📄 Summarizing chunk ${chunk.index + 1}/${chunks.length} (${estimateTokens(chunk.content)}k tokens)...`);
    try {
      const summary = await ollama.generate({
        model,
        system: CHUNK_SUMMARY_SYSTEM,
        prompt: `Page chunk ${chunk.index + 1}:\n\n${chunk.content.slice(0, ANALYSIS_CHUNK_CHARS)}`,
        temperature: 0.1,
      });
      summarized.push({ ...chunk, summary: summary.trim() });
    } catch (err) {
      // If summarization fails, use a truncated version of the content
      summarized.push({ ...chunk, summary: chunk.content.slice(0, 400) });
    }
  }

  return summarized;
}

// ---------------------------------------------------------------------------
// PageMap construction
// ---------------------------------------------------------------------------

const PAGE_MAP_SYSTEM = `You are a web page structure analyst. Extract CSS selectors from page content summaries.

Output ONLY a JSON object — no explanation, no markdown, no comments, no preamble:
{
  "pageType": "news-feed" | "article" | "search-results" | "form" | "video-page" | "other",
  "sections": [
    { "name": "articles", "selector": ".list-news-subfolder", "description": "Main article list", "priority": "high" },
    { "name": "video-metadata", "selector": "ytd-watch-metadata", "description": "YouTube video details area", "priority": "high" }
  ],
  "contentSelectors": [".list-news-subfolder", "article.item-news", "ytd-watch-metadata", "#primary", "#watch7-content"],
  "noiseSelectors": ["nav", "footer", ".ads", ".banner"],
  "overallSummary": "one sentence summary"
}

CRITICAL RULES for CSS selectors (contentSelectors and noiseSelectors):
- Each value MUST be a valid CSS selector: a tag name, class (.classname), ID (#id), or combination
- VALID examples: ".article-list", "article", "#main", ".item-news", "div.content", "ytd-watch-metadata", "#primary"
- INVALID — NEVER use: comments like "/* ... */", plain English descriptions, empty strings
- If you see class names like "list-news-subfolder" in the summaries, use ".list-news-subfolder"
- If you see layout wrappers like "ytd-watch-metadata" or "#primary" for videos, use them
- If you cannot identify real CSS selectors, use empty arrays: [] 
- Do NOT guess. Only include selectors you actually saw mentioned in the summaries.`;

/** Returns true only if value looks like a real CSS selector (not a comment or English description) */
function isValidCssSelector(s: string): boolean {
  if (!s || s.trim().length === 0) return false;
  if (s.trim().startsWith("/*") || s.trim().startsWith("//")) return false;
  // Must start with a letter, dot, hash, asterisk, or bracket
  return /^[a-zA-Z.*#[\-_]/.test(s.trim());
}

/**
 * Build a PageMap from chunk summaries using the LLM.
 */
export async function buildPageMap(
  chunks: PageChunk[],
  url: string,
  title: string,
  ollama: OllamaClient,
  model: string,
): Promise<PageMap> {
  const domain = extractDomain(url);

  const summaryBlock = chunks
    .map((c) => `=== Chunk ${c.index + 1} ===\n${c.summary || c.content.slice(0, 500)}`)
    .join("\n\n");

  const prompt = `URL: ${url}
Page Title: ${title}

Chunk Summaries:
${summaryBlock}

Build a PageMap JSON for this page.`;

  let raw = "";
  try {
    raw = await ollama.generate({
      model,
      system: PAGE_MAP_SYSTEM,
      prompt,
      temperature: 0.1,
    });

    // Clean up think blocks and markdown fences
    raw = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
    raw = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "").trim();

    const firstBrace = raw.indexOf("{");
    const lastBrace = raw.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      raw = raw.slice(firstBrace, lastBrace + 1);
    }

    const parsed = JSON.parse(raw);

    // Validate selectors — filter out CSS comments, English descriptions, empty strings
    const validContent = (parsed.contentSelectors || []).filter(isValidCssSelector);
    const validNoise = (parsed.noiseSelectors || []).filter(isValidCssSelector);

    // Heuristic fallback: scan summaries for class names that look like content containers
    const heuristicSelectors = validContent.length === 0
      ? extractHeuristicSelectors(chunks, url)
      : validContent;

    return {
      url,
      domain,
      title,
      pageType: parsed.pageType || "other",
      sections: (parsed.sections || []).filter((s: any) => s.selector && isValidCssSelector(s.selector)),
      contentSelectors: heuristicSelectors,
      noiseSelectors: validNoise,
      overallSummary: parsed.overallSummary || "",
    };
  } catch {
    // Fallback if LLM fails to produce valid JSON — use heuristics
    return {
      url,
      domain,
      title,
      pageType: "other",
      sections: [],
      contentSelectors: extractHeuristicSelectors(chunks, url),
      noiseSelectors: ["nav", "footer", ".ads", ".banner", ".adv"],
      overallSummary: `Page at ${url} — using heuristic selectors (LLM analysis failed).`,
    };
  }
}

// ---------------------------------------------------------------------------
// Targeted extraction
// ---------------------------------------------------------------------------

/**
 * Extract only the sections matching the given CSS selectors from raw HTML.
 * Returns Markdown of just those sections.
 */
export function extractWithSelectors(
  html: string,
  selectors: string[],
  maxChars: number = ANALYSIS_CHUNK_CHARS * 2,
): string {
  const $ = load(html);
  const parts: string[] = [];

  for (const selector of selectors) {
    try {
      $(selector).each((_, el) => {
        const sectionHtml = $.html(el);
        const sectionMd = turndown.turndown(sectionHtml);
        parts.push(sectionMd);
      });
    } catch { /* ignore invalid selectors */ }
  }

  if (parts.length === 0) return "";

  const combined = parts.join("\n\n---\n\n");
  return combined.length > maxChars ? combined.slice(0, maxChars) : combined;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function extractDomain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/**
 * Heuristic fallback: scan chunk summaries for CSS class names (.class-name format)
 * and return the top candidates. Also adds well-known generic selectors for common page types.
 */
export function extractHeuristicSelectors(chunks: PageChunk[], url: string): string[] {
  const domain = extractDomain(url);
  
  // Specific fallback for YouTube — path-aware selectors
  if (domain.includes("youtube.com") || domain.includes("youtu.be")) {
    let urlPath = "/";
    try { urlPath = new URL(url).pathname; } catch { /* ignore */ }

    if (urlPath.startsWith("/watch")) {
      // Video watch page — metadata, description, comments
      return [
        "ytd-watch-metadata",
        "#primary",
        "#watch7-content",
        "ytd-video-primary-info-renderer",
        "ytd-video-secondary-info-renderer",
        "#watch-description-text",
        "#title",
      ];
    } else if (urlPath.startsWith("/results")) {
      // Search results page
      return [
        "ytd-video-renderer",
        "#contents",
        "ytd-search",
        "ytd-item-section-renderer",
      ];
    } else if (urlPath.startsWith("/playlist")) {
      // Playlist page
      return [
        "ytd-playlist-video-list-renderer",
        "#contents",
        "ytd-playlist-header-renderer",
      ];
    } else {
      // Homepage or other pages — generic YouTube layout
      return [
        "ytd-rich-grid-renderer",
        "#contents",
        "ytd-rich-item-renderer",
        "#primary",
      ];
    }
  }

  const classPattern = /\.([\w-]+(?:[\w-]+)*)/g;
  const candidates = new Map<string, number>();

  // Scan summaries for class name mentions
  for (const chunk of chunks) {
    const text = chunk.summary || chunk.content.slice(0, 1000);
    let match: RegExpExecArray | null;
    while ((match = classPattern.exec(text)) !== null) {
      const cls = match[0]; // e.g. ".list-news-subfolder"
      // Filter out obviously non-content classes
      if (cls.length > 3 && !/(nav|header|footer|ads|banner|menu|logo|social|cookie)/i.test(cls)) {
        candidates.set(cls, (candidates.get(cls) ?? 0) + 1);
      }
    }
  }

  // Sort by frequency — most-mentioned class names first
  const sorted = [...candidates.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([cls]) => cls);

  // Add common article container selectors as a fallback
  const generic = ["article", "main", ".content", ".post", ".entry"];
  return sorted.length > 0 ? sorted : generic;
}
