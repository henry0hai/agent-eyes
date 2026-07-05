import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { cleanAndParseJson } from "../utils/json-parse.js";
import {
  containsTargetMovie,
  getRememberedTomorrowDateSelector,
  getShowtimeGoalStatus,
  normalizeWords,
  stripDiacritics,
} from "./agent-evidence.js";
import { callTool } from "./agent-mcp-call.js";
import { extractFoundItems } from "./chunked-answer-builder.js";
import { runDeepResearch } from "./deep-research.js";
import {
  clearStaleSelectors,
  getCollectedFoundItemCount,
  getFallbackNewsListingUrls,
  getNewsQualityStatus,
  ingestAnalyzeResult,
  ingestNavigationResult,
  type GeneralAgentState,
} from "./general-agent-state.js";
import type { OllamaClient } from "./ollama-client.js";

/**
 * SERP escape: when the LLM is stuck on a search-results page (drifting,
 * emitting empty args, or hallucinating tools), pick the next un-visited
 * result URL from the collected `Found:` items and force a navigation.
 *
 * This handles the very common gemma failure mode where the model REASONS
 * correctly about which URL to visit ("This MindStudio article looks good")
 * but then emits `browser_navigate({})` with empty args — or hallucinates
 * `click`. Re-analyzing the SERP doesn't help; the LLM has the info, it
 * just can't fill the url field. The fix is to take the action on its
 * behalf and let it continue from the article page.
 *
 * Returns `{ navigated: true, url, summary }` on a successful nav, or
 * `{ navigated: false, ... }` when we're not on a SERP or there is no
 * usable next URL.
 */
export async function tryForceNavigateFromSerp(
  client: Client,
  state: GeneralAgentState,
): Promise<{ navigated: boolean; url: string; summary: string }> {
  if (state.currentPageType !== "search-results") {
    return { navigated: false, url: "", summary: "" };
  }
  const items = extractFoundItems(state.collectedData);
  const candidate = items.find((it) => {
    if (!it.url) return false;
    if (state.analyzedUrls.has(it.url)) return false;
    // Skip the SERP's own google.com infrastructure links (privacy policy,
    // preferences, feedback, etc.) — those are not real results.
    if (/^https?:\/\/(?:www\.)?google\.[^/]+\/(?:search|preferences|policies|websearch|webhp|setprefs|advanced_search|intl)/.test(it.url)) {
      return false;
    }
    if (/^https?:\/\/(?:policies|support|accounts)\.google\.[^/]+/.test(it.url)) {
      return false;
    }
    return true;
  });
  if (!candidate) {
    return { navigated: false, url: "", summary: "No un-visited result URL available on the current SERP." };
  }
  console.warn(`🚑 SERP escape: forcing browser_navigate to first un-visited result: ${candidate.url}`);
  try {
    const navResult = await callTool(client, "browser_navigate", { url: candidate.url }, 30_000);
    if (navResult.startsWith("Error:")) {
      return { navigated: false, url: candidate.url, summary: `Navigation failed: ${navResult.slice(0, 200)}` };
    }
    try {
      ingestNavigationResult(state, cleanAndParseJson(navResult));
    } catch {
      // Even if we can't parse the JSON, the page has navigated; reflect the
      // URL change so the next loop iteration is on a content page.
      state.currentUrl = candidate.url;
      state.currentPageType = "unknown";
      state.analyzedUrls.add(candidate.url);
    }
    state.consecutiveEmptyArgFailures = 0;
    return { navigated: true, url: candidate.url, summary: `Forced navigation to ${candidate.url}` };
  } catch (err: any) {
    return { navigated: false, url: candidate.url, summary: `Navigation error: ${err.message ?? String(err)}` };
  }
}

