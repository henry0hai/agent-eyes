import { extractFoundItems } from "./chunked-answer-builder.js";
import type { GeneralAgentState } from "./general-agent-state.js";
import { detectRequiresInteraction, type SubTask } from "./goal-planner.js";

export function isVideoMetricsGoal(goalText: string): boolean {
  const g = goalText.toLowerCase();
  const asksVideo = /(youtube|video|official|watch)/.test(g);
  const asksMetrics =
    /(likes?|th[ii]ch|view|views|luot\s*xem|release\s*date|ngay\s*phat\s*hanh|date)/.test(g);
  return asksVideo && asksMetrics;
}

export function extractFirstWatchUrlFromFocusedContent(text: string): string | null {
  if (!text) return null;
  const watchRe = /(https?:\/\/(?:www\.)?(?:youtube\.com\/watch\?v=[^\s)]+|youtu\.be\/[^\s)]+))/gi;
  const matches = text.match(watchRe) ?? [];
  for (const raw of matches) {
    const cleaned = raw.replace(/[),.;]+$/, "");
    if (/youtube\.com\/watch\?v=|youtu\.be\//i.test(cleaned)) return cleaned;
  }
  return null;
}

export function hasVideoMetricsEvidence(text: string): boolean {
  const hasViewSignal =
    /\b\d{1,3}(?:[.,]\d{3})*(?:\s*(?:views?|lượt\s*xem|M\s*views?|K\s*views?|plays?))\b/i.test(text) ||
    /\bviews?\b|\blượt\s*xem\b/i.test(text);
  const hasLikeSignal =
    /\b\d{1,3}(?:[.,]\d{3})*(?:\s*(?:likes?|thích|like))\b/i.test(text) ||
    /\blikes?\b|\blượt\s*thích\b/i.test(text);
  const hasDateSignal =
    /\b(?:19|20)\d{2}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b|\b\d{1,2}[\/\-]\d{1,2}[\/\-](?:19|20)?\d{2}\b/i.test(text) ||
    /\breleased?\b|\bpublish(?:ed)?\b|\bupload(?:ed)?\b|ngày\s*phát\s*hành/i.test(text);
  const hasFailureNarrative =
    /not\s+captured|not\s+available|could\s+not\s+extract|not\s+explicitly\s+provided|không\s+thể\s+trích\s+xuất/i.test(text);
  return hasViewSignal && hasLikeSignal && hasDateSignal && !hasFailureNarrative;
}

export function stripDiacritics(text: string): string {
  // Normalize Vietnamese/accented characters to plain ASCII.
  // e.g. "Tân Phú" -> "tan phu", "Hồ Chí Minh" -> "ho chi minh".
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d");
}

