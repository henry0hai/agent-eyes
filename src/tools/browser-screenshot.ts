import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Page } from "playwright";
import type { SessionManager } from "../browser/session-manager.js";
import { waitForPageReady } from "../utils/browser-helpers.js";

const screenshotInputSchema = z.object({
  fullPage: z.boolean().optional().default(false),
  type: z.enum(["png", "jpeg"]).optional().default("png"),
  quality: z.number().int().min(1).max(100).optional(),
  waitForSelector: z.string().optional().describe("CSS selector to wait for before taking screenshot (e.g., 'ytd-watch-metadata' for YouTube)"),
  waitTimeoutMs: z.number().int().min(100).max(30000).optional().default(5000).describe("How long to wait for selector (ms)"),
});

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
