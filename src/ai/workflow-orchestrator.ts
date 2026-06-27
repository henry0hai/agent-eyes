/**
 * Workflow orchestrator using Ollama LLM
 *
 * Architecture: the orchestrator owns a deterministic phase-plan and drives
 * each phase itself.  The LLM is only called for tasks that genuinely require
 * intelligence — writing a JS extraction script for an unfamiliar DOM.
 *
 * This sidesteps the biggest failure mode of weak local models (gemma4:e4b-it-q4_K_M etc.):
 * trying to do tool-use planning AND JSON formatting at the same time.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { extractFieldsFromDomWithLlm, reconcileCandidatesWithLlm } from "../dom/llm-dom-extractor.js";
import type { SessionManager } from "../browser/session-manager.js";
import type { OllamaClient } from "./ollama-client.js";

export interface WorkflowState {
  currentStep: number;
  totalSteps: number;
  history: WorkflowAction[];
  result: Record<string, unknown>;
  isComplete: boolean;
  lastError?: string;
}

export interface WorkflowAction {
  type: "navigate" | "search" | "click" | "extract" | "evaluate";
  reasoning?: string;
  params: Record<string, unknown>;
  result?: unknown;
  timestamp: number;
}

export interface WorkflowRequest {
  goal: string;
  context?: string;
  maxSteps?: number;
  model?: string;
  screenshotDir?: string;
}

// ── LLM prompt — used only for writing the JS extraction script ──────────────

const EXTRACT_SCRIPT_PROMPT = `You are a JavaScript expert writing browser automation code.

Given the HTML page context, write a JavaScript function body that extracts video metadata.

The function must return a plain object with exactly these keys:
  view_count, like_count, upload_date

Each value must be a string. Return "unknown" for any field that cannot be found.

Rules:
- Use only standard DOM APIs (document.querySelector, textContent, getAttribute, etc.)
- The function body must end with "return { view_count, like_count, upload_date };"
- Do NOT wrap in markdown. Output ONLY the raw JavaScript function body, nothing else.
- The code will be run as: new Function(yourCode)()`;

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Pull the first YouTube watch URL out of the current page DOM */
async function findYouTubeUrl(page: import("playwright").Page): Promise<string | null> {
  return page.evaluate(() => {
    const anchors = Array.from(document.querySelectorAll("a[href]"));
    for (const a of anchors) {
      const href = (a as HTMLAnchorElement).href;
      if (href && href.includes("youtube.com/watch?v=")) return href;
    }
    return null;
  });
}

/** Click the first video-title link on a YouTube search results page */
async function clickFirstYouTubeResult(page: import("playwright").Page): Promise<boolean> {
  const selectors = [
    "ytd-video-renderer a#video-title",
    "a#video-title",
    "ytd-video-renderer h3 a",
    "a[href*='/watch?v=']",
  ];
  for (const sel of selectors) {
    try {
      await page.waitForSelector(sel, { timeout: 5000 });
      await page.click(sel);
      await page.waitForLoadState("domcontentloaded");
      return true;
    } catch {
      // try next selector
    }
  }
  return false;
}

// ── Orchestrator ──────────────────────────────────────────────────────────────

export class WorkflowOrchestrator {
  private sessionManager: SessionManager;
  private ollamaClient: OllamaClient;
  private state: WorkflowState;
  private screenshotDir: string | null = null;

  constructor(sessionManager: SessionManager, ollamaClient: OllamaClient) {
    this.sessionManager = sessionManager;
    this.ollamaClient = ollamaClient;
    this.state = {
      currentStep: 0,
      totalSteps: 5,
      history: [],
      result: {},
      isComplete: false,
    };
  }

