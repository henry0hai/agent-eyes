import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Page } from "playwright";
import type { SessionManager } from "../browser/session-manager.js";

const screenshotInputSchema = z.object({
  fullPage: z.boolean().optional().default(false),
  type: z.enum(["png", "jpeg"]).optional().default("png"),
  quality: z.number().int().min(1).max(100).optional(),
  waitForSelector: z.string().optional().describe("CSS selector to wait for before taking screenshot (e.g., 'ytd-watch-metadata' for YouTube)"),
  waitTimeoutMs: z.number().int().min(100).max(30000).optional().default(5000).describe("How long to wait for selector (ms)"),
});

/**
 * Wait for dynamic content to render before taking screenshot.
 * For YouTube videos, waits for metadata; for general pages, waits for networkidle.
 */
async function waitForPageReady(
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
    if (url.includes("youtube.com/watch")) {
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
        console.warn("YouTube metadata not fully loaded, taking screenshot anyway");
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

export function registerBrowserScreenshotTool(server: McpServer, sessionManager: SessionManager) {
  server.registerTool(
    "browser_screenshot",
    {
      title: "Capture Screenshot",
      description: "Capture current viewport as base64 image. Automatically waits for YouTube videos to load metadata.",
      inputSchema: screenshotInputSchema,
    },
    async (args) => {
      try {
        const page = sessionManager.getActivePage();
        
        // Wait for page content to be ready before screenshotting
        await waitForPageReady(page, page.url(), args.waitForSelector, args.waitTimeoutMs);
        
        // Force load lazy-loaded images by swapping data-src attributes
        try {
          await page.evaluate(() => {
            document.querySelectorAll('img').forEach(img => {
              const realSrc = img.getAttribute('data-src') || img.getAttribute('data-original') || img.getAttribute('data-lazy-src') || img.getAttribute('data-srcset');
              if (realSrc) {
                img.src = realSrc;
                img.removeAttribute('data-src');
                img.removeAttribute('data-original');
                img.removeAttribute('data-lazy-src');
                img.removeAttribute('data-srcset');
              }
              // Force visibility of lazy loaded images
              if (img.style.opacity === '0' || window.getComputedStyle(img).opacity === '0') {
                img.style.opacity = '1';
              }
            });
          });
          // Give browser a short window to download and paint the images
          await page.waitForTimeout(500);
        } catch (e) {
          // Ignore errors
        }
        
        const imageBuffer = await page.screenshot({
          fullPage: args.fullPage,
          type: args.type,
          quality: args.type === "jpeg" ? args.quality ?? 80 : undefined,
        });

        const payload = {
          type: args.type,
          mimeType: args.type === "jpeg" ? "image/jpeg" : "image/png",
          fullPage: args.fullPage,
          sizeBytes: imageBuffer.byteLength,
          base64: imageBuffer.toString("base64"),
          url: page.url(),
        };

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ...payload,
                  base64: `[omitted ${payload.base64.length} chars]`,
                },
                null,
                2,
              ),
            },
            {
              type: "image",
              mimeType: payload.mimeType,
              data: payload.base64,
            },
          ],
          structuredContent: payload,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `browser_screenshot failed: ${message}`,
            },
          ],
        };
      }
    },
  );
}
