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