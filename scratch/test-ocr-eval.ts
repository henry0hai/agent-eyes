import { chromium } from "playwright";
import * as path from "path";
import * as fs from "fs/promises";
import Tesseract from "tesseract.js";

async function run() {
  const browser = await chromium.launch({ headless: false }); // keep false for debugging
  const page = await browser.newPage();
  
  // Navigate to a sample search result or page
  const query = "Web scraping";
  console.log(`Navigating to Wikipedia for: ${query}`);
  await page.goto(`https://en.wikipedia.org/wiki/Web_scraping`, { waitUntil: "domcontentloaded" });
  
  // Wait a bit for dynamic content
  await new Promise(r => setTimeout(r, 2000));
  
  const screenshotPath = path.join(process.cwd(), "debug-screenshots", "ocr-test.png");
  await fs.mkdir(path.dirname(screenshotPath), { recursive: true });
  
  console.log("Taking screenshot...");
  await page.screenshot({ path: screenshotPath });
  
  console.log("Running OCR with Tesseract...");
  const { data } = await Tesseract.recognize(screenshotPath, 'eng', {
    logger: m => process.stdout.write(`\rOCR Progress: ${(m.progress * 100).toFixed(2)}% `)
  });
  console.log("\n--- OCR Text Output ---");
  console.log("Data keys:", Object.keys(data));
  const { text, blocks } = data;
  console.log(text.substring(0, 500) + (text.length > 500 ? "..." : ""));
  
  const blocksList = blocks || [];
  console.log(`\nFound ${blocksList.length} blocks with bounding boxes.`);
  if (blocksList.length > 0) {
    console.log("Sample block bounds:", blocksList[0].text, blocksList[0].bbox);
  }

  console.log("\nRunning DOM Chunking evaluation...");
  const domChunks = await page.evaluate(() => {
    // Basic DOM chunking: grab text blocks that are visually distinct
    const chunks: any[] = [];
    const elements = document.querySelectorAll("h1, h2, h3, p, div, span, a, li");
    
    for (const el of Array.from(elements)) {
      // Only care about leaf nodes or text-heavy nodes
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

  console.log(`\nExtracted ${domChunks.length} DOM chunks.`);
  if (domChunks.length > 0) {
    console.log("Sample DOM chunk:", domChunks[Math.floor(domChunks.length / 2)]);
  }

  // Cleanup
  await browser.close();
  console.log("\nDone!");
}

run().catch(console.error);