export function normalizeWords(text: string): string[] {
  return stripDiacritics(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

export function containsTargetCinema(text: string, cinemaName: string | undefined): boolean {
  if (!cinemaName) return true;
  const hay = stripDiacritics(text.toLowerCase());
  const tokens = normalizeWords(cinemaName);
  if (tokens.length === 0) return true;

  const generic = new Set(["cgv", "cinema", "theatre", "theater", "mall", "aeon"]);
  const specificTokens = tokens.filter((t) => !generic.has(t));

  const totalMatched = tokens.filter((t) => hay.includes(t)).length;
  const minTotal = Math.max(2, Math.ceil(tokens.length * 0.6));
  const hasSpecific = specificTokens.length === 0 || specificTokens.some((t) => hay.includes(t));

  return totalMatched >= minTotal && hasSpecific;
}

export function containsTargetMovie(text: string, movieName: string | undefined): boolean {
  if (!movieName) return true;
  const hay = stripDiacritics(text.toLowerCase());
  const tokens = normalizeWords(movieName)
    .map((w) => w.replace(/s$/, ""));
  if (tokens.length === 0) return true;

  const hayNorm = hay.replace(/s\b/g, "");
  const totalMatched = tokens.filter((t) => hayNorm.includes(t)).length;
  const minTotal = Math.max(1, Math.ceil(tokens.length * 0.5));
  return totalMatched >= minTotal;
}

export function hasRequestedTomorrowSignal(text: string, entities: any, goalText: string): boolean {
  const g = goalText.toLowerCase();
  const asksTomorrow = /tomorrow|ngày\s*mai/.test(g)
    || /tomorrow|ngày\s*mai/.test(String(entities?.dateRange ?? "").toLowerCase());
  if (!asksTomorrow) return true;

  const t = text.toLowerCase();
  if (/tomorrow|ngày\s*mai/.test(t)) return true;

  const now = new Date();
  const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const yyyy = tomorrow.getFullYear();
  const mm = String(tomorrow.getMonth() + 1).padStart(2, "0");
  const dd = String(tomorrow.getDate()).padStart(2, "0");

  const compact = `${yyyy}${mm}${dd}`;
  const iso = `${yyyy}-${mm}-${dd}`;
  const dmySlash = `${dd}/${mm}`;
  const mdySlash = `${mm}/${dd}`;

  return t.includes(compact) || t.includes(iso) || t.includes(dmySlash) || t.includes(mdySlash);
}

export function buildStrictEvidenceBlob(state: GeneralAgentState): string {
  const found = extractFoundItems(state.collectedData)
    .slice(0, 60)
    .map((it) => `${it.headline || ""} ${it.snippet || ""} ${it.url || ""}`)
    .join("\n");
  // Exclude interaction logs, navigation logs, and completed subtask status logs to prevent false evidence triggers
  const filteredData = state.collectedData.filter((fact) => {
    const lower = fact.toLowerCase();
    return (
      !lower.startsWith("navigated to:") &&
      !lower.includes("clicked") &&
      !lower.includes("recovery") &&
      !lower.includes("completed")
    );
  });
  const raw = `${state.currentUrl}\n${state.focusedContent}\n${found}\n${filteredData.join("\n")}`.toLowerCase();
  return stripDiacritics(raw);
}

/**
 * Helper to check if showtimes in collectedData match the target cinema on cgv.vn.
 * Returns true if showtimes exist in memory but none of their ticket booking URLs
 * match the site ID of the target cinema.
 */
export function isCgvShowtimeMismatch(state: GeneralAgentState, targetCinema: string | undefined): boolean {
  if (!targetCinema || !/cgv\.vn/.test(state.currentUrl || "")) {
    return false;
  }

  // If we are currently on the target cinema's page, and it has times rendered in the DOM/focusedContent,
  // then we have valid matching showtimes.
  if (
    containsTargetCinema(state.currentUrl, targetCinema) &&
    (/\b([01]?\d|2[0-3]):[0-5]\d\b/.test(state.focusedContent) || /\b\d{1,2}\s*(?:am|pm)\b/i.test(state.focusedContent))
  ) {
    return false;
  }

  const targetCinemaTokens = normalizeWords(targetCinema)
    .filter((w) => !["cgv", "mall", "aeon", "cinema", "theatre", "theater"].includes(w));
  if (targetCinemaTokens.length === 0) return false;

  let targetSiteId: string | null = null;
  for (const fact of state.collectedData) {
    if (fact.includes("Clickable widget:") && fact.includes("cgv_site_")) {
      const match = fact.match(/cgv_site_(\d+)/);
      if (match) {
        const siteId = match[1];
        const factNormalized = stripDiacritics(fact.toLowerCase());
        const matches = targetCinemaTokens.every((tok) => factNormalized.includes(tok));
        if (matches) {
          targetSiteId = siteId;
          break;
        }
      }
    }
  }

  if (targetSiteId) {
    const foundItems = extractFoundItems(state.collectedData);
    const showtimeUrls = foundItems
      .map((it) => it.url || "")
      .filter((url) => url.includes("booking/tickets/site/"));

    if (showtimeUrls.length > 0) {
      const hasMatchingSiteId = showtimeUrls.some((url) => url.includes(`/site/${targetSiteId}/`));
      return !hasMatchingSiteId;
    }
  }

  return false;
}

/**
 * Helper to check if showtimes in collectedData match the target date on cgv.vn.
 * Returns true if showtimes exist in memory but none of their ticket booking URLs
 * match the target date format (e.g. /dy/YYYYMMDD).
 */
export function isCgvShowtimeDateMismatch(state: GeneralAgentState, goalText: string): boolean {
  if (!/cgv\.vn/.test(state.currentUrl || "")) {
    return false;
  }
  const g = goalText.toLowerCase();
  const asksTomorrow = g.includes("tomorrow") || g.includes("mai") || g.includes("mốt");
  const asksToday = g.includes("today") || g.includes("nay") || g.includes("hôm nay");

  if (!asksTomorrow && !asksToday) return false;

  const now = new Date();
  const targetDate = asksTomorrow
    ? new Date(now.getTime() + 24 * 3600 * 1000)
    : now;

  const mm = String(targetDate.getMonth() + 1).padStart(2, "0");
  const dd = String(targetDate.getDate()).padStart(2, "0");
  const compactDate = `${targetDate.getFullYear()}${mm}${dd}`; // e.g., "20260702"
  const formattedDmy = `${dd}/${mm}`; // e.g., "02/07" or "2/7"

  // If the current page contains the formatted date, and it has times:
  const pageText = `${state.overallSummary} ${state.focusedContent}`.toLowerCase();
  if (
    (pageText.includes(compactDate) || pageText.includes(formattedDmy)) &&
    (/\b([01]?\d|2[0-3]):[0-5]\d\b/.test(state.focusedContent) || /\b\d{1,2}\s*(?:am|pm)\b/i.test(state.focusedContent))
  ) {
    return false;
  }

  const foundItems = extractFoundItems(state.collectedData);
  const showtimeUrls = foundItems
    .map((it) => it.url || "")
    .filter((url) => url.includes("booking/tickets/site/"));

  if (showtimeUrls.length > 0) {
    const hasMatchingDate = showtimeUrls.some((url) => url.includes(`/dy/${compactDate}`));
    return !hasMatchingDate;
  }

  return false;
}

/**
 * Check if we are on a schedule/booking page that already has date-filtered
 * showtimes or event times rendered in the DOM. When true, the extraction
 * sub-task should read the DOM in-place rather than navigating to a detail page.
 *
 * Generic: works for any cinema/venue/booking site by checking:
 *   - The plan requires interactive scheduling (strategy or outputSpec signal)
 *   - The page contains time-format patterns (HH:MM or "9 am" etc.)
 *   - A date tab or time-filter interaction has occurred (from history/collectedData)
 */
export function isShowtimeExtractionReady(state: GeneralAgentState): boolean {
  // Must be on a page that's part of a schedule/booking goal
  const plan = state.plan;
  const hasScheduleGoal =
    plan?.strategy === "location-first" ||
    plan?.strategy === "movie-first" ||
    plan?.outputSpec?.requiresInteraction === true;

  if (!hasScheduleGoal) return false;

  // Page must show time patterns — either visible in focusedContent or
  // collected data contains showtime evidence
  const hasTimesOnPage =
    /\b([01]?\d|2[0-3]):[0-5]\d\b/.test(state.focusedContent) ||
    /\b\d{1,2}\s*(?:am|pm)\b/i.test(state.focusedContent);

  // Or collected data shows that we've already picked up schedule-related
  // items from an analysis of this page
  const hasScheduleEvidence = state.collectedData.some(
    (f) =>
      f.startsWith("Date tab:") ||
      /booking\/tickets|showtime|session-time|schedule/i.test(f),
  );

  // We also need to confirm that the cinema/venue has been reached —
  // check if the target cinema appears in the current URL or page content
  const targetCinema = plan?.entities?.cinemas?.[0] as string | undefined;
  const onTargetPage = targetCinema
    ? containsTargetCinema(`${state.currentUrl} ${state.overallSummary}`, targetCinema)
    : true; // No specific cinema required

  return onTargetPage && (hasTimesOnPage || hasScheduleEvidence);
}

/**
 * Detect when the LLM is about to navigate away from a schedule page
 * during a showtime/schedule extraction sub-task. Returns true if:
 *   - We are on a schedule page with data ready (isShowtimeExtractionReady)
 *   - The active sub-task is about extracting/finding schedule data (not navigating)
 *   - The LLM wants to click a detail-page link or browser_navigate to a different page
 *
 * Generic: detects navigation to detail pages by checking for common patterns
 * (links ending in .html, movie/event slugs, external URLs) without hardcoding
 * specific site selectors.
 */
export function isNavigateAwayDuringExtraction(
  state: GeneralAgentState,
  decision: { action: string; arguments?: any },
  currentSubTaskText: string,
): boolean {
  if (!isShowtimeExtractionReady(state)) return false;

  // Only guard during extraction sub-tasks (not navigation/selection sub-tasks)
  const subTaskLower = currentSubTaskText.toLowerCase();
  const isExtractionSubTask =
    /extract|find.*(?:showtime|schedule|time)|list.*(?:showtime|schedule)|get.*(?:showtime|schedule)|collect.*(?:showtime|schedule)/.test(subTaskLower) &&
    !/navigate|go\s+to|open.*page|search\s+for|select.*cinema|select.*date/.test(subTaskLower);

  if (!isExtractionSubTask) return false;

  const { action, arguments: args } = decision;

  // Detect browser_navigate to a detail page (away from the schedule page)
  if (action === "browser_navigate" && typeof args?.url === "string") {
    const targetUrl = args.url as string;
    // Navigation to a different page from the current schedule page
    // Detail pages typically: end in .html, contain movie/film/event slugs
    const isDetailPage =
      /\.html(\?|#|$)/.test(targetUrl) ||
      /\/movies?\/|\/film\/|\/phim\/|\/event\//.test(targetUrl);
    // Also catch navigation to a completely different path on the same domain
    try {
      const current = new URL(state.currentUrl);
      const target = new URL(targetUrl);
      const sameDomain = current.hostname === target.hostname;
      const differentPath = current.pathname !== target.pathname;
      return sameDomain && differentPath && isDetailPage;
    } catch {
      return isDetailPage;
    }
  }

  // Detect browser_interact(click) on a link that would navigate to a detail page
  if (action === "browser_interact" && args?.action === "click" && typeof args?.target === "string") {
    const target = args.target as string;
    // Selectors that point to detail page links (href containing .html, movie slugs, etc.)
    return (
      /href.*\.html/i.test(target) ||
      /a\[href\*=/i.test(target) ||
      // Generic anchor selectors that pick a specific movie/item link on a listing page
      /^a\.(movie|film|poster|product|item)/i.test(target.trim())
    );
  }

  return false;
}

export function getShowtimeGoalStatus(
  state: GeneralAgentState,
  goalText: string,
): { requiresStrictEvidence: boolean; satisfied: boolean; missing: string[] } {
  const g = goalText.toLowerCase();
  const hasScheduleIntent =
    /showtime|schedule|booking|session|lịch|chiếu|suất|mua\s*v[eê]/.test(g);
  const requiresInteraction = detectRequiresInteraction(goalText);
  const requiresStrictEvidence = hasScheduleIntent && requiresInteraction;

  if (!requiresStrictEvidence) {
    return { requiresStrictEvidence: false, satisfied: true, missing: [] };
  }

  const entities = state.plan?.entities;
  const blob = buildStrictEvidenceBlob(state);

  let hasShowtimes = false;
  if (/cgv\.vn/.test(state.currentUrl || "")) {
    const hasTimesOnCurrentPage = /\b([01]?\d|2[0-3]):[0-5]\d\b/.test(state.focusedContent) || /\b\d{1,2}\s*(?:am|pm)\b/i.test(state.focusedContent);
    const foundItems = extractFoundItems(state.collectedData);
    const showtimeUrls = foundItems
      .map((it) => it.url || "")
      .filter((url) => url.includes("booking/tickets/site/"));
    hasShowtimes = hasTimesOnCurrentPage || showtimeUrls.length > 0;
  } else {
    hasShowtimes =
      /\b([01]?\d|2[0-3]):[0-5]\d\b/.test(blob) ||
      /\b\d{1,2}\s*(?:am|pm)\b/i.test(blob);
  }

  const targetMovie = entities?.movies?.[0] as string | undefined;
  const hasMovie = containsTargetMovie(blob, targetMovie);

  const targetCinema = entities?.cinemas?.[0] as string | undefined;
  let hasCinema = targetCinema
    ? containsTargetCinema(blob, targetCinema)
    : /\bcgv\b|cinema|theatre|theater/.test(blob);

  if (hasCinema && isCgvShowtimeMismatch(state, targetCinema)) {
    hasCinema = false;
  }

  let hasTomorrowSignal = hasRequestedTomorrowSignal(blob, entities, goalText);
  if (hasTomorrowSignal && isCgvShowtimeDateMismatch(state, goalText)) {
    hasTomorrowSignal = false;
  }

  const missing: string[] = [];
  if (!hasMovie) missing.push("movie");
  if (!hasCinema) missing.push("cinema");
  if (!hasShowtimes) missing.push("showtimes");
  if (!hasTomorrowSignal) missing.push("tomorrow/date");

  return {
    requiresStrictEvidence,
    satisfied: missing.length === 0,
    missing,
  };
}

export const evidenceUrlContext = {
  currentUrl: "",
};

/**
 * Pre-gate for chunked-builder: check if collected items look goal-relevant.
 * Prevents rendering junk items (footer links, menu text) when they lack
 * signals matching the goal (cinema names, showtimes, entities).
 */
export function itemsLookRelevant(
  items: Array<{ headline?: string; text?: string; snippet?: string; url?: string }>,
  goal: string,
  entities: any,
): boolean {
  if (items.length === 0) return false;

  const goalLower = goal.toLowerCase();
  const requiresShowtime = /showtime|schedule|booking|session|time/.test(goalLower);
  const requiresCinema = /cinema|theatre|theater|cgv|aeon/.test(goalLower);
  const requiresMovie = entities?.movies && entities.movies.length > 0;

  let movieSignalFound = false;
  let cinemaSignalFound = false;
  let showtimeSignalFound = false;

  for (const item of items) {
    const itemText = `${item.headline || ""} ${item.text || ""} ${item.snippet || ""}`.toLowerCase();

    if (requiresMovie && entities.movies.length > 0) {
      if (entities.movies.some((m: string) => containsTargetMovie(itemText, m))) {
        movieSignalFound = true;
      }
    }

    if (requiresCinema) {
      if (/cinema|theatre|theater|cgv|aeon|mall/.test(itemText)) {
        cinemaSignalFound = true;
      }
    }

    if (requiresShowtime) {
      if (/\d{1,2}:\d{2}|session|showing|time slot|giờ|buổi|lịch|chiếu/.test(itemText)) {
        showtimeSignalFound = true;
      }
    }
  }

  const isSPAGoal = requiresShowtime || requiresCinema;
  if (isSPAGoal) {
    const signalCount = (movieSignalFound ? 1 : 0) + (cinemaSignalFound ? 1 : 0) + (showtimeSignalFound ? 1 : 0);
    if (signalCount < 2) {
      console.log(
        `⚠️ Items lack SPA-goal signals: movie=${movieSignalFound}, cinema=${cinemaSignalFound}, showtime=${showtimeSignalFound}`,
      );
      return false;
    }

    const targetCinema = entities?.cinemas?.[0] as string | undefined;
    const hasTargetCinemaItem = !targetCinema
      || (evidenceUrlContext.currentUrl && containsTargetCinema(evidenceUrlContext.currentUrl, targetCinema))
      || items.some((item) => {
        const itemText = `${item.headline || ""} ${item.text || ""} ${item.url || ""}`;
        return containsTargetCinema(itemText, targetCinema);
      });

    const asksTomorrow = /tomorrow|ngày\s*mai/.test(goal.toLowerCase())
      || /tomorrow|ngày\s*mai/.test(String(entities?.dateRange ?? "").toLowerCase());
    const hasTargetDateItem = !asksTomorrow || items.some((item) => {
      const itemText = `${item.headline || ""} ${item.text || ""} ${item.url || ""}`;
      return hasRequestedTomorrowSignal(itemText, entities, goal);
    });

    if (!hasTargetCinemaItem || !hasTargetDateItem) {
      console.log(
        `⚠️ Items fail target constraints: targetCinemaItem=${hasTargetCinemaItem}, targetDateItem=${hasTargetDateItem}`,
      );
      return false;
    }
  }

  return true;
}

export function isModalOrBookingSubTaskText(text: string): boolean {
  return /\bmodal\b|\bwidget\b|open\s+.*\bbooking\b|\bbuy\b|mua\s*v[eê]|book\s*now|btn-booking/.test(
    text.toLowerCase(),
  );
}

export function hasModalOpenEvidence(blob: string): boolean {
  const b = blob.toLowerCase();
  return (
    /\bmodal\b|\bdialog\b|\boverlay\b|colorbox|cbox/i.test(b) ||
    /getscheduledate|ajaxschedule|cinemas-area|session-time|showtime-grid/i.test(b) ||
    /#cgv\d{8}\b|cgv\d{8}/i.test(b) ||
    /date tab:|clickable widget:/i.test(b)
  );
}

export function getRememberedTomorrowDateSelector(state: GeneralAgentState, entities: any): string | null {
  const asksTomorrow =
    /tomorrow|ngày\s*mai/.test(String(state.plan?.sanitizedGoal ?? "").toLowerCase()) ||
    /tomorrow|ngày\s*mai/.test(String(entities?.dateRange ?? "").toLowerCase());
  if (!asksTomorrow) return null;

  const now = new Date();
  const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const y = tomorrow.getFullYear();
  const m = String(tomorrow.getMonth() + 1).padStart(2, "0");
  const d = String(tomorrow.getDate()).padStart(2, "0");
  const yyyymmdd = `${y}${m}${d}`;
  const ddOnly = `_${d}`;
  const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][tomorrow.getDay()];

  const dateFacts = state.collectedData.filter((f) => f.startsWith("Date tab:"));
  if (dateFacts.length === 0) return null;

  const exact =
    dateFacts.find((f) => f.includes(yyyymmdd)) ||
    dateFacts.find((f) => f.includes(`_${dow}_`) && f.includes(ddOnly)) ||
    dateFacts.find((f) => f.toLowerCase().includes("tomorrow"));
  if (!exact) return null;

  const mSel = exact.match(/click selector\s+"([^"]+)"/i);
  const selector = mSel?.[1] ?? null;
  if (!selector) return null;

  const isGeneric = /^(a|button|div|span|li|div\.day)$/i.test(selector.trim());
  if (!isGeneric) return selector;

  const dateMatch = exact.match(/(20\d{2})(0[1-9]|1[0-2])([0-2]\d|3[01])/);
  if (dateMatch) {
    const full = `${dateMatch[1]}${dateMatch[2]}${dateMatch[3]}`;
    return `div.day[onclick*='${full}']`;
  }

  const onclickMatch = exact.match(/onclick=([^\)]*\))/i);
  if (onclickMatch) {
    const safe = onclickMatch[1].replace(/"/g, '\\"');
    return `div.day[onclick*="${safe}"]`;
  }

  return selector;
}

export function isOverlyGenericClickTarget(target: string): boolean {
  const t = target.trim().toLowerCase();
  return [
    "a",
    "button",
    "div",
    "span",
    "li",
    "div.day",
    "#colorbox",
    ".cboxoverlay",
    ".cboxwrapper",
    ".modal",
    ".overlay",
    ".ui-widget-overlay",
    "body",
    "html",
  ].includes(t);
}

export function getRememberedBookingButtonSelector(state: GeneralAgentState): string | null {
  const widgetFacts = state.collectedData.filter((f) => f.startsWith("Clickable widget:"));
  if (widgetFacts.length === 0) return null;

  const preferred = widgetFacts.find((f) => {
    const lower = f.toLowerCase();
    const textMatch = f.match(/text="([^"]+)"/i);
    const textLower = (textMatch?.[1] ?? "").toLowerCase();
    return (
      /btn-booking|quickbooking/.test(lower) &&
      (/mua vé|buy|book/.test(textLower))
    );
  }) || widgetFacts.find((f) => /btn-booking|quickbooking/i.test(f));

  if (!preferred) return null;
  const m = preferred.match(/selector="([^"]+)"/i);
  return m?.[1] ?? null;
}