export function pickBestSerpResultUrl(state: GeneralAgentState): string | null {
  const items = extractFoundItems(state.collectedData).filter((it) => !!it.url);
  if (items.length === 0) return null;

  const goalText = state.plan?.sanitizedGoal ?? "";
  const showtimeStatus = getShowtimeGoalStatus(state, goalText);
  const requiresScheduleStrictness = showtimeStatus.requiresStrictEvidence;
  const entities = state.plan?.entities;
  const movieTokens = normalizeWords(String(entities?.movies?.[0] ?? "")).slice(0, 3);
  const movieSlug = movieTokens.join("-");
  const cinemaTokens = normalizeWords(String(entities?.cinemas?.[0] ?? ""))
    .filter((w) => !["cgv", "mall", "aeon", "cinema", "theatre", "theater"].includes(w))
    .slice(0, 3);

  const scored = items.map((it) => {
    const u = String(it.url || "").toLowerCase();
    const text = `${it.headline || ""} ${it.snippet || ""} ${it.url || ""}`.toLowerCase();
    let score = 0;
    const isCgv = /cgv\.vn/.test(u);
    if (isCgv) score += 80;
    if (/\/supergirl|\/default\/.+supergirl|\/en\/.+supergirl/.test(u)) score += 60;
    if (/\/cinox\//.test(u)) score += 30;
    for (const t of movieTokens) if (text.includes(t)) score += 20;
    for (const t of cinemaTokens) if (text.includes(t)) score += 25;
    if (requiresScheduleStrictness && !isCgv) score -= 200;
    if (/google\./.test(u)) score -= 100;
    return { url: it.url as string, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (best && best.score >= 40) {
    return best.url;
  }

  // Schedule goals on cgv.vn are frequently blocked by noisy SERPs. If no
  // strong CGV candidate exists but we have a movie entity, try the canonical
  // direct movie-page pattern used by CGV.
  if (requiresScheduleStrictness && movieSlug) {
    return `https://www.cgv.vn/default/${movieSlug}.html`;
  }

  return null;
}

/**
 * Widget recovery for stuck SPA interactions.
 * When the LLM is stuck on a page with known interactive widgets (dateTab, cinemaTab, movieTab),
 * this helper uses skill hints to automatically click the right widget by entity name/text matching.
 *
 * Returns { clicked: boolean, widget: string, summary: string } on success,
 * or null when skill has no widgetSelectors or no entity match.
 */
export async function tryWidgetActionRecovery(
  client: Client,
  state: GeneralAgentState,
  entities: any,
  opts?: { preferModalOpen?: boolean; preferDateSelection?: boolean },
): Promise<{ clicked: boolean; widget: string; summary: string } | null> {
  if (opts?.preferDateSelection) {
    const selector = getRememberedTomorrowDateSelector(state, entities);
    if (selector) {
      console.warn(`🎯 Widget recovery: clicking remembered date-tab selector "${selector}" for tomorrow`);
      const clickResult = await callTool(
        client,
        "browser_interact",
        { action: "click", target: selector, waitAfterMs: 1500 },
        15_000,
      );
      if (!clickResult.startsWith("Error:")) {
        state.consecutiveEmptyArgFailures = 0;
        return {
          clicked: true,
          widget: "dateTab",
          summary: `Clicked tomorrow date tab using remembered selector ${selector}`,
        };
      }
    }
  }

  if (!state.skill?.patterns) return null;

  // Find the pattern entry that matches the current URL
  const currentPattern = state.skill.patterns.find((p: any) => {
    if (!p.widgetSelectors) return false;
    // Simple pattern matching: check if the pattern's urlPattern substring is in the current URL
    return state.currentUrl.includes(p.urlPattern.replace(/[*?]/g, ""));
  });

  if (!currentPattern?.widgetSelectors) return null;

  const widgets = currentPattern.widgetSelectors;
  const cinema = entities?.cinemas?.[0];
  const city = entities?.cities?.[0];
  const movie = entities?.movies?.[0];

  // Priority: for modal-opening recovery, click submit/buy first.
  // Otherwise, default to selection order.
  let targetWidget: string | null = null;
  let widgetLabel = "";
  let matchText = "";

  if (opts?.preferModalOpen && widgets.submitButton) {
    targetWidget = widgets.submitButton;
    widgetLabel = "submitButton";
  } else if (cinema && widgets.cinemaTab) {
    targetWidget = widgets.cinemaTab;
    widgetLabel = "cinemaTab";
    matchText = cinema;
  } else if (city && widgets.cityTab) {
    targetWidget = widgets.cityTab;
    widgetLabel = "cityTab";
    matchText = city;
  } else if (movie && widgets.movieTab) {
    targetWidget = widgets.movieTab;
    widgetLabel = "movieTab";
    matchText = movie;
  } else if (widgets.submitButton) {
    targetWidget = widgets.submitButton;
    widgetLabel = "submitButton";
  }

  if (!targetWidget) return null;

  // Use browser_evaluate_js to find the matching element by text
  let clickSelector = targetWidget;
  if (matchText && widgetLabel !== "submitButton") {
    const findScript = `
      const selector = "${targetWidget.replace(/"/g, '\\"')}";
      const elements = Array.from(document.querySelectorAll(selector)).filter(e => 
        e.textContent.toLowerCase().includes("${matchText.toLowerCase().replace(/"/g, '\\"')}")
      );
      if (elements.length > 0) {
        const elem = elements[0];
        return elem.id || elem.getAttribute('data-id') || selector;
      }
      return selector;
    `;
    try {
      const jsResult = await callTool(client, "browser_evaluate_js", { script: findScript }, 10_000);
      if (!jsResult.startsWith("Error:")) {
        const parsed = cleanAndParseJson(jsResult);
        if (typeof parsed === "string" && parsed.length > 0 && parsed !== targetWidget) {
          clickSelector = parsed;
        }
      }
    } catch {
      // Fallback to the original selector
    }
  }

  // Perform the click
  console.warn(`🎯 Widget recovery: clicking ${widgetLabel} with selector "${clickSelector}"`);
  try {
    const clickResult = await callTool(
      client,
      "browser_interact",
      { action: "click", target: clickSelector, waitAfterMs: 1500 },
      15_000,
    );
    if (clickResult.includes("success")) {
      state.consecutiveEmptyArgFailures = 0;
      return {
        clicked: true,
        widget: widgetLabel,
        summary: `Clicked ${widgetLabel} (${matchText}) — page should now show updated content`,
      };
    }
  } catch {
    // Click failed, return null so the caller can try other recovery paths
  }

  return null;
}

export async function tryClickByCinemaTextRecovery(
  client: Client,
  state: GeneralAgentState,
  entities: any,
): Promise<{ clicked: boolean; summary: string } | null> {
  const targetCinema = entities?.cinemas?.[0] as string | undefined;
  if (!targetCinema) return null;

  const tokens = normalizeWords(targetCinema)
    .filter((w) => !["cgv", "mall", "aeon", "cinema", "theatre", "theater"].includes(w))
    .slice(0, 3);
  if (tokens.length === 0) return null;

  const tokenArrayJs = JSON.stringify(tokens);
  const script = `
    const tokens = ${tokenArrayJs};
    function stripDiacritics(s) {
      return (s || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/gi, 'd');
    }
    const nodes = Array.from(document.querySelectorAll('a,button,li,div,span,[onclick]'));
    const scored = [];
    for (const el of nodes) {
      const raw = (el.textContent || '').trim();
      if (!raw || raw.length > 200) continue;
      const norm = stripDiacritics(raw.toLowerCase());
      let matched = 0;
      for (const t of tokens) {
        if (norm.includes(t)) matched += 1;
      }
      if (matched === 0) continue;
      scored.push({ el, raw, matched });
    }
    scored.sort((a, b) => b.matched - a.matched);
    const best = scored[0];
    if (!best) return { clicked: false, reason: 'no-text-match' };
    try { best.el.click(); } catch (err) { return { clicked: false, reason: String(err) }; }
    return {
      clicked: true,
      matched: best.matched,
      text: best.raw.slice(0, 120),
      tag: best.el.tagName,
      id: best.el.id || null,
      cls: best.el.className || null,
    };
  `;

  const res = await callTool(client, "browser_evaluate_js", { script }, 15_000);
  if (res.startsWith("Error:")) return null;
  try {
    const parsed = cleanAndParseJson(res) as any;
    const clickInfo = parsed?.result ?? parsed;
    if (clickInfo?.clicked) {
      state.consecutiveClickFailures = 0;
      const evidenceFact = `Cinema match clicked: "${clickInfo.text || targetCinema}" (tag=${clickInfo.tag}, id=${clickInfo.id ?? ""})`;
      if (!state.collectedData.includes(evidenceFact)) {
        state.collectedData.push(evidenceFact);
      }
      return {
        clicked: true,
        summary: `Clicked cinema by text match (${targetCinema}) → "${(clickInfo.text || '').slice(0, 60)}"`,
      };
    }
  } catch {
    // Ignore parse failures and let caller continue normal flow.
  }
  return null;
}

/**
 * Last-resort recovery when the LLM is clearly stuck (emitting hallucinated
 * tools, empty args, or otherwise drifting). Instead of re-analyzing the
 * page (which costs 60+s of LLM work and doesn't fix LLM drift — only fixes
 * missing-interactives), we synthesize a final answer from whatever state
 * was already collected and short-circuit the executor loop.
 *
 * Returns the synthesized answer string, or null when the state has no
 * useful evidence to synthesize from (in which case the caller should fall
 * back to its existing re-analyze recovery).
 */
export async function tryStuckLLMRecovery(
  client: Client,
  state: GeneralAgentState,
  goal: string,
  model: string,
  ollama: OllamaClient,
): Promise<string | null> {
  const showtimeStatus = getShowtimeGoalStatus(state, state.plan?.sanitizedGoal ?? goal);
  if (showtimeStatus.requiresStrictEvidence && !showtimeStatus.satisfied) {
    console.warn(
      `⚠️ Emergency synth skipped: goal still lacks required showtime evidence (${showtimeStatus.missing.join(", ")}).`,
    );
    return null;
  }

  const hasSummary = !!(state.overallSummary && state.overallSummary.trim());
  const hasFocused = !!(state.focusedContent && state.focusedContent.trim());
  const foundItems = extractFoundItems(state.collectedData);
  if (!hasSummary && !hasFocused && foundItems.length === 0) {
    return null;
  }
  // SERP guard: if the only page we've analyzed is a search-results page,
  // synth from it is meaningless — the SERP is a list of LINKS, not the
  // actual evidence. Synthesizing produces "no specific facts present" /
  // "see these links" responses that don't answer the user's question.
  // Bail and let the executor fall through to the LLM-guidance path so the
  // next turn can pick browser_navigate on one of the result URLs.
  const onlyAnalyzedSerp =
    state.currentPageType === "search-results" &&
    state.analyzedUrls.size <= 1;
  if (onlyAnalyzedSerp) {
    console.warn(
      `⚠️ Emergency synth skipped: current page is a SERP and no article ` +
      `pages have been analyzed yet. Falling back to LLM guidance so the ` +
      `next turn can browser_navigate to a result URL.`,
    );
    return null;
  }
  console.warn(
    `⚠️ LLM appears stuck. Attempting emergency synthesis from current state ` +
    `(summary=${hasSummary}, focusedChars=${state.focusedContent.length}, foundItems=${foundItems.length}).`,
  );
  try {
    const built = await runDeepResearch({
      goal: state.plan?.sanitizedGoal ?? goal,
      collectedData: state.collectedData,
      currentUrl: state.currentUrl,
      model,
      ollama,
      callTool: (name, args, timeoutMs) => callTool(client, name, args, timeoutMs),
      // Skip fan-out entirely — we want a FAST recovery, not another 4-page
      // tour. The current page is the anchor and the only evidence we use.
      maxPages: 0,
      skipUrls: state.analyzedUrls,
      goalKeywords: state.plan?.entities
        ? [
          ...state.plan.entities.movies,
          ...state.plan.entities.cinemas,
          ...state.plan.entities.cities,
          ...state.plan.entities.otherTargets,
        ]
        : [],
      currentPagePayload: {
        pageType: state.currentPageType || undefined,
        overallSummary: state.overallSummary || undefined,
        focusedContent: state.focusedContent || undefined,
        items: foundItems.slice(0, 8).map((it) => ({
          headline: it.headline,
          text: it.snippet,
          url: it.url,
        })),
      },
      onProgress: (msg) => console.log(msg),
    });
    if (built && built.answer.trim().length > 0) {
      console.log(`✅ Emergency synth succeeded via ${built.llmCallCount} LLM call(s).`);
      return built.answer;
    }
  } catch (err: any) {
    console.warn(`⚠️ Emergency synth failed: ${err.message ?? String(err)}`);
  }
  return null;
}

export async function attemptNewsListingRecovery(
  client: Client,
  state: GeneralAgentState,
  goalText: string,
): Promise<{ attempted: boolean; recovered: boolean; summary: string }> {
  const quality = getNewsQualityStatus(state, goalText);
  if (!quality.shortfall || !quality.requestedItemCount) {
    return { attempted: false, recovered: false, summary: "No news shortfall detected." };
  }
  if (state.newsListingRecoveryCount >= 4) {
    return {
      attempted: false,
      recovered: false,
      summary: `Recovery budget exhausted (${quality.foundItemCount}/${quality.requestedItemCount} items).`,
    };
  }

  state.newsListingRecoveryCount++;
  const beforeCount = quality.foundItemCount;

  for (let attempt = 0; attempt < 3; attempt++) {
    await callTool(
      client,
      "browser_evaluate_js",
      {
        script: "const before = Math.max(document.body?.scrollHeight || 0, document.documentElement?.scrollHeight || 0); window.scrollTo(0, before); await new Promise(r => setTimeout(r, 1500)); const after = Math.max(document.body?.scrollHeight || 0, document.documentElement?.scrollHeight || 0); return { before, after, grew: after > before + 50, scrollY: window.scrollY };",
      },
      10000,
    );

    const analyzeResult = await callTool(client, "browser_analyze_page", { maxChunks: 8, forceReanalyze: true }, 30000);
    if (analyzeResult.startsWith("Error:")) {
      break;
    }

    try {
      clearStaleSelectors(state);
      const parsed = cleanAndParseJson(analyzeResult);
      const stats = ingestAnalyzeResult(state, parsed, goalText);
      const afterCount = getCollectedFoundItemCount(state);
      if (stats.storedCount > 0 && quality.requiredThreshold && afterCount >= quality.requiredThreshold) {
        return {
          attempted: true,
          recovered: true,
          summary: `Recovered via infinite scroll (${beforeCount} → ${afterCount} items).`,
        };
      }
    } catch {
      break;
    }
  }

  for (const url of getFallbackNewsListingUrls(state).slice(0, 2)) {
    const navResult = await callTool(client, "browser_navigate", { url }, 20000);
    if (navResult.startsWith("Error:")) continue;
    try {
      ingestNavigationResult(state, cleanAndParseJson(navResult));
    } catch {
      continue;
    }

    const analyzeResult = await callTool(client, "browser_analyze_page", { maxChunks: 8 }, 30000);
    if (analyzeResult.startsWith("Error:")) continue;
    try {
      clearStaleSelectors(state);
      const parsed = cleanAndParseJson(analyzeResult);
      ingestAnalyzeResult(state, parsed, goalText);
      const afterCount = getCollectedFoundItemCount(state);
      if (quality.requiredThreshold && afterCount >= quality.requiredThreshold) {
        return {
          attempted: true,
          recovered: true,
          summary: `Recovered via fallback listing page ${url} (${beforeCount} → ${afterCount} items).`,
        };
      }
    } catch {
      // Ignore and continue to the next candidate.
    }
  }

  const afterCount = getCollectedFoundItemCount(state);
  return {
    attempted: true,
    recovered: afterCount > beforeCount,
    summary: `Recovery attempted but still below threshold (${afterCount}/${quality.requestedItemCount} items).`,
  };
}

/**
 * Resolves a missing/translated movie title. Scrapes visible titles on the page,
 * applies fuzzy matching locally, and falls back to LLM semantic matching.
 */
export async function tryResolveMovieTitleMatch(
  client: Client,
  state: GeneralAgentState,
  targetMovie: string,
  model: string,
  ollama: OllamaClient,
): Promise<string | null> {
  console.log(`🔍 Attempting fuzzy/semantic match for movie: "${targetMovie}"`);
  
  // 1. Scrape all titles visible in the DOM
  const script = `
    return (() => {
      const selectors = [
        '.movie-title', '.movie-name', '.product-title', '.film-title', '.film-label h3 a',
        'h1', 'h2', 'h3', 'h4', '.product-name', '.movie-item h3', '.movie-item a', '.film-name'
      ];
      const found = [];
      for (const sel of selectors) {
        document.querySelectorAll(sel).forEach(el => {
          const txt = el.textContent.trim();
          if (txt.length > 2 && txt.length < 150 && !found.includes(txt)) {
            found.push(txt);
          }
        });
      }
      return found.slice(0, 50);
    })()
  `;

  let visibleTitles: string[] = [];
  try {
    const res = await callTool(client, "browser_evaluate_js", { script }, 15_000);
    if (!res.startsWith("Error:")) {
      const parsed = cleanAndParseJson(res) as any;
      visibleTitles = parsed?.result ?? parsed ?? [];
      if (!Array.isArray(visibleTitles)) visibleTitles = [];
    }
  } catch (err: any) {
    console.warn(`⚠️ Failed to scrape visible titles: ${err.message}`);
  }

  if (visibleTitles.length === 0) {
    console.log("⚠️ No movie titles found on the current page DOM.");
    return null;
  }

  console.log(`📄 Visible titles on page: ${JSON.stringify(visibleTitles)}`);

  // 2. Try local fuzzy matching
  for (const title of visibleTitles) {
    if (containsTargetMovie(title, targetMovie)) {
      console.log(`✨ Local fuzzy match succeeded: "${targetMovie}" mapped to "${title}"`);
      return title;
    }
  }

  // 3. Fallback: LLM semantic translation matching
  try {
    console.log(`🤔 Asking LLM to match/translate "${targetMovie}" against visible titles...`);
    const systemPrompt = `You are an assistant that resolves movie name translations, subtitles, or variations. Return JSON only.`;
    const prompt = `The user is looking for the movie: "${targetMovie}".
The webpage shows these titles:
${visibleTitles.map((t, i) => `- ${t}`).join("\n")}

If one of the titles on the page refers to the movie "${targetMovie}" (e.g. translated to Vietnamese, has a subtitle, or is slightly different), identify it.
Return a JSON object with this shape:
{
  "matchedTitle": "exact title from the list, or null if none match"
}`;

    const response = await ollama.generate({
      model,
      system: systemPrompt,
      prompt,
      temperature: 0.1,
      format: "json",
    });

    const parsed = cleanAndParseJson(response) as any;
    const match = parsed?.matchedTitle;
    if (match && visibleTitles.includes(match)) {
      console.log(`✨ LLM semantic match succeeded: "${targetMovie}" mapped to "${match}"`);
      return match;
    }
  } catch (err: any) {
    console.warn(`⚠️ LLM title matching failed: ${err.message}`);
  }

  return null;
}

/**
 * Fallback Google search to find the correct local title or CGV cinema details.
 */
export async function tryGoogleSearchDisambiguation(
  client: Client,
  state: GeneralAgentState,
  targetMovie: string,
  targetCinema: string,
): Promise<{ resolvedTitle: string | null; redirectedUrl: string | null }> {
  // If we are already on the target cinema's page, do not navigate away via Google Search fallback
  const targetCinemaLower = targetCinema.toLowerCase();
  const urlLower = state.currentUrl?.toLowerCase() || "";
  const genericTokens = ["cgv", "mall", "aeon", "cinema", "theatre", "theater"];
  const tokens = targetCinemaLower.split(/[\s-]+/).filter(t => t.length >= 2 && !genericTokens.includes(t));
  const onTargetCinemaPage = tokens.length > 0 && tokens.every(tok => urlLower.includes(tok));

  if (onTargetCinemaPage) {
    console.log(`ℹ️ Already on target cinema page: ${state.currentUrl}. Skipping Google search fallback.`);
    return { resolvedTitle: null, redirectedUrl: null };
  }

  console.log(`🔍 Falling back to Google search to disambiguate "${targetMovie}" and "${targetCinema}"`);
  
  const query = `${targetMovie} ${targetCinema} CGV Vietnam`;
  try {
    const searchResult = await callTool(client, "browser_search", { query }, 20_000);
    if (searchResult.startsWith("Error:")) {
      return { resolvedTitle: null, redirectedUrl: null };
    }

    // Capture standard SERP results into state memory
    const items = extractFoundItems(state.collectedData);
    
    // Look for direct CGV site URLs in the search results
    const cgvUrls = items
      .map((it) => it.url || "")
      .filter((u) => u.includes("cgv.vn") && !u.includes("google.com"));
    
    let targetUrl: string | null = null;
    for (const url of cgvUrls) {
      // Exclude direct ticket checkout/booking urls to prevent login redirects
      if (url.includes("/booking/") || url.includes("/tickets/")) {
        continue;
      }
      if (url.includes("/site/") || url.includes("/detail/")) {
        targetUrl = url;
        break;
      }
    }

    if (targetUrl) {
      console.log(`🚀 Found relevant CGV URL from search results: ${targetUrl}`);
      // Navigate to the found URL
      const navResult = await callTool(client, "browser_navigate", { url: targetUrl }, 30_000);
      if (!navResult.startsWith("Error:")) {
        try {
          ingestNavigationResult(state, cleanAndParseJson(navResult));
        } catch {
          state.currentUrl = targetUrl;
          state.currentPageType = "unknown";
          state.analyzedUrls.add(targetUrl);
        }
        return { resolvedTitle: null, redirectedUrl: targetUrl };
      }
    }
  } catch (err: any) {
    console.warn(`⚠️ Google search disambiguation failed: ${err.message}`);
  }

  return { resolvedTitle: null, redirectedUrl: null };
}

/**
 * Generic DOM schedule extractor that extracts a token-efficient text
 * representation of all showtime-relevant nodes on the page (including texts and links)
 * and asks the local LLM to extract format-grouped showtimes and booking URLs.
 */
export async function tryExtractShowtimesWithLLM(
  client: Client,
  targetMovie: string,
  model: string,
  ollama: OllamaClient
): Promise<string | null> {
  console.log(`🔍 Running generic LLM-based DOM schedule extraction for: "${targetMovie}"`);

  try {
    const debugTextLen = await callTool(client, "browser_evaluate_js", { script: "return document.body.innerText.length" }, 10_000);
    const debugTimeCount = await callTool(client, "browser_evaluate_js", { script: "return Array.from(document.querySelectorAll('a, span, button, td, div')).filter(el => /^[0-9]{1,2}:[0-9]{2}$/.test(el.textContent.trim())).length" }, 10_000);
    console.log(`ℹ️ Debug: DOM innerText length is ${debugTextLen}, time elements count is ${debugTimeCount}`);
  } catch (e: any) {
    console.warn(`⚠️ Debug check failed: ${e.message}`);
  }

  // First, run JS in browser to serialize all schedule-relevant nodes (text + links)
  const script = `
    return (() => {
      // Find all elements containing times (e.g. "16:30" or "12:15 pm")
      const timeElements = Array.from(document.querySelectorAll('a, span, button, td, div')).filter(el => {
        const txt = el.textContent.trim();
        return /^[0-9]{1,2}:[0-9]{2}$/.test(txt);
      });

      if (timeElements.length === 0) {
        return null;
      }

      // Track containing parent elements to serialize
      const containers = [];
      for (const el of timeElements) {
        let p = el.parentElement;
        let depth = 0;
        let bestContainer = el;
        // Climb up to 7 levels to find the highest ancestor under 2500 characters
        while (p && p.tagName !== 'BODY' && depth < 7) {
          const txt = p.textContent.trim();
          if (txt.length < 2500) {
            bestContainer = p;
          } else {
            break;
          }
          p = p.parentElement;
          depth++;
        }
        if (containers.indexOf(bestContainer) === -1) {
          containers.push(bestContainer);
        }
      }

      return containers.map(c => {
        // Find all links that look like bookings/tickets/sites or are the time elements themselves
        const links = Array.from(c.querySelectorAll('a'))
          .map(a => ({
            text: a.textContent.trim(),
            href: a.href
          }))
          .filter(l => l.href && (l.href.includes('booking') || l.href.includes('tickets') || l.href.includes('site') || /[0-9]{1,2}:[0-9]{2}/.test(l.text)));

        return {
          text: c.textContent.replace(/\\s+/g, ' ').trim().slice(0, 3000),
          links: links.slice(0, 30)
        };
      });
    })()
  `;

  try {
    let rawResult = await callTool(client, "browser_evaluate_js", { script }, 20_000);
    if (rawResult.startsWith("Error:")) {
      console.warn(`⚠️ Evaluate DOM serialization script failed: ${rawResult}`);
      return null;
    }

    let parsedResult = cleanAndParseJson(rawResult) as any;
    let serializedData = parsedResult?.result ?? parsedResult;
    if (!serializedData || (Array.isArray(serializedData) && serializedData.length === 0)) {
      console.log(`⚠️ No schedule-like containers found in the active DOM. Waiting 2.5s for AJAX content...`);
      await new Promise((resolve) => setTimeout(resolve, 2500));
      rawResult = await callTool(client, "browser_evaluate_js", { script }, 20_000);
      if (rawResult.startsWith("Error:")) {
        console.warn(`⚠️ Evaluate DOM serialization script retry failed: ${rawResult}`);
        return null;
      }
      parsedResult = cleanAndParseJson(rawResult) as any;
      serializedData = parsedResult?.result ?? parsedResult;
    }

    if (!serializedData || (Array.isArray(serializedData) && serializedData.length === 0)) {
      console.log(`⚠️ No schedule-like containers found in the active DOM after retry.`);
      return null;
    }

    // Now call local LLM (Ollama) to parse the serialized schedule
    const prompt = `You are a precise data extractor. Your task is to extract showtimes for the movie "${targetMovie}" from the serialized cinema schedule data below.

The target movie name is "${targetMovie}". Be aware that on the page, the title might be slightly different or translated (for example, "Minion & Monster" could be written in English as "MINIONS & MONSTERS" or translated to Vietnamese as "MINIONS & QUÁI VẬT"). You should resolve the closest match.

Extract:
1. The matched movie title as it appears on the page.
2. The showtimes, grouped clearly by their formats/languages if different sections exist (e.g. "2D Vietnam Sub: 16:30, 21:30 | 2D Vietnam Dub: 15:50, 16:10", etc.).
3. The booking URLs associated with the showtime slots.

Output ONLY a JSON object of this structure, with no formatting or other markdown wrapping:
{
  "title": "Exact Title on Page",
  "showtimes": "Format 1: Time 1, Time 2 | Format 2: Time 3...",
  "bookingUrls": ["url1", "url2"]
}

Serialized Cinema Data:
${JSON.stringify(serializedData, null, 2)}`;

    console.log(`🤔 Asking LLM to extract showtimes for target movie: "${targetMovie}"`);
    const llmResult = await ollama.generate({ model, prompt, format: "json" });
    const parsedLlm = cleanAndParseJson(llmResult) as any;
    if (parsedLlm && parsedLlm.title && parsedLlm.showtimes) {
      console.log(`✨ LLM DOM showtime extraction succeeded: matched "${parsedLlm.title}" with showtimes: "${parsedLlm.showtimes}"`);
      return JSON.stringify({
        result: [{
          title: parsedLlm.title,
          showtimes: parsedLlm.showtimes,
          bookingUrls: parsedLlm.bookingUrls || []
        }]
      });
    }
  } catch (err: any) {
    console.warn(`⚠️ tryExtractShowtimesWithLLM failed: ${err.message}`);
  }
  return null;
}
