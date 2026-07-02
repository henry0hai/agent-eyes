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
import type { UrlConfidence } from "./run-evaluator.js";
import { getUrlConfidence, isLikelyArticleUrl } from "./run-evaluator.js";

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

const PAGE_MAP_SYSTEM = `You are a web page structure analyst. Extract CSS selectors from the simplified DOM tree or page summaries.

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
- If you see class names or data-attributes in the tree or summaries, use them (e.g. ".list-news-subfolder" or "#cgv20260706")
- If you cannot identify real CSS selectors, use empty arrays: [] 
- Do NOT guess. Only include selectors you actually saw or inferred from the page layout structure.`;

/** Returns true only if value looks like a real CSS selector (not a comment or English description) */
function isValidCssSelector(s: string): boolean {
  if (!s || s.trim().length === 0) return false;
  if (s.trim().startsWith("/*") || s.trim().startsWith("//")) return false;

  const trimmed = s.trim();
  // Reject bare generic tags that represent layout rather than semantic items
  const genericBareTags = ["li", "ul", "ol", "div", "span", "p", "a", "section", "main", "body", "html", "hgroup"];
  if (genericBareTags.includes(trimmed.toLowerCase())) {
    return false;
  }

  // Reject generic top-level wrappers
  const genericWrappers = ["#dark_theme", "#top", "#wrapper", ".wrapper", "#page", ".page", "body", "html"];
  if (genericWrappers.includes(trimmed.toLowerCase())) {
    return false;
  }

  // Must start with a letter, dot, hash, asterisk, or bracket
  return /^[a-zA-Z.*#[\-_]/.test(trimmed);
}

/**
 * Build a PageMap from chunk summaries or simplified DOM tree using the LLM.
 *
 * If `html` is provided, real DOM-observed class/id selectors are extracted
 * and injected into the LLM prompt, and the LLM's proposed selectors are
 * validated against the live DOM (zero-match selectors are discarded and
 * supplemented with DOM-discovered candidates). This dramatically improves
 * selector accuracy on sites where Turndown's markdown conversion would
 * otherwise destroy class information before the LLM sees it.
 */
export async function buildPageMap(
  chunks: PageChunk[],
  url: string,
  title: string,
  ollama: OllamaClient,
  model: string,
  html?: string,
  treeText?: string | null,
): Promise<PageMap> {
  const domain = extractDomain(url);

  const summaryOrTreeBlock = treeText
    ? `Simplified Interactive DOM Tree:\n${treeText}`
    : `Chunk Summaries:\n${chunks
      .map((c) => `=== Chunk ${c.index + 1} ===\n${c.summary || c.content.slice(0, 500)}`)
      .join("\n\n")}`;

  // Real DOM-observed candidate selectors — pre-computed so the LLM picks
  // from selectors that actually exist on the page instead of guessing.
  const domCandidates = html ? extractDomCandidateSelectors(html, 12) : [];
  const candidateBlock = domCandidates.length > 0
    ? `\n\nCandidate selectors observed in the live DOM (use these when relevant):\n${domCandidates
      .map((c) => `- ${c.selector} (matches=${c.matchCount}, textLen=${c.totalTextLength})`)
      .join("\n")}`
    : "";

  const prompt = `URL: ${url}
Page Title: ${title}

${summaryOrTreeBlock}${candidateBlock}

Build a PageMap JSON for this page. Prefer selectors from the "Candidate selectors observed in the live DOM" list or target selectors from the interactive elements when they fit the content type.`;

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

    // If we have HTML, validate against live DOM and merge with DOM candidates.
    // Otherwise, fall back to the legacy heuristic scan over chunk summaries.
    let finalContentSelectors: string[];
    if (html) {
      const resilient = buildResilientSelectorSet(html, validContent, { maxSelectors: 8 });
      finalContentSelectors = resilient.selectors.length > 0
        ? resilient.selectors
        : extractHeuristicSelectors(chunks, url);
    } else {
      finalContentSelectors = validContent.length === 0
        ? extractHeuristicSelectors(chunks, url)
        : validContent;
    }

    // Also keep only noise selectors that actually exist in the DOM
    const finalNoiseSelectors = html
      ? validateSelectors(html, validNoise).map((entry) => entry.selector)
      : validNoise;

    return {
      url,
      domain,
      title,
      pageType: parsed.pageType || "other",
      sections: (parsed.sections || []).filter((s: any) => s.selector && isValidCssSelector(s.selector)),
      contentSelectors: finalContentSelectors,
      noiseSelectors: finalNoiseSelectors,
      overallSummary: parsed.overallSummary || "",
    };
  } catch {
    // Fallback if LLM fails to produce valid JSON — prefer DOM candidates if available
    const fallbackContent = domCandidates.length > 0
      ? domCandidates.map((c) => c.selector)
      : extractHeuristicSelectors(chunks, url);

    return {
      url,
      domain,
      title,
      pageType: "other",
      sections: [],
      contentSelectors: fallbackContent,
      noiseSelectors: ["nav", "footer", ".ads", ".banner", ".adv"],
      overallSummary: `Page at ${url} — using DOM-derived selectors (LLM analysis failed).`,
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

  // Strip noise tags that pollute content extraction (matching chunkHtml & extractStructuredItems)
  for (const tag of ["script", "style", "noscript", "template"]) {
    try { $(tag).remove(); } catch { /* ignore */ }
  }

  const parts: string[] = [];

  // Detect active modals/overlays and prioritize them
  const modalSelectors = ["#colorbox", ".modal", ".dialog", ".overlay", "[role=dialog]", "#cboxContent"];
  const activeModalSelectors = modalSelectors.filter(s => {
    try { return $(s).length > 0; } catch { return false; }
  });

  const allSelectors = [...activeModalSelectors, ...selectors];

  for (const selector of allSelectors) {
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
// Structured item extraction (citable sources)
// ---------------------------------------------------------------------------

export interface StructuredItem {
  /** Which selector this item came from */
  selector: string;
  /** Index within that selector's matched set */
  index: number;
  /** Best-guess title (from h1-h6, first link text, or aria-label) */
  headline?: string;
  /** Short text excerpt (≤300 chars) — paragraph content with whitespace collapsed */
  text?: string;
  /** Absolute URL of the primary link inside the item */
  url?: string;
  /** Heuristic URL confidence used by news-gathering flows. */
  urlConfidence?: UrlConfidence;
  /** Absolute URL of the primary image inside the item (lazy-load attrs supported) */
  image?: string;
  /** Up to 5 additional unique absolute links found inside the item */
  links?: string[];
}

export interface ExtractStructuredItemsOptions {
  /** Maximum items to return per selector (default 30) */
  maxItemsPerSelector?: number;
  /** Maximum total items across all selectors (default 60) */
  maxTotalItems?: number;
  /** Maximum length of `text` excerpts (default 300) */
  maxTextChars?: number;
}

const IMAGE_LAZY_ATTRS = ["src", "data-src", "data-lazy-src", "data-original", "data-srcset", "srcset"];
const TRACKING_PIXEL_PATTERN = /(spacer|pixel|tracking|blank|1x1)\.gif$|^data:image\/gif;base64,R0lGODlh/i;

function resolveUrl(baseUrl: string, ref: string | undefined | null): string | undefined {
  if (!ref) return undefined;
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith("javascript:") || trimmed.startsWith("#")) return undefined;
  if (trimmed.startsWith("data:")) return undefined; // skip inlined base64 images
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    return undefined;
  }
}

function pickFirstFromSrcset(srcset: string): string | undefined {
  // srcset format: "url1 1x, url2 2x" or "url1 480w, url2 800w"
  const first = srcset.split(",")[0]?.trim().split(/\s+/)[0];
  return first || undefined;
}

function collapseWhitespace(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/**
 * Extract structured, citable items from matched DOM elements.
 *
 * For each element matched by the provided selectors, produces a compact
 * record containing the headline, a short text excerpt, the primary link
 * (resolved to absolute URL), and the primary image (with lazy-load attr
 * support). This gives downstream LLMs concrete sources to cite instead
 * of pure text summaries.
 */
export function extractStructuredItems(
  html: string,
  baseUrl: string,
  selectors: string[],
  options: ExtractStructuredItemsOptions = {},
): StructuredItem[] {
  const { maxItemsPerSelector = 30, maxTotalItems = 60, maxTextChars = 300 } = options;
  const $ = load(html);

  // Strip noise so it doesn't appear inside extracted items
  for (const tag of ["script", "style", "noscript", "template"]) {
    try { $(tag).remove(); } catch { /* ignore */ }
  }

  const items: StructuredItem[] = [];
  const seenUrls = new Set<string>();

  for (const selector of selectors) {
    if (items.length >= maxTotalItems) break;
    let matched;
    try {
      matched = $(selector);
    } catch {
      continue;
    }

    matched.slice(0, maxItemsPerSelector).each((idx, el) => {
      if (items.length >= maxTotalItems) return false;
      const node = $(el);

      // Headline: prefer aria-label > h1-h6 > headline/title-like span > first anchor text
      let headline = node.attr("aria-label")?.trim() || "";
      if (!headline) {
        headline = collapseWhitespace(node.find("h1,h2,h3,h4,h5,h6").first().text());
      }
      if (!headline) {
        const headlineSpan = node.find('[class*="headline" i], [class*="title" i]').first();
        if (headlineSpan.length > 0) {
          headline = collapseWhitespace(headlineSpan.text());
        }
      }
      if (!headline) {
        // Final fallback: first anchor text, capped at first sentence to avoid grabbing
        // the entire card's paragraph content
        const anchorText = collapseWhitespace(node.find("a").first().text());
        if (anchorText) {
          const firstSentence = anchorText.split(/(?<=[.!?])\s+/)[0] || anchorText;
          headline = firstSentence.length > 200 ? firstSentence.slice(0, 200) : firstSentence;
        }
      }
      if (headline && headline.length > 250) headline = headline.slice(0, 250).trim() + "…";

      // Collect all hrefs (self if anchor + descendants), resolve each, dedup, skip invalid
      const rawHrefs: string[] = [];
      if (node.is("a")) {
        const self = node.attr("href");
        if (self) rawHrefs.push(self);
      }
      node.find("a[href]").each((_, a) => {
        const h = $(a).attr("href");
        if (h) rawHrefs.push(h);
      });

      const resolvedHrefs: string[] = [];
      const seenInItem = new Set<string>();
      for (const raw of rawHrefs) {
        const resolved = resolveUrl(baseUrl, raw);
        if (resolved && !seenInItem.has(resolved)) {
          seenInItem.add(resolved);
          resolvedHrefs.push(resolved);
        }
        if (resolvedHrefs.length >= 6) break;
      }

      // Sort resolvedHrefs so that high-confidence article URLs come first
      resolvedHrefs.sort((a, b) => {
        const aConf = isLikelyArticleUrl(a) ? 1 : 0;
        const bConf = isLikelyArticleUrl(b) ? 1 : 0;
        return bConf - aConf;
      });

      const url = resolvedHrefs[0];
      const extraLinks = url ? resolvedHrefs.slice(1, 6) : resolvedHrefs.slice(0, 5);

      // Primary image: scan img elements for src/data-src/srcset, skip tracking pixels
      let image: string | undefined;
      const imgs = node.find("img").toArray();
      // Also consider the element itself if it's an <img>
      if (node.is("img")) imgs.unshift(el as any);
      for (const img of imgs) {
        const $img = $(img);
        for (const attr of IMAGE_LAZY_ATTRS) {
          const raw = $img.attr(attr);
          if (!raw) continue;
          const candidate = attr === "srcset" || attr === "data-srcset"
            ? pickFirstFromSrcset(raw)
            : raw;
          if (!candidate) continue;
          if (TRACKING_PIXEL_PATTERN.test(candidate)) continue;
          const resolved = resolveUrl(baseUrl, candidate);
          if (resolved) {
            image = resolved;
            break;
          }
        }
        if (image) break;
      }

      // Text excerpt: collapse whitespace, prefer paragraph text minus headline
      const fullText = collapseWhitespace(node.text());
      let text: string | undefined;
      if (fullText) {
        const withoutHeadline = headline && fullText.startsWith(headline)
          ? fullText.slice(headline.length).trim()
          : fullText;
        text = (withoutHeadline || fullText).slice(0, maxTextChars);
        if (text.length === maxTextChars) text = text.trim() + "…";
      }

      // Skip items with no signal at all
      if (!headline && !text && !url && !image) return;

      // Deduplicate by URL when present (same story may appear under multiple selectors)
      if (url) {
        if (seenUrls.has(url)) return;
        seenUrls.add(url);
      }

      items.push({
        selector,
        index: idx,
        ...(headline ? { headline } : {}),
        ...(text ? { text } : {}),
        ...(url ? { url, urlConfidence: getUrlConfidence(url) } : {}),
        ...(image ? { image } : {}),
        ...(extraLinks.length > 0 ? { links: extraLinks } : {}),
      });
    });
  }

  return items;
}

// ---------------------------------------------------------------------------
// Interactive widget inventory (real selectors for clickable elements)
// ---------------------------------------------------------------------------

export interface InteractiveElement {
  /** Parent content selector that this element was found inside */
  selector: string;
  /** Tag name (lowercased): "li", "a", "button", "input", "div" */
  tag: string;
  /** Element id if present — usable directly as "#id" selector */
  id?: string;
  /** Up to 6 class names — usable as ".class1.class2" selectors */
  classes?: string[];
  /** Resolved absolute href if element is or contains a link */
  href?: string;
  /** Raw onclick attribute (truncated to 160 chars) — reveals JS handlers like getscheduledate('20260706',this) */
  onclick?: string;
  /** Map of data-* attributes (up to 8) — common for date/time/widget identifiers */
  dataAttrs?: Record<string, string>;
  /** aria-label or role attribute if present */
  ariaLabel?: string;
  /** Visible text content (collapsed, ≤ 80 chars) */
  text?: string;
  /** A concrete CSS selector string the LLM can pass to browser_interact (prefers id, falls back to tag.class) */
  cssSelector: string;
}

export interface ExtractInteractiveOptions {
  /** Maximum interactive elements per parent selector (default 25) */
  maxPerSelector?: number;
  /** Maximum total elements across all selectors (default 80) */
  maxTotal?: number;
}

/** CSS for any element a user might click / interact with. Kept broad on purpose
 *  because many sites attach handlers via id+onclick on plain divs/lis (e.g. CGV
 *  cinema schedule tabs: <li class="day" id="cgv20260706" onclick="...">). */
const INTERACTIVE_SELECTOR = [
  "[onclick]",
  "a[href]",
  "button",
  "input",
  "select",
  "textarea",
  "[role=button]",
  "[role=tab]",
  "[role=link]",
  "[tabindex]",
  "[data-date]",
  "[data-day]",
  "[data-time]",
  "[data-action]",
  "[data-target]",
  "[data-toggle]",
].join(",");

function cssIdent(value: string): string {
  // Escape characters that aren't valid in unescaped CSS identifiers
  return value.replace(/([^a-zA-Z0-9_-])/g, "\\$1");
}

function buildCssSelector(tag: string, id: string | undefined, classes: string[]): string {
  if (id) return `#${cssIdent(id)}`;
  if (classes.length > 0) {
    const useClasses = classes.slice(0, 2).map(cssIdent).join(".");
    return `${tag}.${useClasses}`;
  }
  return tag;
}

/**
 * Walk each content selector and inventory the clickable / interactive
 * descendants. This is what the agent needs to actually click on real-world
 * widgets — `extractStructuredItems` only captures headline/url/image, which
 * is fine for citation but useless for date pickers, cinema tabs, calendar
 * cells, and other JS-handler-driven controls whose only "selector" is an
 * inline `onclick` plus an id.
 */
export function extractInteractiveElements(
  html: string,
  baseUrl: string,
  selectors: string[],
  options: ExtractInteractiveOptions = {},
): InteractiveElement[] {
  const { maxPerSelector = 100, maxTotal = 400 } = options;
  const $ = load(html);
  for (const tag of ["script", "style", "noscript", "template"]) {
    try { $(tag).remove(); } catch { /* ignore */ }
  }

  // Detect active modals/overlays and prioritize them
  const modalSelectors = ["#colorbox", ".modal", ".dialog", ".overlay", "[role=dialog]", "#cboxContent"];
  const activeModalSelectors = modalSelectors.filter(s => {
    try { return $(s).length > 0; } catch { return false; }
  });

  const allSelectors = [...activeModalSelectors, ...selectors];
  if (allSelectors.length === 0) return [];

  const out: InteractiveElement[] = [];
  const seen = new Set<string>(); // dedupe by id-or-cssSelector+text

  for (const selector of allSelectors) {
    if (out.length >= maxTotal) break;
    let parents;
    try { parents = $(selector); } catch { continue; }
    if (parents.length === 0) continue;

    let perSelector = 0;
    parents.each((_, parent) => {
      if (perSelector >= maxPerSelector || out.length >= maxTotal) return false;
      const $parent = $(parent);
      // Include the parent itself if it's interactive, then its descendants
      const candidates = $parent.is(INTERACTIVE_SELECTOR)
        ? [parent, ...$parent.find(INTERACTIVE_SELECTOR).toArray()]
        : $parent.find(INTERACTIVE_SELECTOR).toArray();

      for (const el of candidates) {
        if (perSelector >= maxPerSelector || out.length >= maxTotal) break;
        const $el = $(el);
        const tag = ((el as any).tagName || (el as any).name || "").toLowerCase();
        if (!tag) continue;

        const id = $el.attr("id")?.trim() || undefined;
        const classAttr = ($el.attr("class") || "").trim();
        const classes = classAttr ? classAttr.split(/\s+/).slice(0, 6) : [];

        const rawHref = $el.attr("href");
        const href = resolveUrl(baseUrl, rawHref);

        const rawOnclick = $el.attr("onclick");
        const onclick = rawOnclick ? rawOnclick.replace(/\s+/g, " ").trim().slice(0, 160) : undefined;

        const dataAttrs: Record<string, string> = {};
        const attrs = ((el as any).attribs || {}) as Record<string, string>;
        let dataCount = 0;
        for (const key of Object.keys(attrs)) {
          if (!key.startsWith("data-")) continue;
          if (dataCount >= 8) break;
          dataAttrs[key] = attrs[key].slice(0, 80);
          dataCount++;
        }

        const ariaLabel = $el.attr("aria-label")?.trim() || $el.attr("role")?.trim() || undefined;
        const text = collapseWhitespace($el.text()).slice(0, 80) || undefined;
        const cssSelector = buildCssSelector(tag, id, classes);

        // Skip elements with zero signal (no id, no onclick, no href, no data-*, no text)
        if (!id && !onclick && !href && !text && Object.keys(dataAttrs).length === 0) continue;

        const dedupKey = `${cssSelector}::${text || ""}::${onclick || href || ""}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);

        out.push({
          selector,
          tag,
          ...(id ? { id } : {}),
          ...(classes.length > 0 ? { classes } : {}),
          ...(href ? { href } : {}),
          ...(onclick ? { onclick } : {}),
          ...(Object.keys(dataAttrs).length > 0 ? { dataAttrs } : {}),
          ...(ariaLabel ? { ariaLabel } : {}),
          ...(text ? { text } : {}),
          cssSelector,
        });
        perSelector++;
      }
    });
  }

  return out;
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

// ---------------------------------------------------------------------------
// DOM-driven candidate selector discovery
// ---------------------------------------------------------------------------

const NOISE_CLASS_PATTERN = /(^|[\s-])(nav|header|footer|ads?|advert|banner|menu|logo|social|cookie|consent|gdpr|popup|modal|overlay|subscribe|newsletter|sidebar|share|drawer|tooltip)([\s-]|$)/i;
const NOISE_TAGS = new Set([
  "nav", "header", "footer", "aside", "form", "script", "style", "noscript",
  "template", "iframe", "svg", "canvas", "button", "input", "select", "textarea",
]);
const STRUCTURAL_TAGS = ["article"];

function escapeClassName(cls: string): string {
  return cls.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
}

/**
 * Validate selectors against the live HTML using cheerio.
 * Returns selectors that match at least one element, sorted by match count.
 */
export function validateSelectors(html: string, selectors: string[]): Array<{ selector: string; matchCount: number }> {
  const $ = load(html);
  const results: Array<{ selector: string; matchCount: number }> = [];

  for (const selector of selectors) {
    if (!selector || typeof selector !== "string") continue;
    try {
      const count = $(selector).length;
      if (count > 0) {
        results.push({ selector, matchCount: count });
      }
    } catch {
      // Invalid selector, skip
    }
  }

  return results.sort((a, b) => b.matchCount - a.matchCount);
}

export interface DomCandidate {
  selector: string;
  matchCount: number;
  totalTextLength: number;
}

/**
 * Discover candidate content selectors by scanning the live DOM for
 * repeating containers with class names. Filters out obvious noise.
 *
 * Returns up to `maxResults` selectors sorted by content density.
 */
export function extractDomCandidateSelectors(html: string, maxResults = 8): DomCandidate[] {
  const $ = load(html);

  // Pre-strip obvious noise so it doesn't pollute candidates
  for (const tag of ["script", "style", "noscript", "template", "iframe", "svg", "canvas"]) {
    try { $(tag).remove(); } catch { /* ignore */ }
  }

  const counts = new Map<string, { matchCount: number; totalTextLength: number }>();

  $("[class]").each((_, el) => {
    const node = $(el);
    const tag = (el as any).tagName?.toLowerCase?.() ?? "";
    if (!tag || NOISE_TAGS.has(tag)) return;

    const rawClass = node.attr("class") ?? "";
    if (!rawClass || NOISE_CLASS_PATTERN.test(rawClass)) return;

    // Use just the first class to keep selector specific but stable
    const classes = rawClass.split(/\s+/).filter(Boolean);
    if (classes.length === 0) return;
    const primary = classes[0];
    if (primary.length < 3) return;
    if (NOISE_CLASS_PATTERN.test(primary)) return;

    const selector = `${tag}.${escapeClassName(primary)}`;
    const textLen = node.text().trim().length;
    // Ignore tiny nodes (likely icons or wrappers)
    if (textLen < 20) return;

    const existing = counts.get(selector) ?? { matchCount: 0, totalTextLength: 0 };
    existing.matchCount += 1;
    existing.totalTextLength += textLen;
    counts.set(selector, existing);
  });

  // Include id-based candidates (uncommon, but useful)
  $("[id]").each((_, el) => {
    const node = $(el);
    const tag = (el as any).tagName?.toLowerCase?.() ?? "";
    if (!tag || NOISE_TAGS.has(tag)) return;

    const id = node.attr("id") ?? "";
    if (!id || /(^ad|cookie|consent|nav|footer|header|gdpr|popup)/i.test(id)) return;

    const selector = `#${escapeClassName(id)}`;
    const textLen = node.text().trim().length;
    if (textLen < 200) return; // ids should anchor substantial content

    counts.set(selector, { matchCount: 1, totalTextLength: textLen });
  });

  // Include bare structural tags only if they appear repeatedly and have text
  for (const tag of STRUCTURAL_TAGS) {
    const matches = $(tag);
    if (matches.length >= 3) {
      let totalLen = 0;
      matches.each((_, el) => {
        totalLen += $(el).text().trim().length;
      });
      if (totalLen >= 500) {
        counts.set(tag, { matchCount: matches.length, totalTextLength: totalLen });
      }
    }
  }

  const ranked = [...counts.entries()]
    .map(([selector, stats]) => ({ selector, ...stats }))
    .filter((c) => c.matchCount >= 1 && c.totalTextLength >= 100)
    .sort((a, b) => {
      const scoreA = a.totalTextLength + a.matchCount * 50;
      const scoreB = b.totalTextLength + b.matchCount * 50;
      return scoreB - scoreA;
    });

  return ranked.slice(0, maxResults);
}

/**
 * Combine LLM-proposed selectors with DOM-discovered candidates.
 * - Validates LLM selectors against live DOM, drops zero-match ones.
 * - Augments with top DOM candidates so the result always has high-signal selectors.
 *
 * Returns a deduplicated, ranked selector list.
 */
export function buildResilientSelectorSet(
  html: string,
  llmSelectors: string[],
  options: { maxSelectors?: number; minMatchCount?: number } = {},
): { selectors: string[]; validated: Array<{ selector: string; matchCount: number }>; domCandidates: DomCandidate[] } {
  const { maxSelectors = 8, minMatchCount = 1 } = options;

  const validated = validateSelectors(html, llmSelectors).filter(
    (entry) => entry.matchCount >= minMatchCount,
  );
  const domCandidates = extractDomCandidateSelectors(html, maxSelectors);

  const merged: string[] = [];
  const seen = new Set<string>();

  for (const entry of validated) {
    if (!seen.has(entry.selector)) {
      seen.add(entry.selector);
      merged.push(entry.selector);
    }
  }

  for (const candidate of domCandidates) {
    if (merged.length >= maxSelectors) break;
    if (!seen.has(candidate.selector)) {
      seen.add(candidate.selector);
      merged.push(candidate.selector);
    }
  }

  return {
    selectors: merged.slice(0, maxSelectors),
    validated,
    domCandidates,
  };
}
