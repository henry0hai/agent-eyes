/**
 * GoalPlanner — pre-flight planning before the browser step-loop.
 *
 * Reduces per-step LLM pressure on weak local models (9B Q4 class) by doing
 * three cheap focused calls upfront:
 *   1. sanitize — correct spelling/grammar, extract entities
 *   2. selectStrategy — pick one deterministic browsing strategy
 *   3. decompose — emit an ordered list of atomic sub-tasks
 *
 * Optionally resolves ambiguous entities via a pre-flight browser_search
 * (if the caller provides an MCP client and the domain is not already cached
 * in the skill store).
 */

import type { OllamaClient } from "./ollama-client.js";
import { SkillManager } from "./skill-manager.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface GoalEntities {
  movies: string[];
  cinemas: string[];
  cities: string[];
  /** e.g. "next week", "July 4-10 2026", "today" */
  dateRange: string;
  /** Anything else relevant: services, products, topics */
  otherTargets: string[];
}

/**
 * What the user wants the *answer shape* to look like.
 *
 * Detecting this up front lets the executor:
 *   - cap collected items to the requested count (avoid extra work / over-listing)
 *   - pick the right answer renderer (list vs markdown table vs comparison)
 *   - drive per-page deep extraction when a real comparison table is requested
 */
export interface OutputSpec {
  /** Number of items the user explicitly asked for. null = unspecified. */
  itemCount: number | null;
  /** "list" = numbered list; "table" = markdown table; "summary" = prose; "auto" = no signal */
  format: "list" | "table" | "summary" | "auto";
  /** When format=table, the entities being compared (e.g. ["OpenAI", "Claude"]). */
  comparisonAxes: string[];
  /** True if the table/list requires per-page feature extraction (e.g. "compare features"). */
  needsDeepDive: boolean;
  /** True if the goal requires interactive SPA elements (select, filter, book, schedule). */
  requiresInteraction: boolean;
  /** Optional structured extraction spec for complex data (showtime, news_article, product, etc.) */
  extractionSpec?: {
    template: "showtime" | "news_article" | "product" | "search_result" | "generic";
    scopeHint?: string; // Optional CSS selector hint for scoping
  };
}

export type Strategy =
  | "movie-first"       // Navigate to the movie page → booking modal → pick cinema + date
  | "location-first"    // Navigate to the cinema page → pick movie → pick date
  | "search-first"      // Start with browser_search to discover the correct URL
  | "direct-navigate";  // Navigate directly (simple goals like "go to vnexpress.net")

export interface SubTask {
  id: string;
  title: string;
  /** Human-readable description of what the executor should do */
  intent: string;
  /** One-sentence check: when is this sub-task done? */
  successCriteria: string;
  /** Tool names the executor should prefer for this step */
  suggestedTools: string[];
  /** Max browser steps allowed for this sub-task (1-8) */
  stepBudget: number;
  /** ids of sub-tasks that must complete before this one */
  depends_on: string[];
}

export interface GoalPlan {
  originalGoal: string;
  sanitizedGoal: string;
  entities: GoalEntities;
  outputSpec: OutputSpec;
  strategy: Strategy;
  strategyRationale: string;
  subTasks: SubTask[];
  /** Number of times the planner has been called for this agent run */
  replanCount: number;
  /** Whether a pre-flight search was performed */
  preflightPerformed: boolean;
}

// ---------------------------------------------------------------------------
// Planning prompt fragments
// ---------------------------------------------------------------------------

const SANITIZE_SYSTEM = `You are a language correction assistant. Fix spelling and grammar in the user's browsing goal, then extract key entities. Return ONLY valid JSON with no markdown fences.`;

const STRATEGY_SYSTEM = `You are a web browsing strategist. Given a goal and its entities, choose the best browsing strategy. Return ONLY valid JSON with no markdown fences.`;

