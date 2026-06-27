import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SessionManager } from "../browser/session-manager.js";
import Tesseract from "tesseract.js";

const ocrChunkInputSchema = z.object({
  waitForSelector: z.string().optional().describe("CSS selector to wait for before processing"),
});

export function registerBrowserOcrChunkTool(server: McpServer, sessionManager: SessionManager) {
  server.registerTool(
    "browser_ocr_chunk",
    {
      title: "OCR and DOM Chunking",
      description: "Captures a screenshot, runs OCR to extract text, and chunks the DOM. Returns structured text and chunks to find elements visually.",
      inputSchema: ocrChunkInputSchema,
    },
    async (args) => {
      try {
        const page = sessionManager.getActivePage();
        
        if (args.waitForSelector) {
          try {
            await page.waitForSelector(args.waitForSelector, { timeout: 3000 });
          } catch {
            console.warn(`Selector '${args.waitForSelector}' not found, proceeding anyway`);
          }
        } else {
          try {
            await page.waitForLoadState("networkidle", { timeout: 1000 });
          } catch {}
        }
        
        const imageBuffer = await page.screenshot({ type: "png" });
        
        // Run OCR
        const { data: { text, tsv } } = await Tesseract.recognize(imageBuffer, 'eng');
        
        // Run DOM Chunking
        const domChunks = await page.evaluate(() => {
          const chunks: any[] = [];
          const elements = document.querySelectorAll("h1, h2, h3, p, div, span, a, li, button, input");
          
          for (const el of Array.from(elements)) {
            if (el.children.length === 0 && (el.textContent || "").trim().length > 0) {
              const rect = el.getBoundingClientRect();
              if (rect.width > 0 && rect.height > 0) {
                chunks.push({
                  tag: el.tagName.toLowerCase(),
                  text: (el.textContent || "").trim(),
                  rect: {
                    x: Math.round(rect.x),
                    y: Math.round(rect.y),
                    width: Math.round(rect.width),
                    height: Math.round(rect.height)
                  }
                });
              }
            }
          }
          return chunks;
        });

        const payload = {
          ocrText: text,
          ocrTsvLines: tsv ? tsv.split('\n').length : 0,
          domChunksCount: domChunks.length,
          domChunks: domChunks,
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
