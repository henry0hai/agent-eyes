import type { Page } from "playwright";

/**
 * Wait for dynamic content to render before taking screenshot or reading DOM.
 * For YouTube videos, waits for metadata; for general pages, waits for networkidle.
 */
export async function waitForPageReady(
  page: Page,
  url: string,
  waitForSelector?: string,
  waitTimeoutMs: number = 5000,
): Promise<void> {
  try {
    try {
      await page.waitForLoadState("domcontentloaded", { timeout: 2000 });
    } catch {
      // Some pages may already be loaded; continue.
    }

    // If explicit selector provided, wait for it
    if (waitForSelector) {
      try {
        await page.waitForSelector(waitForSelector, { timeout: waitTimeoutMs });
        return;
      } catch {
        console.warn(`Selector '${waitForSelector}' not found within ${waitTimeoutMs}ms, proceeding anyway`);
      }
    }

    // Auto-detect YouTube video pages and wait for metadata
    if (url.includes("youtube.com/watch") || url.includes("youtu.be/")) {
      try {
        await Promise.race([
          page.waitForSelector("ytd-watch-metadata", { timeout: Math.min(waitTimeoutMs, 8000) }),
          page.waitForFunction(
            () => {
              const h1 = document.querySelector("h1");
              return h1 && h1.textContent && h1.textContent.trim().length > 5;
            },
            { timeout: Math.min(waitTimeoutMs, 8000) },
          ),
        ]);
      } catch {
        console.warn("YouTube metadata not fully loaded, proceeding anyway");
      }
    } else {
      // For other pages, just let networkidle complete if not already done
      try {
        await page.waitForLoadState("networkidle", { timeout: 1000 });
      } catch {
        // Proceed if timeout (page might already be idle)
      }
    }
  } catch (error) {
    console.warn("Wait for page ready failed:", error instanceof Error ? error.message : String(error));
  }
}