  /**
   * Execute the workflow.
   *
   * Phase plan (deterministic — no LLM involved until phase 5):
   *   1. Navigate to Google and attempt a search
   *   2. If Google blocked → fall back to YouTube search directly
   *   3. Navigate to first YouTube watch page found
   *   4. Wait for the video page SPA to hydrate
   *   5. Ask LLM to write a JS extraction script, run it, return result
   */
  async executeWorkflow(request: WorkflowRequest): Promise<WorkflowState> {
    const model = request.model || "gemma4:e4b-it-q4_K_M";
    this.screenshotDir = request.screenshotDir?.trim() || null;
    console.log(`🤖 Starting workflow: "${request.goal.split("\n")[0]}"`);

    try {
      // ── Phase 1: reach a YouTube watch page ─────────────────────────────
      const watchUrl = await this.reachYouTubeVideo(request.goal);

      // ── Phase 2: wait for SPA render ────────────────────────────────────
      await this.waitForVideoPage();

      // ── Phase 3: LLM writes + runs extraction script ────────────────────
      const metadata = await this.extractMetadataWithLlm(model);

      await this.captureStepScreenshot("05-metadata-extracted");

      // ── Phase 4: record result ───────────────────────────────────────────
      this.state.result = {
        view_count: String(metadata.view_count ?? "unknown"),
        like_count: String(metadata.like_count ?? "unknown"),
        upload_date: String(metadata.upload_date ?? "unknown"),
        source_url: watchUrl,
      };
      this.state.isComplete = true;
      console.log("\n✅ Workflow complete");
      console.log("   view_count :", this.state.result.view_count);
      console.log("   like_count :", this.state.result.like_count);
      console.log("   upload_date:", this.state.result.upload_date);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.state.lastError = msg;
      console.error("❌ Workflow failed:", msg);
      throw error;
    }

    return this.state;
  }

  // ── Private phases ────────────────────────────────────────────────────────

