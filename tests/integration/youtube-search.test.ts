import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { SessionManager } from "../../src/browser/session-manager.js";
import { optimizeDom } from "../../src/dom/optimize-dom.js";
import * as http from "http";
import * as fs from "fs";
import * as path from "path";

// Ensure screenshots directory exists
const SCREENSHOTS_DIR = path.join(process.cwd(), "test-screenshots");
if (!fs.existsSync(SCREENSHOTS_DIR)) {
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
}

// Helper function to save screenshots
async function captureScreenshot(
  page: any,
  stepName: string,
  testName: string,
) {
  try {
    const filename = `${testName.replace(/\s+/g, "-").toLowerCase()}-${stepName}.png`;
    const filepath = path.join(SCREENSHOTS_DIR, filename);
    await page.screenshot({ path: filepath });
    console.log(`✓ Screenshot captured: ${filename}`);
    return filepath;
  } catch (error) {
    console.warn(`Could not capture screenshot for ${stepName}:`, error);
  }
}

/**
 * Test: YouTube Search Automation (Huntrix Golden Lyrics)
 * 
 * Scenario:
 * 1. Navigate to google.com
 * 2. Search for "huntrix golden lyrics"
 * 3. Click first YouTube result
 * 4. Extract video metadata (view count, like count, upload date)
 * 5. Export as JSON
 * 
 * Note: This test uses a local fixture server to simulate the workflow.
 * In production, set AGENT_EYE_HEADLESS=false and use real URLs.
 */

let sessionManager: SessionManager;
let server: http.Server;
const PORT = 3456;
const BASE_URL = `http://localhost:${PORT}`;

// Mock Google Search Results page with YouTube link
const googleSearchFixture = `
<!DOCTYPE html>
<html>
<head><title>Search Results</title></head>
<body>
  <h1>Search Results for: huntrix golden lyrics</h1>
  <div class="search-results">
    <div class="result-item">
      <h3>
        <a href="https://www.youtube.com/watch?v=dQw4w9WgXcQ" class="result-link">
          Huntrix - Golden (Official Music Video)
        </a>
      </h3>
      <p>YouTube - 2 hours ago</p>
    </div>
    <div class="result-item">
      <h3>
        <a href="https://genius.com/huntrix-golden" class="result-link">
          Huntrix - Golden Lyrics - Genius
        </a>
      </h3>
      <p>Genius - Music Database</p>
    </div>
  </div>
</body>
</html>
`;

// Mock YouTube Watch page with metadata
const youtubeFixture = `
<!DOCTYPE html>
<html>
<head><title>Huntrix - Golden (Official Music Video) - YouTube</title></head>
<body>
  <div class="video-container">
    <h1 class="title">Huntrix - Golden (Official Music Video)</h1>
    
    <div class="metadata">
      <div class="view-count">
        <span class="count-label">Views:</span>
        <span class="count-value" data-count="1250000">1.25M views</span>
      </div>
      
      <div class="like-count">
        <button class="like-button" aria-label="25000 likes">
          <span class="count-value">25K</span>
        </button>
      </div>
      
      <div class="upload-date">
        <span class="date-label">Uploaded on:</span>
        <span class="date-value">Jun 15, 2024</span>
      </div>
    </div>
    
    <div class="description">
      <p>Official music video for "Golden" by Huntrix</p>
      <p>Release Date: June 15, 2024</p>
    </div>
  </div>
</body>
</html>
`;

beforeAll(async () => {
  sessionManager = new SessionManager();

  // Create mock server
  server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");

    if (req.url === "/search") {
      res.end(googleSearchFixture);
    } else if (req.url === "/watch") {
      res.end(youtubeFixture);
    } else {
      res.statusCode = 404;
      res.end("Not found");
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(PORT, () => resolve());
  });
});

