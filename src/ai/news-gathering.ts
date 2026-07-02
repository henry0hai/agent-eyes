import type { SubTask } from "./goal-planner.js";
import type { UrlConfidence } from "./run-evaluator.js";
import { getUrlConfidence } from "./run-evaluator.js";
import type { DomainSkill } from "./skill-manager.js";

export interface GatherableItem {
  headline?: string;
  text?: string;
  url?: string;
  urlConfidence?: UrlConfidence;
}

const NAV_BOILERPLATE_PATTERNS = [
  /^(home|all|more|menu|search|login|logout|sign\s*in|sign\s*up|register|account|profile|cart|wishlist|help|support|faq|contact|about|privacy|terms|cookie|sitemap)$/i,
  /^(couldn['’]?t\s+play\s+content|playback\s+error|error\s*\d+|help\s*center)$/i,
  /^(coming\s*soon|now\s*showing|now\s*playing|see\s*more|view\s*all|read\s*more|next|previous|prev|back|skip)$/i,
  /^(en|vi|jp|ko|cn|fr|de|es|pt|ru|tr|it|ar)$/i,
  /^[\s\-\u2013\u2014|•·]*$/,
];

const JUNK_URL_PATTERNS = [
  /(^|\.)help\./i,
  /\/help(\/|$)/i,
  /\/support(\/|$)/i,
  /\/faq(\/|$)/i,
  /\/contact(\/|$)/i,
  /\/privacy(\/|$)/i,
  /\/terms(\/|$)/i,
  /\/cookie/i,
];

export function isNavLikeHeadline(headline: string): boolean {
  const trimmed = headline.trim();
  if (trimmed.length < 8) return true;
  return NAV_BOILERPLATE_PATTERNS.some((re) => re.test(trimmed));
}

// ---------------------------------------------------------------------------
// Generic / noisy content detection
// ---------------------------------------------------------------------------

/**
 * Phrases in snippets that indicate a section/category meta-description rather
 * than an actual news article summary. These are the kind of "about this page"
 * blurbs that describe what a section *contains* instead of reporting facts.
 */
const GENERIC_SNIPPET_PATTERNS = [
  // English meta-description phrases
  /\bthis\s+(?:section|page|category|area|hub)\s+(?:provides?|contains?|covers?|includes?|offers?|features?|presents?|shows?)/i,
  /\b(?:information|info)\s+(?:regarding|about|on|related\s+to)\b/i,
  /\b(?:latest|recent)\s+(?:updates?|news|articles?|stories?)\s+(?:on|about|regarding|from)\b/i,
  /\bnews\s+and\s+updates?\s+(?:about|on|regarding|from)\b/i,
  /\bcovers?\s+(?:topics?|news|stories|events?)\s+(?:such\s+as|including|like|related)\b/i,
  /\bstay\s+(?:updated|informed|tuned)\b/i,
  /\b(?:browse|explore|discover)\s+(?:more|all|our|the)\b/i,
  // Vietnamese meta-description phrases
  /\bcung\s+cấp\s+(?:thông\s+tin|tin\s+tức|bài\s+viết)/i,
  /\bcập\s+nhật\s+(?:tin\s+tức|thông\s+tin)\s+(?:về|liên\s+quan)/i,
  /\btổng\s+hợp\s+(?:tin\s+tức|thông\s+tin|bài\s+viết)/i,
  /\bchuyên\s+mục\s+(?:về|tin|bài)/i,
];

/**
 * Ad / promotional / sponsored content markers.
 */
const AD_PROMO_PATTERNS = [
  /\bsponsored\b/i,
  /\badvertis(?:ement|ing)\b/i,
  /\bpromoted?\s+(?:content|post|article)\b/i,
  /\bpaid\s+(?:content|partnership|post)\b/i,
  /\bnative\s+ad\b/i,
  // Vietnamese — \b doesn't work reliably with diacritics, so use
  // start-of-string / whitespace / end-of-string anchors instead.
  /(?:^|\s)qu\u1EA3ng\s*c\u00E1o(?:\s|$)/i,
  /(?:^|\s)t\u00E0i\s*tr\u1EE3(?:\s|$)/i,
  /(?:^|\s)n\u1ED9i\s+dung\s+(?:t\u00E0i\s+tr\u1EE3|qu\u1EA3ng\s+c\u00E1o|tr\u1EA3\s+ph\u00ED)(?:\s|$)/i,
];

/**
 * Headline patterns that look like topic/category labels rather than news.
 * These are short, comma-separated lists of topics without action verbs.
 * Example: "World Cup 2026 Schedule, Standings, and Predictions"
 */
const CATEGORY_HEADLINE_PATTERNS = [
  // Comma-separated topic lists ending with "and <topic>" — no verb = not news
  /^[A-Z][\w\s]+(?:,\s+[A-Z][\w\s]+)+(?:,?\s+and\s+[A-Z][\w\s]+)\.?$/,
  // Vietnamese equivalent: comma-separated nouns with "và"
  /^[A-ZÀ-Ỹ][\wÀ-ỹ\s]+(?:,\s+[A-ZÀ-Ỹ][\wÀ-ỹ\s]+)+(?:,?\s+và\s+[A-ZÀ-Ỹ][\wÀ-ỹ\s]+)\.?$/,
];

/**
 * Detect items whose content is a generic section/category description, an ad,
 * or a meta-description rather than actual news content.
 *
 * Returns true if the item should be filtered out.
 */
export function isGenericSectionDescription(headline: string, snippet: string): boolean {
  const combined = `${headline} ${snippet}`.trim();
  if (!combined) return false;

  // Check snippet for generic meta-description phrases
  if (snippet && GENERIC_SNIPPET_PATTERNS.some((re) => re.test(snippet))) {
    // Guard: if the snippet also contains reporting verbs (said, told, reported…)
    // it's likely genuine journalism that happens to use generic-sounding phrases.
    if (/\b(?:said|told|reported|revealed|announced|confirmed|denied|warned)\b/i.test(snippet)) {
      // Don't flag — this is likely a real news article
    } else {
      return true;
    }
  }

  // Check combined text for ad/promo markers
  if (AD_PROMO_PATTERNS.some((re) => re.test(combined))) {
    return true;
  }

  // Check headline for category-label pattern (only if snippet is also generic/short)
  // A category headline with a substantial snippet might still be a valid article
  if (snippet.length < 80 && CATEGORY_HEADLINE_PATTERNS.some((re) => re.test(headline.trim()))) {
    return true;
  }

  return false;
}

export function isNewsCollectionGoal(goalText: string): boolean {
  return /news|article|headline|summarize|list/i.test(goalText);
}

export function truncateAtWordBoundary(text: string, maxChars: number): string {
  const normalized = text.trim();
  if (normalized.length <= maxChars) return normalized;
  const slice = normalized.slice(0, maxChars + 1);
  const match = slice.match(/^(.*)\s+\S*$/);
  const safeCut = match && match[1].length > Math.floor(maxChars * 0.6) ? match[1] : normalized.slice(0, maxChars);
  return `${safeCut.trimEnd()}...`;
}

/**
 * Strong URL gate for news/article requests.
 * These are known non-article hubs (podcast/video/tag/section roots) that
 * should never be counted as collected news items.
 */
export function isHardRejectedNewsUrl(url: string): boolean {
  return isHardRejectedNewsUrlByPatterns(url, []);
}

function isHardRejectedNewsUrlByPatterns(
  url: string,
  hardRejectNewsUrlPatterns: string[] = [],
): boolean {
  const customPatterns = hardRejectNewsUrlPatterns
    .map((pattern) => {
      try {
        return new RegExp(pattern, "i");
      } catch {
        return null;
      }
    })
    .filter((re): re is RegExp => re !== null);

  try {
    const parsed = new URL(url);
    const hostAndPath = `${parsed.hostname}${parsed.pathname}`;
    return customPatterns.some((re) => re.test(url) || re.test(hostAndPath) || re.test(parsed.pathname));
  } catch {
    return customPatterns.some((re) => re.test(url));
  }
}

/**
 * Collect URLs that should be hard-rejected for news goals. The caller can
 * feed these into domain skill learning (`junkUrlPatterns`) so future runs
 * block them immediately without relying on static rules only.
 */
export function collectHardRejectedNewsUrls(
  items: GatherableItem[],
  isNewsGoal?: boolean,
  hardRejectNewsUrlPatterns: string[] = [],
): string[] {
  if (!isNewsGoal) return [];

  const urls = new Set<string>();
  for (const item of items) {
    const url = String(item.url || "").trim();
    if (!url) continue;
    if (isHardRejectedNewsUrlByPatterns(url, hardRejectNewsUrlPatterns)) {
      urls.add(url);
    }
  }
  return Array.from(urls);
}

export function filterUsefulItems(
  items: GatherableItem[],
  currentUrl: string,
  junkUrlPatterns?: string[],
  articleUrlPatterns?: string[],
  isNewsGoal?: boolean,
  hardRejectNewsUrlPatterns: string[] = [],
): GatherableItem[] {
  const candidates: GatherableItem[] = items.flatMap((item) => {
    const headline = (item.headline || item.text || "").trim();
    const bodyText = String(item.text ?? "").trim();
    if (!headline) return [];
    if (isNavLikeHeadline(headline)) return [];
    if (/couldn['']?t\s+play\s+content|playback\s+error|error\s*\d+/i.test(`${headline} ${bodyText}`)) {
      return [];
    }
    // Drop items with generic section descriptions, ads, or promo content
    if (isNewsGoal && isGenericSectionDescription(headline, bodyText)) {
      return [];
    }

    const url = item.url;
    if (url && url === currentUrl) return [];
    if (url && JUNK_URL_PATTERNS.some((re) => re.test(url))) return [];
    if (isNewsGoal && url && isHardRejectedNewsUrlByPatterns(url, hardRejectNewsUrlPatterns)) return [];
    if (isNewsGoal && !url) return [];

    if (url && junkUrlPatterns && junkUrlPatterns.length > 0) {
      for (const pattern of junkUrlPatterns) {
        try {
          if (new RegExp(pattern, "i").test(url)) {
            return [];
          }
        } catch {
          // Ignore invalid regex patterns.
        }
      }
    }

    if (url && isNewsGoal) {
      return [{ ...item, urlConfidence: getUrlConfidence(url, undefined, articleUrlPatterns) }];
    }

    return [{ ...item, urlConfidence: url ? "high" : "missing" }];
  });

  // Smart filtering: when collecting news, prefer high-confidence article URLs.
  // Only fall back to low-confidence items if there aren't enough high-confidence ones.
  if (isNewsGoal) {
    const high = candidates.filter((c) => c.urlConfidence === "high");
    const low = candidates.filter((c) => c.urlConfidence === "low");
    // If we have at least 3 high-confidence items, drop the low-confidence ones
    // to prevent hub/section pages from polluting the collected data.
    if (high.length >= 3) {
      return high;
    }
    // Otherwise keep all — the page might not have learned patterns yet.
    return [...high, ...low];
  }

  return candidates;
}

export function getRequiredItemThreshold(requestedItemCount: number | null): number | null {
  if (!requestedItemCount) return null;
  return Math.max(1, Math.ceil(requestedItemCount * 0.8));
}

export function getNewsCollectionStatus(input: {
  goalText: string;
  requestedItemCount: number | null;
  foundItemCount: number;
}) {
  const { goalText, requestedItemCount, foundItemCount } = input;
  const isNewsGoal = isNewsCollectionGoal(goalText);
  const requiredThreshold = getRequiredItemThreshold(requestedItemCount);
  return {
    isNewsGoal,
    requestedItemCount,
    requiredThreshold,
    foundItemCount,
    shortfall: !!(isNewsGoal && requiredThreshold && foundItemCount < requiredThreshold),
  };
}

export function getFallbackNewsListingUrls(
  currentUrl: string,
  skill?: Pick<DomainSkill, "domain" | "patterns"> | null,
  fixedPaths: string[] = ["/tin-moi-nhat.htm", "/latest", "/news", "/thoi-su"],
): string[] {
  if (!currentUrl) return [];

  let current: URL;
  try {
    current = new URL(currentUrl);
  } catch {
    return [];
  }

  const candidates = new Set<string>();
  const patterns = Array.isArray(skill?.patterns) ? skill.patterns : [];
  for (const pattern of patterns) {
    const urlPattern = String(pattern?.urlPattern || "").trim();
    if (!urlPattern || urlPattern === current.hostname || urlPattern === skill?.domain) continue;
    const suffix = urlPattern.replace(/^[^/]+/, "").replace(/^\/+/, "");
    if (suffix) {
      candidates.add(`${current.origin}/${suffix}`);
    }
  }

  for (const fixedPath of fixedPaths) {
    candidates.add(`${current.origin}${fixedPath}`);
  }

  candidates.delete(currentUrl);
  return Array.from(candidates);
}

export function shouldEnforceNewsCollectionThreshold(subTask: Pick<SubTask, "title" | "intent" | "successCriteria" | "suggestedTools">): boolean {
  const text = `${subTask.title} ${subTask.intent} ${subTask.successCriteria}`.toLowerCase();
  const collectionSignals = /extract|collect|analy[sz]e|headline|headlines|items?|stories|summar(?:y|ize)/.test(text);
  const navigationSignals = /navigate|homepage|loaded on|browser is on|browser is loaded|open the homepage|go to/.test(text);

  return collectionSignals && !navigationSignals;
}