  /**
   * Phase 1 — reach a YouTube watch page by any means necessary.
   * Returns the final watch URL.
   */
  private async reachYouTubeVideo(goal: string): Promise<string> {
    // Extract query from goal text (look for quoted phrase or "huntrix golden")
    const queryMatch = goal.match(/["""]([^"""]+)["""]/);
    const query = queryMatch?.[1] ?? "huntrix golden lyrics";

    // ── Attempt A: Google search → find YouTube link in results ───────────
    console.log(`\n[Phase 1a] Google search: "${query}"`);
    await this.recordAction("search", { query, engine: "google" }, undefined, "01-google-search");
    try {
      await this.sessionManager.navigate({
        url: `https://www.google.com/search?q=${encodeURIComponent(query)}`,
        waitFor: "networkidle",
        timeoutMs: 20000,
      });

      await this.captureStepScreenshot("02-google-results");

      const page = this.sessionManager.getActivePage();
      const currentUrl = page.url();

      if (!currentUrl.includes("/sorry/") && !currentUrl.includes("consent.")) {
        const ytUrl = await findYouTubeUrl(page);
        if (ytUrl) {
          console.log("  ✓ Found YouTube link in Google results:", ytUrl);
          return await this.navigateToWatch(ytUrl);
        }
      } else {
        console.log("  ⚠ Google returned a block page, falling back");
      }
    } catch {
      console.log("  ⚠ Google search failed, falling back");
    }

    // ── Attempt B: YouTube search results page → click first video ─────────
    console.log(`\n[Phase 1b] YouTube search: "${query}"`);
    await this.recordAction("navigate", { url: "youtube.com/results", reason: "google-bypass" }, undefined, "03-youtube-search");
    const ytSearchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
    await this.sessionManager.navigate({ url: ytSearchUrl, waitFor: "networkidle", timeoutMs: 30000 });

    await this.captureStepScreenshot("04-youtube-search-results");

    const ytPage = this.sessionManager.getActivePage();

    // Try clicking the first result
    const clicked = await clickFirstYouTubeResult(ytPage);
    if (clicked) {
      const watchUrl = ytPage.url();
      console.log("  ✓ Clicked first YouTube result:", watchUrl);
      await this.recordAction("click", { selector: "a#video-title", result: watchUrl }, undefined, "05-click-first-result");
      await this.captureStepScreenshot("06-after-click");
      return watchUrl;
    }

    // Last resort: grab first watch link from the search results DOM
    const fallbackUrl = await findYouTubeUrl(ytPage);
    if (fallbackUrl) {
      console.log("  ✓ Navigating directly to:", fallbackUrl);
      return await this.navigateToWatch(fallbackUrl);
    }

    throw new Error("Could not locate a YouTube watch URL after all fallbacks");
  }

  private async navigateToWatch(url: string): Promise<string> {
    await this.recordAction("navigate", { url }, undefined, "05-watch-page");
    await this.sessionManager.navigate({ url, waitFor: "networkidle", timeoutMs: 30000 });
    const finalUrl = this.sessionManager.getActivePage().url();
    console.log("  ✓ On video page:", finalUrl);
    await this.captureStepScreenshot("06-video-page");
    return finalUrl;
  }

  /**
   * Phase 2 — wait for YouTube's SPA to hydrate the title + metadata.
   */
  private async waitForVideoPage(): Promise<void> {
    console.log("\n[Phase 2] Waiting for video page to hydrate...");
    const page = this.sessionManager.getActivePage();
    try {
      // Wait for the watch-metadata component OR a plain h1 with content
      await Promise.race([
        page.waitForSelector("ytd-watch-metadata", { timeout: 12000 }),
        page.waitForFunction(
          () => {
            const h1 = document.querySelector("h1");
            return h1 && h1.textContent && h1.textContent.trim().length > 5;
          },
          { timeout: 12000 },
        ),
      ]);
      console.log("  ✓ Page hydrated");
      await this.captureStepScreenshot("07-video-hydrated");
    } catch {
      console.log("  ⚠ Hydration wait timed out — proceeding anyway");
    }
  }

  /**
   * Phase 3 — ask the LLM to write a JS extraction script for the current
   * page and run it.  Falls back to hard-coded selectors if the LLM fails.
   */
  private async extractMetadataWithLlm(
    model: string,
  ): Promise<{ view_count: string; like_count: string; upload_date: string }> {
    console.log("\n[Phase 3] Two-pass LLM extraction: chunked collection + global reconciliation...");
    const page = this.sessionManager.getActivePage();
    const fullDom = await page.content();
    let enrichedResult = null;

    try {
      const pass1Result = await extractFieldsFromDomWithLlm({
        client: this.ollamaClient,
        model,
        url: page.url(),
        html: fullDom,
        fields: [
          { key: "view_count", description: "Video view count text." },
          { key: "like_count", description: "Video like count text." },
          { key: "upload_date", description: "Published/upload date text." },
        ],
        maxChunks: 8,
        chunkSizeChars: 3500,
        chunkOverlapChars: 300,
      });

      console.log(`  ✓ Pass 1 collected ${pass1Result.candidates.length} candidates from ${pass1Result.chunksAnalyzed} chunks`);
      await this.recordAction(
        "extract",
        {
          strategy: "llm-two-pass-pass1",
          chunksAnalyzed: pass1Result.chunksAnalyzed,
          candidatesCollected: pass1Result.candidates.length,
        },
        undefined,
        "08-llm-pass1-collection",
      );

      enrichedResult = await reconcileCandidatesWithLlm(
        pass1Result.candidates,
        [
          { key: "view_count", description: "Video view count text." },
          { key: "like_count", description: "Video like count text." },
          { key: "upload_date", description: "Published/upload date text." },
        ],
        page.url(),
        this.ollamaClient,
        model,
      );

      console.log(`  ✓ Pass 2 reconciled to ${enrichedResult.reconciled.length} final values`);
      if (enrichedResult.hasHighConfidence) {
        console.log("  ✓ High confidence across all fields; skipping fallbacks");
      } else {
        console.log("  ⚠ Partial or low confidence; continuing fallback chain");
      }

      await this.recordAction(
        "extract",
        {
          strategy: "llm-two-pass-reconciled",
          highConfidence: enrichedResult.hasHighConfidence,
          reconciled: enrichedResult.reconciled.map((r) => ({
            field: r.field,
            value: r.value,
            confidence: r.confidence,
          })),
        },
        undefined,
        "08-llm-pass2-reconciled",
      );

      if (enrichedResult.hasHighConfidence) {
        const normalized = this.normaliseMetadata({
          view_count: enrichedResult.values.view_count,
          like_count: enrichedResult.values.like_count,
          upload_date: enrichedResult.values.upload_date,
        });
        console.log("  ✓ Two-pass LLM extraction succeeded with high confidence");
        await this.captureStepScreenshot("09-llm-two-pass-success");
        return normalized;
      }
    } catch (err) {
      console.warn("  ⚠ Two-pass LLM extraction failed:", err instanceof Error ? err.message : err);
    }

    console.log("\n[Phase 3b] LLM writing extraction script...");
    const domSnapshot = await page.evaluate(() => {
      const clone = document.cloneNode(true) as Document;
      clone.querySelectorAll("script,style,svg,img,video").forEach((el) => el.remove());
      return (clone.body?.innerHTML ?? "").slice(0, 6000);
    });

    const prompt = `Page URL: ${page.url()}

Relevant DOM snippet (first 6000 chars, scripts/styles removed):
${domSnapshot}

Write the JavaScript function body to extract view_count, like_count, upload_date from this YouTube page.`;

    let script: string | null = null;

    try {
      const raw = await this.ollamaClient.generate({
        model,
        prompt,
        system: EXTRACT_SCRIPT_PROMPT,
        temperature: 0.1,
      });

      script = raw
        .replace(/^```(?:javascript|js)?\s*/i, "")
        .replace(/\s*```\s*$/, "")
        .trim();

      console.log("  ✓ LLM script received (", script.length, "chars)");
      await this.recordAction("evaluate", { description: "LLM-generated extraction script" }, undefined, "08-llm-script-received");
    } catch (err) {
      console.warn("  ⚠ LLM call failed:", err instanceof Error ? err.message : err);
    }

    if (script) {
      try {
        const result = await page.evaluate((s) => {
          const fn = new Function(s);
          return fn() as { view_count: string; like_count: string; upload_date: string };
        }, script);

        if (result && typeof result === "object" && "view_count" in result) {
          console.log("  ✓ LLM extraction script succeeded");
          await this.captureStepScreenshot("09-llm-extraction-success");
          return this.mergeMetadata(
            this.normaliseMetadata(result as { view_count: unknown; like_count: unknown; upload_date: unknown }),
            enrichedResult
              ? this.normaliseMetadata({
                  view_count: enrichedResult.values.view_count,
                  like_count: enrichedResult.values.like_count,
                  upload_date: enrichedResult.values.upload_date,
                })
              : null,
          );
        }
      } catch (err) {
        console.warn("  ⚠ LLM script threw:", err instanceof Error ? err.message : err);
      }
    }

    console.log("  ↩ Using hard-coded fallback selectors");
    const result = await page.evaluate(() => {
      const viewEl =
        document.querySelector("span.view-count") ??
        document.querySelector("#count .view-count") ??
        document.querySelector("ytd-video-view-count-renderer span");
      const view_count = viewEl?.textContent?.trim() ?? "unknown";

      let like_count = "unknown";
      const likeBtns = Array.from(
        document.querySelectorAll("like-button-view-model button[aria-label]"),
      );
      for (const btn of likeBtns) {
        const label = btn.getAttribute("aria-label") ?? "";
        const m = label.match(/([\d][.\d,]*)/);
        if (m) {
          like_count = m[1].replace(/\./g, ",");
          break;
        }
      }
      if (like_count === "unknown") {
        const tonalBtn = document.querySelector(
          "like-button-view-model ~ toggle-button-view-model button, " +
          "segmented-like-dislike-button-view-model button[aria-label]",
        );
        const label = tonalBtn?.getAttribute("aria-label") ?? "";
        const m = label.match(/([\d][.\d,]*[KMB]?)/i);
        if (m) like_count = m[1];
      }

      const dateEl =
        document.querySelector("#info-strings yt-formatted-string") ??
        document.querySelector("ytd-video-primary-info-renderer #info-strings yt-formatted-string");
      let upload_date = dateEl?.textContent?.trim() ?? "unknown";
      if (upload_date !== "unknown" && upload_date.match(/^\d{4}-\d{2}-\d{2}T/)) {
        upload_date = new Date(upload_date).toLocaleDateString("en-US", {
          year: "numeric", month: "short", day: "numeric",
        });
      }

      return { view_count, like_count, upload_date };
    });

    await this.captureStepScreenshot("09-fallback-extraction-success");
    return this.mergeMetadata(
      this.normaliseMetadata(result as { view_count: unknown; like_count: unknown; upload_date: unknown }),
      enrichedResult
        ? this.normaliseMetadata({
            view_count: enrichedResult.values.view_count,
            like_count: enrichedResult.values.like_count,
            upload_date: enrichedResult.values.upload_date,
          })
        : null,
    );
  }

  // ── Utilities ─────────────────────────────────────────────────────────────

  private async recordAction(
    type: WorkflowAction["type"],
    params: Record<string, unknown>,
    reasoning?: string,
    screenshotLabel?: string,
  ): Promise<void> {
    this.state.currentStep++;
    this.state.history.push({ type, params, reasoning, timestamp: Date.now() });
    if (screenshotLabel) {
      await this.captureStepScreenshot(screenshotLabel);
    }
  }

  private async captureStepScreenshot(label: string): Promise<void> {
    if (!this.screenshotDir) {
      return;
    }

    let page;
    try {
      page = this.sessionManager.getActivePage();
    } catch {
      return;
    }

    // Wait for YouTube video metadata to load before screenshotting.
    const url = page.url();
    if (url.includes("youtube.com/watch")) {
      try {
        await Promise.race([
          page.waitForSelector("ytd-watch-metadata", { timeout: 5000 }),
          page.waitForFunction(
            () => {
              const h1 = document.querySelector("h1");
              return h1 && h1.textContent && h1.textContent.trim().length > 5;
            },
            { timeout: 5000 },
          ),
        ]).catch(() => {
          // Timeout is ok, proceed with screenshot anyway.
        });
      } catch {
        // Silently continue if wait fails.
      }
    }

    const safeLabel = label.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "");
    const fileName = `${String(this.state.currentStep).padStart(2, "0")}-${safeLabel}.png`;
    const filePath = path.join(this.screenshotDir, fileName);

    await fs.mkdir(this.screenshotDir, { recursive: true });
    await page.screenshot({ path: filePath, fullPage: false });
    console.log(`  📸 saved screenshot: ${path.relative(process.cwd(), filePath)}`);
  }

  /** Normalise raw metadata values from any extraction path */
  private normaliseMetadata(raw: {
    view_count: unknown;
    like_count: unknown;
    upload_date: unknown;
  }): { view_count: string; like_count: string; upload_date: string } {
    const str = (v: unknown) => (v == null ? "unknown" : String(v).trim() || "unknown");

    let upload_date = str(raw.upload_date);
    // Convert ISO timestamp → human-readable
    if (upload_date !== "unknown" && /^\d{4}-\d{2}-\d{2}T/.test(upload_date)) {
      upload_date = new Date(upload_date).toLocaleDateString("en-US", {
        year: "numeric", month: "short", day: "numeric",
      });
    }

    return {
      view_count: str(raw.view_count),
      like_count: str(raw.like_count),
      upload_date,
    };
  }

  private mergeMetadata(
    primary: { view_count: string; like_count: string; upload_date: string },
    secondary: { view_count: string; like_count: string; upload_date: string } | null,
  ): { view_count: string; like_count: string; upload_date: string } {
    if (!secondary) {
      return primary;
    }

    const pick = (a: string, b: string) => (a !== "unknown" ? a : b !== "unknown" ? b : "unknown");

    return {
      view_count: pick(primary.view_count, secondary.view_count),
      like_count: pick(primary.like_count, secondary.like_count),
      upload_date: pick(primary.upload_date, secondary.upload_date),
    };
  }

  private isCompleteMetadata(metadata: { view_count: string; like_count: string; upload_date: string }): boolean {
    return metadata.view_count !== "unknown"
      && metadata.like_count !== "unknown"
      && metadata.upload_date !== "unknown";
  }

  getState(): WorkflowState {
    return this.state;
  }
}