const DECOMPOSE_SYSTEM = `You are a task decomposition assistant for a browser automation agent. Break a goal into ordered atomic sub-tasks. Return ONLY valid JSON with no markdown fences.`;

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function cleanJson(raw: string): unknown {
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:json)?\s*/im, "")
    .replace(/\s*```\s*$/, "")
    .trim();

  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace <= firstBrace) {
    throw new Error("No JSON object found");
  }

  const substr = cleaned.slice(firstBrace, lastBrace + 1);
  return JSON.parse(substr);
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(Math.max(n, min), max);
}

// ---------------------------------------------------------------------------
// OutputSpec heuristics — used as fallback / safety net so we always have a
// sensible spec even when the LLM omits or mangles the JSON field.
// ---------------------------------------------------------------------------

/** Extract a requested item count from natural language ("list 5 news", "top 10", "5 of news"). */
export function detectItemCount(goal: string): number | null {
  const m = goal.match(
    /\b(?:list|top|give\s+me|show\s+me|summary\s+(?:for\s+me\s+)?(?:list\s+)?|summarize|need|find|get)\s*(\d{1,3})\b/i,
  );
  if (m) return Number(m[1]);
  // Pattern like "5 news", "10 articles", "5 items"
  const m2 = goal.match(/\b(\d{1,3})\s+(?:news|articles?|items?|results?|stories|videos?|posts?|products?|companies?)\b/i);
  if (m2) return Number(m2[1]);
  return null;
}

/** Detect the requested output format from natural language signals. */
export function detectFormat(goal: string): OutputSpec["format"] {
  const g = goal.toLowerCase();
  if (/\btable\b|tabular|comparison\s+table|compare\s+features?/.test(g)) return "table";
  if (/\blist\b|top\s+\d|news|articles?|videos?|items?|results?|stories/.test(g)) return "list";
  if (/\bsummar(?:y|ize|ise)\b|\bbrief\b|\boverview\b/.test(g)) return "summary";
  return "auto";
}

/** Extract entities being compared, e.g. "OpenAI vs Claude" or "X and Y comparison". */
export function detectComparisonAxes(goal: string): string[] {
  const axes = new Set<string>();
  const vsMatches = goal.matchAll(
    /\b([A-Z][\w.&-]{1,20}(?:\s+[A-Z][\w.&-]{1,20})?)\s+(?:vs\.?|versus)\s+([A-Z][\w.&-]{1,20}(?:\s+[A-Z][\w.&-]{1,20})?)\b/g,
  );
  for (const m of vsMatches) {
    axes.add(m[1].trim());
    axes.add(m[2].trim());
  }
  const cmp = goal.match(
    /(?:compar(?:e|ing|ison)|between|from)\s+([A-Z][\w.&-]{1,30}(?:\s+[A-Z][\w.&-]{1,30})?)\s+(?:and|&|to|with)\s+([A-Z][\w.&-]{1,30}(?:\s+[A-Z][\w.&-]{1,30})?)/i,
  );
  if (cmp) {
    axes.add(cmp[1].trim());
    axes.add(cmp[2].trim());
  }
  return Array.from(axes);
}

/** Build an OutputSpec entirely from heuristics. Used when the LLM call fails or returns partial data. */
export function heuristicOutputSpec(goal: string): OutputSpec {
  const format = detectFormat(goal);
  const axes = detectComparisonAxes(goal);
  const requiresInteraction = detectRequiresInteraction(goal);
  const extractionTemplate = detectExtractionTemplate(goal);

  return {
    itemCount: detectItemCount(goal),
    format,
    comparisonAxes: axes,
    needsDeepDive:
      format === "table" &&
      axes.length >= 2 &&
      /features?|benchmarks?|specs?|pricing|performance/i.test(goal),
    requiresInteraction,
    extractionSpec: extractionTemplate
      ? { template: extractionTemplate }
      : undefined,
  };
}

/** Detect the appropriate extraction template based on goal text. */
export function detectExtractionTemplate(
  goal: string,
): "showtime" | "news_article" | "product" | "search_result" | "generic" | null {
  const g = goal.toLowerCase();

  // Showtime patterns
  if (/showtime|schedule|booking?|mua\s*v[eê]|suất\s*chiếu|lịch|cinema|theatre|theater|showtimes/.test(g)) {
    return "showtime";
  }

  // News patterns
  if (/news|article|headline|story|journalist|publication|report|scoop/.test(g)) {
    return "news_article";
  }

  // Product patterns
  if (/product|price|buy|shop|store|review|specs?|features?|rating/.test(g)) {
    return "product";
  }

  // Search result patterns
  if (/search\s+results?|find\s+.*\s+results?|search\s+for|look\s+for/.test(g)) {
    return "search_result";
  }

  return null;
}

/** Detect if the goal requires interactive SPA elements (scheduling, filtering, booking). */
export function detectRequiresInteraction(goal: string): boolean {
  const g = goal.toLowerCase();
  // Keywords that indicate SPA interactions: showtime/schedule/book/filter/select/pick/choose
  return /showtime|schedule|booking?|mua\s*v[eê]|book|filter|select|pick|choose|reserve|buys?|session|cinema|theatre|theater/.test(
    g,
  );
}

/** Merge LLM-derived spec with heuristic spec — heuristic wins when LLM omits a field. */
function mergeOutputSpec(
  fromLlm: Partial<OutputSpec> | undefined,
  fromHeuristic: OutputSpec,
): OutputSpec {
  const validFormats: OutputSpec["format"][] = ["list", "table", "summary", "auto"];
  const llmFormat = fromLlm?.format && validFormats.includes(fromLlm.format) ? fromLlm.format : null;

  const validTemplates: Array<"showtime" | "news_article" | "product" | "search_result" | "generic"> = [
    "showtime",
    "news_article",
    "product",
    "search_result",
    "generic",
  ];
  const llmTemplate =
    fromLlm?.extractionSpec?.template && validTemplates.includes(fromLlm.extractionSpec.template)
      ? fromLlm.extractionSpec.template
      : fromHeuristic.extractionSpec?.template || null;

  return {
    itemCount:
      typeof fromLlm?.itemCount === "number" && fromLlm.itemCount > 0
        ? Math.min(fromLlm.itemCount, 50)
        : fromHeuristic.itemCount,
    format: llmFormat ?? fromHeuristic.format,
    comparisonAxes:
      Array.isArray(fromLlm?.comparisonAxes) && fromLlm!.comparisonAxes.length > 0
        ? (fromLlm!.comparisonAxes as string[]).map(String)
        : fromHeuristic.comparisonAxes,
    needsDeepDive:
      typeof fromLlm?.needsDeepDive === "boolean" ? fromLlm.needsDeepDive : fromHeuristic.needsDeepDive,
    requiresInteraction:
      typeof fromLlm?.requiresInteraction === "boolean"
        ? fromLlm.requiresInteraction
        : fromHeuristic.requiresInteraction,
    extractionSpec: llmTemplate
      ? { template: llmTemplate, scopeHint: fromLlm?.extractionSpec?.scopeHint }
      : fromHeuristic.extractionSpec,
  };
}

// ---------------------------------------------------------------------------
// Phase 1: sanitize + entity extraction
// ---------------------------------------------------------------------------

async function sanitizeGoal(
  rawGoal: string,
  model: string,
  ollama: OllamaClient,
): Promise<{ corrected: string; entities: GoalEntities; outputSpec: OutputSpec }> {
  const heuristic = heuristicOutputSpec(rawGoal);
  const prompt = `Fix any spelling/grammar errors in this browsing goal, extract key entities, AND detect what shape the final answer should take.

Goal: "${rawGoal}"

Detect the answer shape from the goal:
  - itemCount: integer if the user named a count ("list 5", "top 10", "5 news"); otherwise null.
  - format: "list" (numbered list) | "table" (markdown comparison table) | "summary" (prose) | "auto" (no signal).
    Pick "table" ONLY when the goal explicitly says table / compare features / tabular.
  - comparisonAxes: array of entities being compared, e.g. ["OpenAI", "Claude"]. Empty if not a comparison.
  - needsDeepDive: true when a real comparison table needs per-page feature extraction (e.g. "compare features", "benchmarks").

Return JSON:
{
  "corrected": "...",
  "entities": {
    "movies": [],
    "cinemas": [],
    "cities": [],
    "dateRange": "...",
    "otherTargets": []
  },
  "outputSpec": {
    "itemCount": null,
    "format": "auto",
    "comparisonAxes": [],
    "needsDeepDive": false
  }
}`;

  try {
    const raw = await ollama.generate({
      model,
      system: SANITIZE_SYSTEM,
      prompt,
      temperature: 0.0,
      format: "json",
      options: { num_predict: 512 },
    });
    const parsed = cleanJson(raw) as {
      corrected?: string;
      entities?: Partial<GoalEntities>;
      outputSpec?: Partial<OutputSpec>;
    };
    return {
      corrected: (parsed.corrected ?? rawGoal).trim() || rawGoal,
      entities: {
        movies: parsed.entities?.movies ?? [],
        cinemas: parsed.entities?.cinemas ?? [],
        cities: parsed.entities?.cities ?? [],
        dateRange: parsed.entities?.dateRange ?? "",
        otherTargets: parsed.entities?.otherTargets ?? [],
      },
      outputSpec: mergeOutputSpec(parsed.outputSpec, heuristic),
    };
  } catch {
    // Graceful fallback: return original goal + empty entities + heuristic spec
    return {
      corrected: rawGoal,
      entities: { movies: [], cinemas: [], cities: [], dateRange: "", otherTargets: [] },
      outputSpec: heuristic,
    };
  }
}

// ---------------------------------------------------------------------------
// Phase 2: strategy selection
// ---------------------------------------------------------------------------

async function selectStrategy(
  sanitizedGoal: string,
  entities: GoalEntities,
  model: string,
  ollama: OllamaClient,
  domainCached: boolean,
): Promise<{ strategy: Strategy; rationale: string }> {
  const entitySummary = JSON.stringify(entities, null, 2);

  const prompt = `Choose the best browsing strategy for this goal.

Sanitized goal: "${sanitizedGoal}"
Extracted entities: ${entitySummary}
Domain already cached in skill store: ${domainCached}

Available strategies:
- "movie-first": when a specific movie title is mentioned → go to movie page, click buy-ticket, choose cinema + date
- "location-first": when a specific cinema/venue is the primary target → go to cinema page, choose movie + date  
- "search-first": when the URL/domain is unknown → start with a search engine query
- "direct-navigate": for simple goals with a clear URL (news sites, simple lookups)

Rules:
- If entities.cinemas has a specific cinema → prefer "location-first" (even if a film title is also mentioned, because cinema location pages are much cleaner and more reliable to navigate than movie-specific booking flow modals)
- If entities.movies has a specific film title but no cinema is specified → prefer "movie-first"
- If no clear domain/URL in the goal → use "search-first"
- Otherwise → "direct-navigate"

Return JSON:
{
  "strategy": "<one of the four strategy names>",
  "rationale": "one sentence explaining why"
}`;

  try {
    const raw = await ollama.generate({
      model,
      system: STRATEGY_SYSTEM,
      prompt,
      temperature: 0.0,
      format: "json",
      options: { num_predict: 256 },
    });
    const parsed = cleanJson(raw) as { strategy?: string; rationale?: string };
    const validStrategies: Strategy[] = ["movie-first", "location-first", "search-first", "direct-navigate"];
    const strategy = validStrategies.includes(parsed.strategy as Strategy)
      ? (parsed.strategy as Strategy)
      : heuristicStrategy(entities);
    return { strategy, rationale: parsed.rationale ?? "" };
  } catch {
    return { strategy: heuristicStrategy(entities), rationale: "Heuristic fallback (LLM failed)" };
  }
}

/** Pure-heuristic strategy selection (no LLM needed). */
export function heuristicStrategy(entities: GoalEntities): Strategy {
  if (entities.cinemas.length > 0) return "location-first";
  if (entities.movies.length > 0) return "search-first";
  return "direct-navigate";
}

// ---------------------------------------------------------------------------
// Phase 3: task decomposition
// ---------------------------------------------------------------------------

const VALID_TOOLS = [
  "browser_navigate",
  "browser_search",
  "browser_interact",
  "browser_get_content",
  "browser_screenshot",
  "browser_evaluate_js",
  "browser_analyze_page",
  "browser_ocr_chunk",
  "browser_extract_section",
  "browser_get_network_logs",
  "complete",
];

async function decompose(
  sanitizedGoal: string,
  entities: GoalEntities,
  strategy: Strategy,
  rationale: string,
  outputSpec: OutputSpec,
  model: string,
  ollama: OllamaClient,
): Promise<SubTask[]> {
  const prompt = `Decompose this browsing goal into 3-6 ordered atomic sub-tasks for a browser automation agent.

Sanitized goal: "${sanitizedGoal}"
Extracted entities: ${JSON.stringify(entities)}
Chosen strategy: "${strategy}" — ${rationale}
Output spec: ${JSON.stringify(outputSpec)}

Valid tool names: ${VALID_TOOLS.join(", ")}

OUTPUT-SHAPE RULES (read carefully):
- outputSpec.itemCount = N means the user wants EXACTLY N items. Do NOT plan to collect more than N + 2.
- outputSpec.format = "table" with needsDeepDive = true means the final answer is a markdown table built from per-page features. The plan MUST include a per-item deep-dive sub-task that visits each candidate URL and extracts feature axes (NOT just a SERP analyze + format). Suggested tools for that sub-task: browser_navigate + browser_extract_section + browser_get_content. Step budget 5-6.
- outputSpec.format = "table" with needsDeepDive = false means a simple table built from search-result snippets (no per-page visit needed). 3-step plan: search/navigate(3) + analyze(3) + complete(1).
- outputSpec.format = "list" or "summary" with itemCount set: use the NEWS LISTING SHORTCUT below.

IMPORTANT — MOVIE-FIRST SPA GOALS (movie-first strategy):
If strategy is "movie-first" and entities has BOTH a movie name AND a cinema name:
MUST return EXACTLY 5 atomic sub-tasks in this order (adjust IDs to st1-st5):
  1. Navigate to the main booking/cinema website (budget 2)
  2. Search for or navigate to the movie page for "${entities.movies[0] ?? "the specified movie"}" (budget 3)
  3. ${entities.cities.length > 0 ? `Filter/select the city "${entities.cities[0]}" (budget 3)` : "Skip if no city"}
  4. Open the booking modal or showtime widget (budget 4)
  5. Select the cinema "${entities.cinemas[0] ?? "the specified cinema"}" and verify date tabs visible (budget 4)
  6. ${entities.cities.length > 0 ? "(becomes step 6)" : "(becomes step 5)"} Select the date ${entities.dateRange ? `"${entities.dateRange}"` : "for the specified date range"} and extract showtimes (budget 6)

IMPORTANT — LOCATION-FIRST SPA GOALS (location-first strategy):
If strategy is "location-first" and entities has a specific cinema:
MUST return EXACTLY 4 atomic sub-tasks in this order (adjust IDs to st1-st4):
  1. Navigate to the main cinema / locations index page (budget 2)
  2. Locate and click/navigate to the dedicated cinema page for "${entities.cinemas[0] ?? "the specified cinema"}" (budget 4)
  3. Select the date ${entities.dateRange ? `"${entities.dateRange}"` : "for the specified date range"} on the cinema page by clicking the date tab (budget 4)
  4. Find the movie "${entities.movies[0] ?? "the specified movie"}" in the cinema page's schedule listing and extract ALL its showtimes (budget 6).
     CRITICAL for sub-task 4: The cinema schedule page ALREADY shows showtimes for ALL movies after the date is selected. Do NOT navigate to the movie's detail page or click the movie title link. Instead, use browser_evaluate_js to search the current DOM for the movie by keyword and extract its time slots in place.


IMPORTANT — NEWS / LISTING SHORTCUT:
If the goal is "list N news", "summarize N articles", "top N items", "latest headlines", etc.,
DO NOT plan to visit each article page. A single browser_analyze_page call on the news homepage
already extracts an items[] array containing headlines, snippets, and source URLs for ~10 items.
Those items auto-store as 'Found: <headline> — <text snippet> (<url>)' facts in collectedData.
The correct 3-step plan for listing goals is:
  1. Navigate to the homepage (budget 2)
  2. Analyze the page — this auto-extracts items[] with headlines + snippets + URLs (budget 3)
  3. Compile the final list from collected items and call complete (budget 1)
Do NOT add sub-tasks like "navigate to first article" or "iterate over remaining articles" —
that would require 10+ wasted browser navigations.

Step budget sizing — assign stepBudget (integer 1–8) based on the actual work needed:
  1 — compile / summarize data already in memory; call "complete" with collected facts
  2 — navigate to a known URL; or a single click + wait
  3 — navigate to a page AND analyze its structure (browser_analyze_page) OR one search + read results
  4 — interact with a dynamic widget (date picker, modal, booking form) + read AJAX result
  5 — iterate over 3–5 separate pages OR extract from a complex widget needing JS inspection
  6 — iterate over 6–10 separate pages (only when each article body is REQUIRED, not just headlines)
  7 — complex multi-step workflow with retries (scheduling, booking flows)
  8 — reserved for long iterative data collection (>10 pages or >5 interactions)

Examples:
  "Go to cnn.com and list 10 news" → navigate(2) + analyze(3) + complete(1) [TOTAL 3 sub-tasks]
  "Summarize 10 articles from vnexpress.net" → navigate(2) + analyze(3) + complete(1) [TOTAL 3 sub-tasks]
  "Get FULL text of every article on vnexpress.net front page" → navigate(2) + analyze(3) + iterate-and-extract(6) + complete(1)
  "Click Mua vé, select cinema, wait for schedule AJAX" → budget 5 for the interaction step
  "Compare OpenAI vs Claude features in a table" (needsDeepDive=true) → search(3) + visit-and-extract-per-page(6) + build-table(1)

Return JSON:
{
  "subTasks": [
    {
      "id": "st1",
      "title": "short title",
      "intent": "what to do",
      "successCriteria": "when is this done?",
      "suggestedTools": ["browser_navigate", "browser_analyze_page"],
      "stepBudget": 2,
      "depends_on": []
    }
  ]
}`;

  try {
    const raw = await ollama.generate({
      model,
      system: DECOMPOSE_SYSTEM,
      prompt,
      temperature: 0.05,
      format: "json",
      options: { num_predict: 1024 },
    });
    const parsed = cleanJson(raw) as { subTasks?: unknown[] };
    const rawTasks = Array.isArray(parsed.subTasks) ? parsed.subTasks : [];

    return rawTasks
      .filter((t): t is Record<string, unknown> => t !== null && typeof t === "object")
      .map((t, i): SubTask => ({
        id: String(t.id ?? `st${i + 1}`),
        title: String(t.title ?? `Sub-task ${i + 1}`),
        intent: String(t.intent ?? ""),
        successCriteria: String(t.successCriteria ?? ""),
        suggestedTools: (Array.isArray(t.suggestedTools) ? t.suggestedTools : [])
          .filter((s): s is string => typeof s === "string" && VALID_TOOLS.includes(s)),
        stepBudget: clamp(Number(t.stepBudget ?? 4), 1, 8),
        depends_on: Array.isArray(t.depends_on) ? t.depends_on.map(String) : [],
      }));
  } catch {
    return fallbackDecomposition(sanitizedGoal, strategy, entities, outputSpec);
  }
}

/** Hard-coded decomposition when the LLM fails. */
function fallbackDecomposition(
  sanitizedGoal: string,
  strategy: Strategy,
  entities: GoalEntities,
  outputSpec?: OutputSpec,
): SubTask[] {
  // Deep-dive comparison-table goals get a 3-step search→visit-each-page→build-table plan.
  if (
    outputSpec?.format === "table" &&
    outputSpec.needsDeepDive &&
    outputSpec.comparisonAxes.length >= 2
  ) {
    return [
      {
        id: "st1",
        title: "Search for comparison sources",
        intent: `Run a web search for "${outputSpec.comparisonAxes.join(" vs ")} comparison" and read the SERP`,
        successCriteria: "SERP page is loaded with multiple comparison-article URLs",
        suggestedTools: ["browser_search", "browser_analyze_page"],
        stepBudget: 3,
        depends_on: [],
      },
      {
        id: "st2",
        title: "Visit top candidate pages and extract features",
        intent: `Navigate to each of the top ${outputSpec.itemCount ?? 5} candidate URLs from the SERP and extract feature/benchmark facts for the axes: ${outputSpec.comparisonAxes.join(", ")}`,
        successCriteria: "Per-page feature notes captured in memory for every candidate URL",
        suggestedTools: ["browser_navigate", "browser_extract_section", "browser_get_content"],
        stepBudget: 6,
        depends_on: ["st1"],
      },
      {
        id: "st3",
        title: "Build comparison table",
        intent: "Compile the captured per-page features into a markdown comparison table and call complete",
        successCriteria: "Final answer is a markdown table with one row per source and feature columns",
        suggestedTools: ["complete"],
        stepBudget: 1,
        depends_on: ["st2"],
      },
    ];
  }

  if (strategy === "movie-first" && entities.movies.length > 0) {
    const movie = entities.movies[0];
    const cinema = entities.cinemas[0] ?? "";
    const city = entities.cities[0] ?? "";

    const baseTasks: SubTask[] = [
      {
        id: "st1",
        title: "Navigate to site",
        intent: `Navigate to the main website mentioned in the goal: "${sanitizedGoal}"`,
        successCriteria: "The browser is on the site homepage",
        suggestedTools: ["browser_navigate", "browser_analyze_page"],
        stepBudget: 2,
        depends_on: [],
      },
      {
        id: "st2",
        title: `Find movie "${movie}"`,
        intent: `Locate the movie page for "${movie}" and navigate to it`,
        successCriteria: `The browser is on the movie detail page for "${movie}"`,
        suggestedTools: ["browser_interact", "browser_navigate", "browser_analyze_page"],
        stepBudget: 3,
        depends_on: ["st1"],
      },
    ];

    // Insert city-filter step if city is specified
    if (city) {
      baseTasks.push({
        id: "st3",
        title: `Filter by city "${city}"`,
        intent: `Select or filter for the city "${city}" using the page's city/location selector`,
        successCriteria: `The page is filtered to show results for "${city}" only`,
        suggestedTools: ["browser_interact", "browser_analyze_page"],
        stepBudget: 3,
        depends_on: ["st2"],
      });
    }

    // Open booking widget
    baseTasks.push({
      id: city ? "st4" : "st3",
      title: "Open booking / showtime widget",
      intent: `Click the 'Buy Tickets' or 'Mua vé' button to open the showtime selection modal`,
      successCriteria: "A cinema/date selection widget is visible in the DOM",
      suggestedTools: ["browser_interact", "browser_evaluate_js", "browser_get_network_logs"],
      stepBudget: 4,
      depends_on: [city ? "st3" : "st2"],
    });

    // Select cinema
    baseTasks.push({
      id: city ? "st5" : "st4",
      title: `Select cinema "${cinema}"`,
      intent: `Locate and click the cinema "${cinema}" in the widget. Accept name variations (e.g. "CGV Aeon Tân Phú" = "CGV AEON MALL Tan Phu")`,
      successCriteria: `The cinema "${cinema}" is selected and date tabs are visible`,
      suggestedTools: ["browser_interact", "browser_evaluate_js"],
      stepBudget: 4,
      depends_on: [city ? "st4" : "st3"],
    });

    // Select date and extract showtimes
    baseTasks.push({
      id: city ? "st6" : "st5",
      title: "Select date and extract showtimes",
      intent: `Click the date tab for ${entities.dateRange || "next week"} and extract the available showtimes. Use browser_get_network_logs + browser_evaluate_js if data is AJAX-loaded`,
      successCriteria: "At least one showtime entry (time + hall) has been captured",
      suggestedTools: ["browser_interact", "browser_evaluate_js", "browser_get_network_logs", "browser_ocr_chunk"],
      stepBudget: 6,
      depends_on: [city ? "st5" : "st4"],
    });

    return baseTasks;
  }

  if (strategy === "location-first" && entities.cinemas.length > 0) {
    const cinema = entities.cinemas[0];
    const movie = entities.movies[0] ?? "";
    const dateLabel = entities.dateRange || "today";
    return [
      {
        id: "st1",
        title: "Navigate to site",
        intent: `Navigate to the main website mentioned in the goal`,
        successCriteria: "The browser is on the site homepage",
        suggestedTools: ["browser_navigate", "browser_analyze_page"],
        stepBudget: 2,
        depends_on: [],
      },
      {
        id: "st2",
        title: `Navigate to cinema "${cinema}"`,
        intent: `Find the dedicated schedule page for "${cinema}" cinema and navigate there`,
        successCriteria: `The browser is on the cinema schedule page for "${cinema}"`,
        suggestedTools: ["browser_navigate", "browser_interact", "browser_analyze_page"],
        stepBudget: 4,
        depends_on: ["st1"],
      },
      {
        id: "st3",
        title: `Select date "${dateLabel}"`,
        intent: `Click the date tab for "${dateLabel}" on the cinema schedule page to load the schedule for that date`,
        successCriteria: `The date "${dateLabel}" is selected and the schedule grid is refreshed with showtimes`,
        suggestedTools: ["browser_interact", "browser_analyze_page", "browser_evaluate_js"],
        stepBudget: 4,
        depends_on: ["st2"],
      },
      {
        id: "st4",
        title: `Extract showtimes for "${movie}"`,
        intent: `The cinema schedule page uses AJAX to load showtimes dynamically. Use browser_get_network_logs to discover the API endpoint (e.g., /api/schedule/, /ajaxschedule/). Then use browser_evaluate_js to call that endpoint directly via fetch() and parse the JSON response for showtimes. This is much faster than DOM extraction on large pages. Fallback: if no API found, use browser_extract_structured with template="showtime".`,
        successCriteria: `Showtimes for "${movie}" have been extracted as structured records (movie, format, time, bookingUrl) via API or DOM extraction`,
        suggestedTools: ["browser_get_network_logs", "browser_evaluate_js", "browser_extract_structured"],
        stepBudget: 10,
        depends_on: ["st3"],
      },
    ];
  }

  // Generic fallback
  return [
    {
      id: "st1",
      title: "Execute goal",
      intent: sanitizedGoal,
      successCriteria: "Goal completed",
      suggestedTools: ["browser_navigate", "browser_analyze_page", "browser_interact", "complete"],
      stepBudget: 8,
      depends_on: [],
    },
  ];
}

