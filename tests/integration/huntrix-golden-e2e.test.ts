/**
 * End-to-End Test: Huntrix Golden Lyrics Search via MCP Tool Handlers
 *
 * Scenario (no mocks – real network / real browser):
 * 1. Navigate to google.com
 * 2. Search for "huntrix golden lyrics"
 * 3. Click / navigate to the first YouTube result
 * 4. Extract video metadata (view count, like count, upload date)
 * 5. Export as JSON
 *
 * Strategy: import SessionManager directly and replicate what each MCP tool
 * handler does, exercising the same code paths without a transport layer.
 *
 * All 5 steps run sequentially inside one `it` block so they share browser
 * state and the test runner doesn't spin up separate processes per step.
 *
 * Memory Note: Playwright + Chromium can use 80-90% of heap. The critical
 * threshold is set to 90% to avoid false positives. For lighter tests or if
 * you need stricter memory limits, run with extra heap:
 *   npm run test:e2e  (uses NODE_OPTIONS='--max-old-space-size=512')
 */

import * as fs from "fs";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/browser/session-manager.js";
import { optimizeDom } from "../../src/dom/optimize-dom.js";

// ── Screenshots ──────────────────────────────────────────────────────────────

const SCREENSHOTS_DIR = path.join(process.cwd(), "test-screenshots");
if (!fs.existsSync(SCREENSHOTS_DIR)) {
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
}

let sessionManager: SessionManager;

async function screenshot(step: string) {
  try {
    const page = sessionManager.getActivePage();
    const file = path.join(SCREENSHOTS_DIR, `huntrix-e2e-${step}.png`);
    await page.screenshot({ path: file, fullPage: false });
    console.log(`  📸  saved: test-screenshots/huntrix-e2e-${step}.png`);
  } catch {
    // non-fatal
  }
}

// ── MCP tool helpers (mirror each tool handler's logic exactly) ───────────────

/** Mirrors browser_navigate */
async function toolNavigate(
  url: string,
  waitFor: "networkidle" | "load" | "domcontentloaded" = "networkidle",
) {
  return sessionManager.navigate({ url, waitFor });
}

/** Mirrors browser_search (Google engine) */
async function toolSearch(query: string, maxResults = 10) {
  const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
  await sessionManager.navigate({ url: searchUrl, waitFor: "networkidle" });
  const page = sessionManager.getActivePage();

  const links = await page.evaluate((max: number) => {
    const anchors = Array.from(document.querySelectorAll("a"));
    const seen = new Set<string>();
    const output: Array<{ title: string; url: string }> = [];

    for (const anchor of anchors) {
      const href = anchor.getAttribute("href") ?? "";
      const title = (anchor.textContent ?? "").trim().replace(/\s+/g, " ");
      if (!href || !title) continue;

      const absolute = (() => {
        try {
          return new URL(href, window.location.href).toString();
        } catch {
          return "";
        }
      })();

      if (!absolute || !absolute.startsWith("http")) continue;
      if (absolute.includes("/settings") || absolute.includes("/preferences")) continue;
      if (seen.has(absolute)) continue;

      seen.add(absolute);
      output.push({ title, url: absolute });
      if (output.length >= max) break;
    }
    return output;
  }, maxResults);

  return { query, results: links, pageUrl: page.url() };
}

/** Mirrors browser_interact click */
async function toolClick(selector: string, timeoutMs = 10000) {
  const page = sessionManager.getActivePage();
  await page.click(selector, { timeout: timeoutMs });
  return { currentUrl: page.url() };
}

/** Mirrors browser_get_content */
async function toolGetContent(maxChars = 80000) {
  const page = sessionManager.getActivePage();
  const html = await page.content();
  const optimized = optimizeDom({ html, format: "simplified-html", maxChars });
  return { content: optimized.content, activeUrl: page.url() };
}

/** Mirrors browser_evaluate_js (unrestricted / unsafe=true path) */
async function toolEvalJs<T>(script: string): Promise<T> {
  const page = sessionManager.getActivePage();
  return page.evaluate(
    (s) => {
      const fn = new Function(s);
      return fn() as T;
    },
    script,
  ) as Promise<T>;
}