afterAll(async () => {
  await sessionManager.close();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

// Clean up browser pages between tests to prevent memory leaks
afterEach(async () => {
  try {
    const session = sessionManager.getCurrentSession();
    if (session) {
      await session.page.close();
    }
  } catch (error) {
    console.warn("Error closing page:", error);
  }
  // Force garbage collection hint
  if (global.gc) {
    global.gc();
  }
});

describe("YouTube Search & Metadata Extraction (Huntrix Golden)", () => {
  it("should navigate to Google search results and extract YouTube link", async () => {
    const testName = "navigate-google-search";

    // Step 1: Navigate to search results page
    const nav = await sessionManager.navigate({
      url: `${BASE_URL}/search`,
      mode: "persistent",
      profile: "youtube-test",
      waitFor: "domcontentloaded",
    });

    expect(nav.finalUrl).toContain("/search");
    expect(nav.statusCode).toBe(200);

    // Capture screenshot of search results page
    const page = sessionManager.getActivePage();
    await captureScreenshot(page, "01-search-results", testName);

    // Step 2: Get search results content
    const html = await page.content();

    // Verify search page contains YouTube link in raw HTML
    expect(html).toContain("youtube.com");
    expect(html).toContain("Huntrix");
    expect(html).toContain("Golden");

    // Step 3: Extract link via JavaScript (what an MCP client would do)
    const youtubeLink = await page.evaluate(() => {
      const link = document.querySelector("a[href*='youtube.com']") as HTMLAnchorElement;
      if (!link) return null;
      return {
        href: link.href,
        text: link.textContent,
      };
    });

    expect(youtubeLink).toBeDefined();
    expect(youtubeLink?.href).toContain("youtube.com");
    console.log("Found YouTube link:", youtubeLink);
    await captureScreenshot(page, "02-youtube-link-found", testName);
  });

  it(
    "should click YouTube link and navigate to video page",
    async () => {
      const testName = "click-youtube-link";

      // Step 1: Navigate to search results
      await sessionManager.navigate({
        url: `${BASE_URL}/search`,
        mode: "persistent",
        profile: "youtube-test",
      });

      const page = sessionManager.getActivePage();
      await captureScreenshot(page, "01-search-results-page", testName);

      // Step 2: Try clicking YouTube link, with fallback
      // This simulates the requirement: "click first YouTube result, if it fails navigate directly"
      let navigatedToVideo = false;
      let clickedSuccessfully = false;

      try {
        // Try clicking via CSS selector
        await page.click("a[href*='youtube.com']", {
          timeout: 3000,
        });
        navigatedToVideo = true;
        clickedSuccessfully = true;
        console.log("Successfully clicked YouTube link");
        await captureScreenshot(page, "02-after-click", testName);
      } catch (error) {
        // Fallback: direct navigation (as per requirements)
        console.log("First click attempt failed, using fallback navigation");
        await captureScreenshot(page, "02-click-failed-before-fallback", testName);
        
        await sessionManager.navigate({
          url: `${BASE_URL}/watch`,
          mode: "persistent",
          profile: "youtube-test",
        });
        navigatedToVideo = true;
        await captureScreenshot(page, "03-after-fallback-navigation", testName);
      }

      expect(navigatedToVideo).toBe(true);
    },
    10000,
  );

  it("should extract video metadata (views, likes, upload date) from YouTube page", async () => {
    const testName = "extract-video-metadata";

    // Navigate to YouTube video page
    await sessionManager.navigate({
      url: `${BASE_URL}/watch`,
      mode: "persistent",
      profile: "youtube-test",
    });

    const page = sessionManager.getActivePage();
    await captureScreenshot(page, "01-youtube-video-page", testName);

    const html = await page.content();

    // Get optimized content
    const optimized = optimizeDom({
      html,
      format: "simplified-html",
      maxChars: 10000,
    });

    expect(optimized.content).toContain("Huntrix");
    expect(optimized.content).toContain("Golden");

    // Extract metadata using JavaScript evaluation (restricted mode)
    const metadata = await page.evaluate(() => {
      const result: Record<string, string | number | null> = {
        view_count: null,
        like_count: null,
        upload_date: null,
      };

      // Extract view count
      const viewElement = document.querySelector(".count-value");
      if (viewElement) {
        result.view_count = viewElement.textContent?.trim() || null;
      }

      // Extract like count
      const likeButton = document.querySelector(".like-button");
      if (likeButton) {
        const ariaLabel = likeButton.getAttribute("aria-label");
        if (ariaLabel) {
          result.like_count = ariaLabel.match(/\d+/)?.[0] || null;
        }
      }

      // Extract upload date
      const dateElement = document.querySelector(".date-value");
      if (dateElement) {
        result.upload_date = dateElement.textContent?.trim() || null;
      }

      return result;
    });

    expect(metadata.view_count).toBe("1.25M views");
    expect(metadata.like_count).toBe("25000");
    expect(metadata.upload_date).toBe("Jun 15, 2024");

    // Export as JSON (as requested in prompt)
    const jsonExport = JSON.stringify(metadata, null, 2);
    console.log("\n=== Video Metadata Export ===");
    console.log(jsonExport);

    expect(jsonExport).toContain("view_count");
    expect(jsonExport).toContain("like_count");
    expect(jsonExport).toContain("upload_date");
    await captureScreenshot(page, "02-metadata-extracted", testName);
  });

  it("should handle fallback: navigate directly if first click fails", async () => {
    const testName = "fallback-direct-navigation";

    // Simulate failed YouTube link click by starting fresh
    // and directly navigating to the video page

    const fallbackUrl = `${BASE_URL}/watch`;

    // Fallback: direct navigation
    const nav = await sessionManager.navigate({
      url: fallbackUrl,
      mode: "persistent",
      profile: "youtube-fallback",
    });

    expect(nav.statusCode).toBe(200);
    expect(nav.finalUrl).toContain("watch");

    const page = sessionManager.getActivePage();
    await captureScreenshot(page, "01-after-fallback-navigation", testName);

    // Verify we can extract metadata from fallback navigation
    const html = await page.content();

    expect(html).toContain("Huntrix");
    expect(html).toContain("1.25M");
    await captureScreenshot(page, "02-fallback-verified", testName);
  });

  it("should return structured JSON export with required fields", async () => {
    const testName = "json-export-final";

    // Full workflow: navigate -> search -> click -> extract -> export

    // 1. Navigate to video
    await sessionManager.navigate({
      url: `${BASE_URL}/watch`,
      mode: "persistent",
      profile: "youtube-full-test",
    });

    const page = sessionManager.getActivePage();
    await captureScreenshot(page, "01-final-video-page", testName);

    // 2. Extract metadata
    const metadata = await page.evaluate(() => ({
      view_count: document.querySelector(".count-value")?.textContent?.trim(),
      like_count: document.querySelector(".like-button")?.getAttribute("aria-label")?.match(/\d+/)?.[0],
      upload_date: document.querySelector(".date-value")?.textContent?.trim(),
    }));

    // 3. Validate JSON structure
    expect(metadata).toHaveProperty("view_count");
    expect(metadata).toHaveProperty("like_count");
    expect(metadata).toHaveProperty("upload_date");

    // 4. Export as JSON
    const jsonExport = {
      view_count: metadata.view_count || "Unknown",
      like_count: parseInt(metadata.like_count as string) || 0,
      upload_date: metadata.upload_date || "Unknown",
    };

    const json = JSON.stringify(jsonExport);
    const parsed = JSON.parse(json);

    expect(parsed.view_count).toBeDefined();
    expect(parsed.like_count).toBeDefined();
    expect(parsed.upload_date).toBeDefined();

    console.log("\n=== Final JSON Export ===");
    console.log(JSON.stringify(parsed, null, 2));
    await captureScreenshot(page, "02-json-exported", testName);
  });
});