export function verifySubTaskEvidence(
  subTask: SubTask,
  state: GeneralAgentState,
  entities: any,
): { ok: boolean; reason?: string } {
  if (state.subTaskStepCount >= subTask.stepBudget * 2) {
    return { ok: true };
  }

  const subTaskText = `${subTask.title} ${subTask.intent} ${subTask.successCriteria}`.toLowerCase();
  const requiredTokens = new Set<string>();

  const subTaskWords = subTaskText
    .match(/\b[\w'-]{2,}\b/g)
    ?.filter((w) => !/^(the|and|for|with|that|this|your|their|which|is|as|or)$/.test(w)) || [];
  for (const word of subTaskWords) {
    if (/cinema|showtime|schedule|booking|select|filter|date|city|movie|time|session|theatre|theater|showtim/.test(word)) {
      requiredTokens.add(word);
    }
  }

  if (entities?.movies && Array.isArray(entities.movies)) {
    for (const m of entities.movies) {
      if (typeof m === "string") {
        const words = m.toLowerCase().split(/\s+/);
        requiredTokens.add(words[0]);
      }
    }
  }
  if (entities?.cinemas && Array.isArray(entities.cinemas)) {
    for (const c of entities.cinemas) {
      if (typeof c === "string") {
        const words = c.toLowerCase().split(/[\s-]+/);
        for (const w of words) {
          if (w.length >= 2) {
            requiredTokens.add(w);
          }
        }
      }
    }
  }
  if (entities?.cities && Array.isArray(entities.cities)) {
    for (const city of entities.cities) {
      if (typeof city === "string") {
        requiredTokens.add(city.toLowerCase().split(/\s+/)[0]);
      }
    }
  }

  const evidenceBlob = `${state.focusedContent} ${state.collectedData.join(" ")} ${state.currentUrl}`.toLowerCase();
  const strictEvidenceBlob = buildStrictEvidenceBlob(state);

  const isNavigateTask = /\bnavigate\b|\bgoto\b|deep-?link|landing|open\s+the\s+.*\s+page|search\s+or\s+navigate/.test(
    subTaskText,
  );
  const targetMovie = String(entities?.movies?.[0] ?? "").trim();
  const targetMovieWords = normalizeWords(targetMovie);
  const movieMentionedInSubtask =
    /\bmovie\b|movie\s+page|movie\s+details|dedicated\s+movie/.test(subTaskText)
    || targetMovieWords.some((w) => subTaskText.includes(w));

  const criteriaText = String(subTask.successCriteria ?? "").toLowerCase();
  const hintedUrl = criteriaText.match(/https?:\/\/\S+/)?.[0] ?? "";

  if (isNavigateTask && !movieMentionedInSubtask && hintedUrl) {
    const currentUrlNorm = stripDiacritics(String(state.currentUrl || "").toLowerCase());
    const hintedNorm = stripDiacritics(hintedUrl.toLowerCase());
    if (currentUrlNorm.includes(hintedNorm)) {
      return { ok: true };
    }
  }

  if (isNavigateTask && movieMentionedInSubtask) {
    const targetCinema = String(entities?.cinemas?.[0] ?? "").trim();

    const normalizeSlug = (s: string): string => normalizeWords(s).join("-");
    const expectedSlug =
      normalizeSlug(targetMovie) ||
      normalizeSlug(targetCinema) ||
      (hintedUrl ? normalizeSlug(hintedUrl.split("/").pop() || "") : "");

    const currentUrlNorm = stripDiacritics(String(state.currentUrl || "").toLowerCase());
    let pathNorm = "";
    let hostname = "";
    try {
      const u = new URL(state.currentUrl);
      pathNorm = stripDiacritics(u.pathname.toLowerCase());
      hostname = stripDiacritics(u.hostname.toLowerCase());
    } catch {
      // Keep empty path/host and fall back to conservative checks.
    }
    const pageNorm = stripDiacritics(`${state.overallSummary} ${state.focusedContent}`.toLowerCase());
    const movieNorm = stripDiacritics(targetMovie.toLowerCase());
    const cinemaNorm = stripDiacritics(targetCinema.toLowerCase());
    const isSerpLike =
      state.currentPageType === "search-results"
      || /(^|\.)google\./.test(hostname)
      || pathNorm === "/search";

    const landedByUrl = !isSerpLike && expectedSlug.length > 0 && pathNorm.includes(expectedSlug.replace(/-+/g, "-"));
    const landedByMovie = !isSerpLike && movieNorm.length > 0 && pageNorm.includes(movieNorm);
    const landedByCinema = !isSerpLike && cinemaNorm.length > 0 && containsTargetCinema(pageNorm, targetCinema);
    const landedByHintedUrl = hintedUrl.length > 0 && currentUrlNorm.includes(stripDiacritics(hintedUrl.toLowerCase()));

    const hasLandingEvidence = landedByUrl || landedByMovie || landedByCinema || landedByHintedUrl;
    if (!hasLandingEvidence) {
      const targetLabel = targetMovie || targetCinema || hintedUrl || "target page";
      return {
        ok: false,
        reason: `Sub-task requires landing on ${targetLabel}; still on ${state.currentUrl}`,
      };
    }
  }

  const isCinemaDateSelectionTask =
    /verify\s+date\s+tabs|date\s+tabs|date\s+options|select\s+.*cinema|target\s+cinema/.test(subTaskText)
    && /cinema|cgv|mall|aeon|date|tomorrow/.test(subTaskText);
  if (isCinemaDateSelectionTask) {
    const targetCinema = entities?.cinemas?.[0] as string | undefined;
    const hasCinemaEvidence = containsTargetCinema(strictEvidenceBlob, targetCinema);
    const hasDateTabEvidence = /date tab:|onclick\*='20\d{6}'|getscheduledate|cgv\d{8}/i.test(strictEvidenceBlob);
    if (!hasCinemaEvidence || !hasDateTabEvidence) {
      return {
        ok: false,
        reason: "Cinema/date selection not verified yet. Need target cinema evidence plus concrete date-tab selectors.",
      };
    }
  }

  if (isModalOrBookingSubTaskText(subTaskText) && !hasModalOpenEvidence(evidenceBlob)) {
    return {
      ok: false,
      reason:
        "Booking modal/widget not visible yet. Click the movie Buy/Book button first, then verify modal/date tabs are present.",
    };
  }

  const isShowtimeExtractionTask = /\bextract\b|\blist\b|all\s+available\s+showtimes|final\s+showtime/.test(subTaskText);
  if (isShowtimeExtractionTask) {
    const targetMovie = entities?.movies?.[0] as string | undefined;
    const targetCinema = entities?.cinemas?.[0] as string | undefined;
    const targetCity = entities?.cities?.[0] as string | undefined;

    // FIRST CHECK: Structured items from browser_extract_structured tool
    if (state.structuredItems?.showtime && state.structuredItems.showtime.length > 0) {
      let foundValidRecord = false;

      for (const record of state.structuredItems.showtime) {
        // Check if this record matches the target criteria
        const movieMatches = !targetMovie || containsTargetMovie(record.movie?.toLowerCase() || "", targetMovie);
        const cinemaMatches = !targetCinema ||
          containsTargetCinema(record.cinemaName?.toLowerCase() || "", targetCinema) ||
          (record.bookingUrl && record.bookingUrl.includes("/site/")); // CGV-specific: check URL
        const timeValid = record.time && /\b([01]?\d|2[0-3]):[0-5]\d\b/.test(record.time);

        if (movieMatches && cinemaMatches && timeValid) {
          foundValidRecord = true;
          break;
        }
      }

      if (foundValidRecord) {
        return { ok: true };
      }
    }

    // FALLBACK: Text/regex blob check (existing logic)
    // For final extraction, the movie and times must be present in the collected data
    const collectedBlob = stripDiacritics(
      `${extractFoundItems(state.collectedData).map(it => `${it.headline || ""} ${it.snippet || ""} ${it.url || ""}`).join("\n")}\n${state.collectedData.join("\n")}`.toLowerCase()
    );

    const hasMovieInCollected = containsTargetMovie(collectedBlob, targetMovie);
    let hasCinemaInCollected = containsTargetCinema(collectedBlob, targetCinema);
    if (hasCinemaInCollected && isCgvShowtimeMismatch(state, targetCinema)) {
      hasCinemaInCollected = false;
    }
    let hasDateInCollected = hasRequestedTomorrowSignal(collectedBlob, entities, state.plan?.sanitizedGoal ?? "");
    if (hasDateInCollected && isCgvShowtimeDateMismatch(state, state.plan?.sanitizedGoal ?? "")) {
      hasDateInCollected = false;
    }

    let hasTimesInCollected = false;
    if (/cgv\.vn/.test(state.currentUrl || "")) {
      const foundItems = extractFoundItems(state.collectedData);
      const showtimeUrls = foundItems
        .map((it) => it.url || "")
        .filter((url) => url.includes("booking/tickets/site/"));
      hasTimesInCollected = showtimeUrls.length > 0 || /\b([01]?\d|2[0-3]):[0-5]\d\b/.test(collectedBlob) || /\b\d{1,2}\s*(?:am|pm)\b/i.test(collectedBlob);
    } else {
      hasTimesInCollected =
        /\b([01]?\d|2[0-3]):[0-5]\d\b/.test(collectedBlob) ||
        /\b\d{1,2}\s*(?:am|pm)\b/i.test(collectedBlob);
    }

    if (!(hasMovieInCollected && hasCinemaInCollected && hasDateInCollected && hasTimesInCollected)) {
      return {
        ok: false,
        reason:
          "Final showtime extraction lacks strict evidence (movie + target cinema + requested date + concrete times).",
      };
    }
  }

  let matchCount = 0;
  for (const token of requiredTokens) {
    if (token.length >= 2 && evidenceBlob.includes(token)) {
      matchCount++;
    }
  }

  const requiresSelection = /select|filter|pick|choose/.test(subTaskText);
  const threshold = requiresSelection ? 2 : 1;

  if (matchCount < threshold && requiredTokens.size > 0) {
    const missingTokens = Array.from(requiredTokens)
      .filter((t) => !evidenceBlob.includes(t))
      .slice(0, 3)
      .join(", ");
    return {
      ok: false,
      reason: `Sub-task requires evidence for: ${missingTokens}. Use browser_interact or browser_analyze_page to verify selection.`,
    };
  }

  return { ok: true };
}