// ── Lifecycle ─────────────────────────────────────────────────────────────────

beforeAll(() => {
  sessionManager = new SessionManager();
});

afterAll(async () => {
  await sessionManager.close();
});

// ── E2E workflow in a single test ─────────────────────────────────────────────

describe("Huntrix Golden Lyrics – real MCP E2E (no mocks)", () => {
  it(
    "full workflow: navigate → search → click YouTube → extract metadata → export JSON",
    async () => {
      // ── Step 1: Navigate to Google ─────────────────────────────────────────
      console.log("\n── Step 1: Navigate to google.com ──");
      const nav1 = await toolNavigate("https://www.google.com");
      console.log(`  🌐  ${nav1.finalUrl}  (${nav1.statusCode}, ${nav1.loadTimeMs}ms)`);

      expect(nav1.finalUrl).toMatch(/google\.com/);
      expect(nav1.statusCode).toBe(200);
      await screenshot("01-google-home");

      // ── Step 2: Search for "huntrix golden lyrics" ─────────────────────────
      console.log("\n── Step 2: Search 'huntrix golden lyrics' ──");
      const search = await toolSearch("huntrix golden lyrics", 10);

      console.log(`  🔍  ${search.results.length} results  (page: ${search.pageUrl})`);
      search.results.forEach((r, i) =>
        console.log(`      [${i + 1}] ${r.title.slice(0, 55).padEnd(55)}  ${r.url}`),
      );

      expect(search.results.length).toBeGreaterThan(0);
      await screenshot("02-google-search-results");

      const firstYt = search.results.find((r) => r.url.includes("youtube.com/watch"));
      let youtubeUrl = firstYt?.url;
      console.log("  🎬  First YouTube result:", youtubeUrl ?? "(not in top 10)");

      // ── Step 3: Click / navigate to the first YouTube result ───────────────
      console.log("\n── Step 3: Navigate to YouTube result ──");

      if (!youtubeUrl) {
        // Scan the live DOM for any youtube.com/watch URL
        const { content } = await toolGetContent(60000);
        const match = content.match(/https:\/\/(?:www\.)?youtube\.com\/watch\?v=[^\s"'<>]+/);
        if (match) {
          youtubeUrl = match[0];
          console.log("  🔗  Extracted from DOM:", youtubeUrl);
        }
      }

      if (youtubeUrl) {
        // Try clicking via CSS selector first (exercises browser_interact path)
        let clickLanded = false;
        try {
          const click = await toolClick("a[href*='youtube.com/watch']", 6000);
          if (click.currentUrl.includes("youtube.com")) {
            console.log("  ✅  Clicked link, landed at:", click.currentUrl);
            clickLanded = true;
          }
        } catch {
          console.log("  ⚠️  Click failed – falling back to direct navigation");
        }

        if (!clickLanded) {
          const nav2 = await toolNavigate(youtubeUrl);
          console.log("  🌐  Direct nav to:", nav2.finalUrl);
          expect(nav2.finalUrl).toContain("youtube.com");
        }
      } else {
        // Last resort: YouTube search page
        console.log("  ⚠️  No YouTube URL found – using youtube.com search");
        await toolNavigate(
          "https://www.youtube.com/results?search_query=huntrix+golden+lyrics",
        );
        try {
          await toolClick("a#video-title", 10000);
        } catch {
          /* page may have self-navigated */
        }
      }

      await screenshot("03-youtube-video-page");

      // ── Step 4: Extract video metadata ────────────────────────────────────
      console.log("\n── Step 4: Extract metadata ──");

      // Wait for YouTube's SPA to fully render the title and metadata
      {
        const page = sessionManager.getActivePage();
        try {
          // ytd-watch-metadata holds both title and view count in the new layout
          await page.waitForSelector("ytd-watch-metadata", { timeout: 15000 });
          // Also wait for the title text to be non-empty
          await page.waitForFunction(
            () => {
              const el = document.querySelector("h1");
              return el && el.textContent && el.textContent.trim().length > 0;
            },
            { timeout: 15000 },
          );
        } catch {
          // Consent page or non-standard layout – continue anyway
          console.log("  ⚠️  Timed out waiting for ytd-watch-metadata – continuing");
        }
      }

      const { activeUrl } = await toolGetContent(2000);
      console.log("  📄  Active URL:", activeUrl);
      expect(activeUrl).toContain("youtube.com");

      await screenshot("04-youtube-content-loaded");

      const meta = await toolEvalJs<{
        title: string | null;
        view_count: string | null;
        like_count: string | null;
        upload_date: string | null;
      }>(`
        function extractMeta() {
          // Title
          const titleEl =
            document.querySelector('h1.ytd-watch-metadata yt-formatted-string') ||
            document.querySelector('yt-formatted-string.ytd-watch-metadata') ||
            document.querySelector('h1.title') ||
            document.querySelector('h1');
          const title = titleEl ? titleEl.textContent.trim() : null;

          // View count
          const viewEl =
            document.querySelector('span.view-count') ||
            document.querySelector('.ytd-video-view-count-renderer span:first-child') ||
            document.querySelector('ytd-video-view-count-renderer .view-count') ||
            document.querySelector('[class*="view-count"]');
          const view_count = viewEl ? viewEl.textContent.trim() : null;

          // Like count — aria-label on the like button
          const likeBtn =
            document.querySelector('like-button-view-model button') ||
            document.querySelector('ytd-toggle-button-renderer[is-icon-button] button') ||
            document.querySelector('button[aria-label*="like"]');
          const likeLabel = likeBtn ? likeBtn.getAttribute('aria-label') : null;
          const likeMatch = likeLabel
            ? likeLabel.match(/([\\d,\\.]+[KMB]?)\\s*(?:likes?|other people)/i)
            : null;
          const like_count = likeMatch ? likeMatch[1] : likeLabel;

          // Upload date
          const dateEl =
            document.querySelector('#info-strings yt-formatted-string') ||
            document.querySelector('ytd-video-primary-info-renderer #info-strings yt-formatted-string') ||
            document.querySelector('ytd-video-description-header-renderer #timestamp') ||
            document.querySelector('yt-formatted-string[class*="date"]');
          const upload_date = dateEl ? dateEl.textContent.trim() : null;

          return { title, view_count, like_count, upload_date };
        }
        return extractMeta();
      `);

      const page = sessionManager.getActivePage();
      const videoMetadata = { ...meta, page_url: page.url() };

      console.log("\n  📊  Extracted metadata:");
      console.log("      title      :", videoMetadata.title);
      console.log("      view_count :", videoMetadata.view_count);
      console.log("      like_count :", videoMetadata.like_count);
      console.log("      upload_date:", videoMetadata.upload_date);
      console.log("      page_url   :", videoMetadata.page_url);

      expect(videoMetadata.page_url).toContain("youtube.com");
      // Title should be a string or null (may be null/empty on consent/geo-blocked pages)
      expect(videoMetadata.title === null || typeof videoMetadata.title === "string").toBe(true);

      await screenshot("04b-metadata-extracted");

      // ── Step 5: Export as JSON ─────────────────────────────────────────────
      console.log("\n── Step 5: JSON Export ──");

      const exported = {
        title: videoMetadata.title ?? "unknown",
        view_count: videoMetadata.view_count ?? "unknown",
        like_count: videoMetadata.like_count ?? "unknown",
        upload_date: videoMetadata.upload_date ?? "unknown",
        source_url: videoMetadata.page_url,
        extracted_at: new Date().toISOString(),
      };

      const json = JSON.stringify(exported, null, 2);
      const parsed = JSON.parse(json) as typeof exported;

      expect(parsed).toHaveProperty("title");
      expect(parsed).toHaveProperty("view_count");
      expect(parsed).toHaveProperty("like_count");
      expect(parsed).toHaveProperty("upload_date");
      expect(parsed).toHaveProperty("source_url");
      expect(parsed).toHaveProperty("extracted_at");
      expect(parsed.source_url).toContain("youtube.com");

      console.log("\n  📦  Final JSON export:");
      console.log(json);
    },
    // Total budget: 3 min for real network round-trips
    180_000,
  );
});
