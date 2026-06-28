import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SessionManager } from "../browser/session-manager.js";
import Tesseract from "tesseract.js";
import { waitForPageReady } from "../utils/browser-helpers.js";

const ocrChunkInputSchema = z.object({
  waitForSelector: z.string().optional().describe("CSS selector to wait for before processing"),
  maxChunks: z.number().int().min(1).max(500).optional().default(100)
    .describe("Max DOM chunks to return (default 100)"),
  region: z.object({
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
  }).optional().describe("Only return chunks within this visual bounding box (viewport coordinates)"),
});

export interface DomChunk {
  tag: string;
  text: string;
  rect: { x: number; y: number; width: number; height: number };
  selector: string;
}

export function registerBrowserOcrChunkTool(server: McpServer, sessionManager: SessionManager) {
  server.registerTool(
    "browser_ocr_chunk",
    {
      title: "OCR and DOM Chunking",
      description:
        "Captures a screenshot, runs OCR to extract visible text, and groups the DOM " +
        "into semantic text blocks (not just leaf nodes). Each block includes text, " +
        "bounding rect, tag, and a best-effort CSS selector. " +
        "Use 'region' to extract only chunks within a visual bounding box. " +
        "Great for reading YouTube metadata, article details, or any SPA content.",
      inputSchema: ocrChunkInputSchema,
    },
    async (args) => {
      try {
        const page = sessionManager.getActivePage();

        // Wait for page dynamic content loading (SPA hydration)
        await waitForPageReady(page, page.url(), args.waitForSelector);

        const imageBuffer = await page.screenshot({ type: "png" });

        // Run OCR
        const { data: { text } } = await Tesseract.recognize(imageBuffer, 'eng');

        // Run semantic DOM chunking — groups contiguous text blocks
        const domChunks: DomChunk[] = await page.evaluate((opts) => {
          const BLOCK_TAGS = new Set([
            "DIV", "SECTION", "ARTICLE", "MAIN", "ASIDE", "HEADER", "FOOTER",
            "NAV", "UL", "OL", "TABLE", "FORM", "DETAILS", "BLOCKQUOTE",
            "FIGURE", "FIGCAPTION", "DL", "DD", "DT",
          ]);

          const helpers = {
            isSemanticLeaf(el: Element): boolean {
              const text = (el as HTMLElement).innerText;
              if (!text || text.trim().length === 0) return false;
              // Skip if text is very long (probably a wrapper, not a content block)
              if (text.trim().length > 800) return false;
              // Check if any direct children are block-level
              for (const child of Array.from(el.children)) {
                if (BLOCK_TAGS.has(child.tagName)) return false;
              }
              return true;
            },
            buildSelector(el: Element): string {
              // Prefer data-agent-id
              const agentId = el.getAttribute("data-agent-id");
              if (agentId) return `[data-agent-id="${agentId}"]`;
              // Prefer id
              if (el.id) return `#${el.id}`;
              // Use tag + class
              const tag = el.tagName.toLowerCase();
              const classes = Array.from(el.classList).slice(0, 2).join(".");
              if (classes) return `${tag}.${classes}`;
              // Custom element tags (like ytd-*) are unique enough
              if (tag.includes("-")) return tag;
              return tag;
            }
          };

          const chunks: Array<{
            tag: string;
            text: string;
            rect: { x: number; y: number; width: number; height: number };
            selector: string;
          }> = [];

          const seen = new Set<Element>();
          const maxChunks = opts.maxChunks;
          const region = opts.region;

          // Walk all elements looking for semantic leaves
          const candidates = [
            // Priority: known semantic containers first
            ...Array.from(document.querySelectorAll(
              "h1, h2, h3, h4, h5, h6, p, li, td, th, label, figcaption, " +
              "button, a, span, time, [role='heading'], [aria-label]"
            )),
            // Then: divs and custom elements that might be semantic leaves
            ...Array.from(document.querySelectorAll(
              "div, section, article, ytd-watch-metadata, " +
              "ytd-video-primary-info-renderer, ytd-video-secondary-info-renderer"
            )),
          ];

          for (const el of candidates) {
            if (chunks.length >= maxChunks) break;

            // Skip if already covered by an ancestor we already captured
            let dominated = false;
            for (const ancestor of seen) {
              if (ancestor.contains(el) && ancestor !== el) {
                dominated = true;
                break;
              }
            }
            if (dominated) continue;

            // Skip if a descendant we already captured covers this
            let dominates = false;
            for (const desc of seen) {
              if (el.contains(desc) && el !== desc) {
                dominates = true;
                break;
              }
            }

            if (!helpers.isSemanticLeaf(el)) continue;

            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;

            // Region filter
            if (region) {
              const rx2 = region.x + region.width;
              const ry2 = region.y + region.height;
              const ex2 = rect.x + rect.width;
              const ey2 = rect.y + rect.height;
              // Check overlap
              if (rect.x >= rx2 || ex2 <= region.x || rect.y >= ry2 || ey2 <= region.y) {
                continue;
              }
            }

            const innerText = ((el as HTMLElement).innerText || "").trim();
            if (innerText.length === 0) continue;

            // If this element dominates previously seen elements, remove them
            if (dominates) {
              // Keep this larger block instead of the smaller fragments
              for (const desc of Array.from(seen)) {
                if (el.contains(desc) && el !== desc) {
                  seen.delete(desc);
                  const idx = chunks.findIndex(c => c.selector === helpers.buildSelector(desc));
                  if (idx !== -1) chunks.splice(idx, 1);
                }
              }
            }

            seen.add(el);
            chunks.push({
              tag: el.tagName.toLowerCase(),
              text: innerText.slice(0, 500),
              rect: {
                x: Math.round(rect.x),
                y: Math.round(rect.y),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
              },
              selector: helpers.buildSelector(el),
            });
          }

          // Sort by vertical position (top to bottom)
          chunks.sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x);

          return chunks;
        }, { maxChunks: args.maxChunks, region: args.region });

        const payload = {
          url: page.url(),
          ocrText: text,
          ocrTextLength: text.length,
          domChunksCount: domChunks.length,
          domChunks,
          region: args.region || null,
        };

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(payload, null, 2),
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
              text: `browser_ocr_chunk failed: ${message}`,
            },
          ],
        };
      }
    },
  );
}