/**
 * Enforce minimum step-budget floors for SPA (Single Page App) workflows.
 * When strategy is movie-first or outputSpec.requiresInteraction is true,
 * ensures sub-tasks have adequate budget for widget interactions + state changes.
 * Also injects a city-filter sub-task if missing but needed.
 */
export function enforceSpaBudgetFloors(
  subTasks: SubTask[],
  strategy: Strategy,
  outputSpec: OutputSpec,
  entities: GoalEntities,
): SubTask[] {
  if (strategy !== "movie-first" && !outputSpec.requiresInteraction) {
    return subTasks; // No enforcement for non-SPA flows
  }

  // Minimum budgets for movie-first SPA flows: [navigate, search/find, open-widget, select-cinema, select-date/extract]
  const minBudgets = [2, 3, 3, 4, 5];

  // Apply floors to each sub-task (don't reduce budgets, only increase)
  const enforced = subTasks.map((st, i) => ({
    ...st,
    stepBudget: Math.max(st.stepBudget, minBudgets[i] ?? 3),
  }));

  // Check if a city-filter step is needed but missing
  const hasCityFilter = enforced.some(
    (st) =>
      st.intent.toLowerCase().includes("city") ||
      st.intent.toLowerCase().includes("filter") ||
      st.title.toLowerCase().includes("city"),
  );

  if (
    !hasCityFilter &&
    entities.cities.length > 0 &&
    strategy === "movie-first" &&
    enforced.length >= 2
  ) {
    // Insert a city-filter step after the movie-find step (typically at index 1 or 2)
    const insertIndex = Math.min(2, enforced.length - 1); // Insert before the last step
    const cityFilterStep: SubTask = {
      id: `st${insertIndex + 1}`,
      title: `Filter by city "${entities.cities[0]}"`,
      intent: `Select or filter for the city "${entities.cities[0]}" using the page's city/location selector`,
      successCriteria: `The page is filtered to show results for "${entities.cities[0]}" only`,
      suggestedTools: ["browser_interact", "browser_analyze_page"],
      stepBudget: 3,
      depends_on: [enforced[Math.max(0, insertIndex - 1)]?.id ?? "st1"],
    };

    // Renumber subsequent steps
    const result = [
      ...enforced.slice(0, insertIndex),
      cityFilterStep,
      ...enforced.slice(insertIndex).map((st, i) => ({
        ...st,
        id: `st${insertIndex + 2 + i}`,
      })),
    ];

    return result;
  }

  return enforced;
}

/**
 * Inject a deep-link sub-task when the skill cache has matching deep-link hints.
 * Replaces sub-task 1 with a direct navigation to the booking/search page,
 * avoiding the wasteful "find the link" roundtrip.
 */
export function injectDeepLinkSubTask(
  plan: Omit<GoalPlan, "subTasks"> & { subTasks: SubTask[] },
  skill: { patterns?: Array<{ deepLinkHints?: Array<{ matchKeywords: string[]; targetUrl: string; description: string }> }> } | null,
): SubTask[] {
  if (!skill?.patterns) return plan.subTasks;

  // Collect all deep-link hints from all patterns
  const allHints = skill.patterns.flatMap((p) => p.deepLinkHints ?? []);
  if (allHints.length === 0) return plan.subTasks;

  // Normalize goal text for matching: lowercase + words
  const goalWords = new Set(
    (plan.sanitizedGoal + " " + plan.originalGoal)
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length >= 2),
  );

  // Find first hint where ANY keyword matches
  const matchingHint = allHints.find((hint) =>
    hint.matchKeywords.some((kw) => goalWords.has(kw.toLowerCase())),
  );

  if (!matchingHint) return plan.subTasks;

  // Replace sub-task 1 with a deep-link navigation
  const deepLinkStep: SubTask = {
    id: "st1",
    title: `Deep-link to ${matchingHint.description}`,
    intent: `Navigate directly to ${matchingHint.description}: ${matchingHint.targetUrl}`,
    successCriteria: `The browser is on the ${matchingHint.description} page (${matchingHint.targetUrl})`,
    suggestedTools: ["browser_navigate", "browser_analyze_page"],
    stepBudget: 2,
    depends_on: [],
  };

  // Renumber remaining sub-tasks and update their depends_on
  const remaining = plan.subTasks.slice(1).map((st, i) => ({
    ...st,
    id: `st${i + 2}`,
    depends_on: st.depends_on.map((dep) => {
      if (dep === "st1") return "st1"; // Point to the new deep-link step
      // Shift other references: st2 → st3, st3 → st4, etc.
      const depNum = parseInt(dep.replace("st", ""));
      return isNaN(depNum) ? dep : `st${depNum + 1}`;
    }),
  }));

  return [deepLinkStep, ...remaining];
}

// ---------------------------------------------------------------------------
// Phase 0 (optional): pre-flight entity resolution via browser_search
// ---------------------------------------------------------------------------

export type SearchFn = (query: string) => Promise<string>;

/** Extract domain name from a goal string, e.g. "cgv.vn" from "go to cgv.vn and find SUPERGIRL". */
export function extractDomainFromGoal(goal: string): string | null {
  // Common known domains
  const knownDomains = [
    "cgv.vn",
    "vnexpress.net",
    "tuoitre.vn",
    "youtube.com",
    "google.com",
    "bonbanh.com",
    "oto.com.vn",
    "edition.cnn.com",
  ];
  const goalLower = goal.toLowerCase();
  for (const domain of knownDomains) {
    if (goalLower.includes(domain)) {
      return domain;
    }
  }
  // Fallback: try to extract from "go to <domain>" or "visit <domain>"
  const m = goal.match(/(?:go\s+to|visit|navigate\s+to)\s+(?:https?:\/\/)?([\w.-]+\.\w{2,})/i);
  if (m) {
    return m[1];
  }
  return null;
}

async function preflightResolve(
  entities: GoalEntities,
  search: SearchFn,
): Promise<{ entities: GoalEntities; notes: string[] }> {
  const notes: string[] = [];

  // Resolve unknown cinema URLs when we have both a cinema name and a site hint
  if (entities.cinemas.length > 0 && entities.cities.length > 0) {
    const cinemaName = entities.cinemas[0];
    const city = entities.cities[0];
    const query = `CGV cinema ${cinemaName} ${city} official site cgv.vn`;
    try {
      const result = await search(query);
      notes.push(`Preflight search result for "${query}": ${result.slice(0, 200)}`);
    } catch {
      notes.push("Preflight search failed — proceeding without resolution.");
    }
  }

  return { entities, notes };
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export interface PlanGoalInput {
  goal: string;
  model: string;
  ollama: OllamaClient;
  /** If provided, a pre-flight browser_search is allowed for ambiguous entities. */
  searchFn?: SearchFn;
  /** Hard cap on replanning. Re-plan calls after this return the same plan unchanged. */
  maxReplanCount?: number;
  /** Pass the current replan count so the planner can honour the cap. */
  replanCount?: number;
  /** Partial state: sub-task IDs that are already done (used for re-planning). */
  completedSubTaskIds?: string[];
  /** Custom skills directory (for testing). */
  skillsDir?: string;
}

export async function planGoal(input: PlanGoalInput): Promise<GoalPlan> {
  const {
    goal,
    model,
    ollama,
    searchFn,
    maxReplanCount = 2,
    replanCount = 0,
    completedSubTaskIds = [],
    skillsDir,
  } = input;

  // Hard cap: if we've re-planned too many times, return an unmodified stub.
  if (replanCount > maxReplanCount) {
    throw new Error(`Re-plan cap reached (${maxReplanCount}). Cannot plan further.`);
  }

  // --- Phase 1: sanitize ---
  const { corrected: sanitizedGoal, entities, outputSpec } = await sanitizeGoal(goal, model, ollama);

  // Check skill cache to decide if preflight is needed
  const skillManager = new SkillManager(skillsDir);
  const domainHints = [
    ...entities.cinemas.map((c) => c.toLowerCase()),
    ...entities.cities.map((c) => c.toLowerCase()),
  ];
  // Detect obvious domain (e.g. "cgv.vn" in the goal)
  const goalLower = goal.toLowerCase();
  const knownDomainInGoal = /cgv\.vn|vnexpress\.net|tuoitre\.vn|youtube\.com|google\.com/.test(goalLower);
  const domainCached = knownDomainInGoal || domainHints.some((d) => {
    // Quick heuristic: if "cgv" appears in cinema name and cgv.vn skill exists
    if (d.includes("cgv")) return skillManager.loadSkill("cgv.vn") !== null;
    return false;
  });

  // --- Phase 0 (optional): preflight search ---
  let preflightPerformed = false;
  if (searchFn && !domainCached && (entities.cinemas.length > 0 || entities.movies.length > 0)) {
    await preflightResolve(entities, searchFn);
    preflightPerformed = true;
  }

  // --- Phase 2: strategy ---
  const { strategy, rationale: strategyRationale } = await selectStrategy(
    sanitizedGoal,
    entities,
    model,
    ollama,
    domainCached,
  );

  // --- Phase 3: decompose ---
  let subTasks = await decompose(
    sanitizedGoal,
    entities,
    strategy,
    strategyRationale,
    outputSpec,
    model,
    ollama,
  );

  // If re-planning, drop sub-tasks that are already complete.
  if (completedSubTaskIds.length > 0) {
    subTasks = subTasks.filter((st) => !completedSubTaskIds.includes(st.id));
    // Re-number ids to be sequential so depends_on references still work.
    subTasks = subTasks.map((st, i) => ({ ...st, id: `st${completedSubTaskIds.length + i + 1}` }));
  }

  if (subTasks.length === 0) {
    subTasks = fallbackDecomposition(sanitizedGoal, strategy, entities, outputSpec);
  }

  // --- Post-processing: enforce SPA budget floors and inject deep-links ---
  subTasks = enforceSpaBudgetFloors(subTasks, strategy, outputSpec, entities);

  // Build the plan so far (for injectDeepLinkSubTask)
  const preLinkPlan: Omit<GoalPlan, "subTasks"> & { subTasks: SubTask[] } = {
    originalGoal: goal,
    sanitizedGoal,
    entities,
    outputSpec,
    strategy,
    strategyRationale,
    subTasks,
    replanCount,
    preflightPerformed,
  };

  // Try to inject a deep-link shortcut based on skill hints
  const domainFromGoal = extractDomainFromGoal(goal);
  if (domainCached && domainFromGoal) {
    const skill = skillManager.loadSkill(domainFromGoal);
    if (skill) {
      subTasks = injectDeepLinkSubTask(preLinkPlan, skill);
    }
  }

  return {
    originalGoal: goal,
    sanitizedGoal,
    entities,
    outputSpec,
    strategy,
    strategyRationale,
    subTasks,
    replanCount,
    preflightPerformed,
  };
}
