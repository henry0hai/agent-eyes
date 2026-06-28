/// <reference types="node" />

import path from "path";
import { fileURLToPath } from "url";
import { SessionManager } from "../src/browser/session-manager.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function main() {
  const session = new SessionManager();
  const searchUrl = `https://www.google.com/search?q=brevi-grandprix-t2-bre515+specification+net+weight`;
  console.log(`Navigating to ${searchUrl}...`);
  await session.navigate({
    url: searchUrl,
    waitFor: "networkidle",
  });

  console.log("Waiting 5 seconds for dynamic content...");
  await new Promise(r => setTimeout(r, 5000));

  const page = session.getActivePage();
  
  console.log(`Page title: ${await page.title()}`);
  console.log(`Total frames: ${page.frames().length}`);
  for (const [i, frame] of page.frames().entries()) {
    try {
      const text = await frame.innerText("body");
      console.log(`Frame ${i} (${frame.name() || frame.url()}):`);
      console.log(`  contains '8.4' or '8.2'?`, text.toLowerCase().includes("8.4") || text.toLowerCase().includes("8.2"));
      console.log(`  contains 'brevi'?`, text.toLowerCase().includes("brevi"));
    } catch (e: any) {
      console.log(`  Failed to read frame ${i}: ${e.message}`);
    }
  }

  await page.screenshot({ path: path.join(__dirname, "test-search-eval.png") });
  console.log("Screenshot saved!");

  const searchData = await page.evaluate(() => {
    let aiOverview = "";
    let featuredSnippet = "";

    const elements = Array.from(document.querySelectorAll("*"));
    const aiLabels = elements.filter(el => {
      const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").toLowerCase();
      return text.includes("ai overview") && 
             !Array.from(el.children).some(child => (child.textContent ?? "").trim().replace(/\s+/g, " ").toLowerCase().includes("ai overview"));
    });

    const debugAiLabels = aiLabels.map(el => {
      let parent = el.parentElement;
      const parentsList: string[] = [];
      while (parent && parentsList.length < 8) {
        parentsList.push(`${parent.tagName}.${parent.className.split(" ").join(".")}`);
        parent = parent.parentElement;
      }
      return {
        text: el.textContent?.trim().slice(0, 100),
        tagName: el.tagName,
        className: el.className,
        ancestors: parentsList
      };
    });

    // Diagnose selector matches
    const originalGoogleSelector = "div.g a[data-ved], a[data-ved] h3, div.g a";
    const robustGoogleSelector = "div.g a, div.yuRUbf a, div.N54PNb a, div.kb0PBd a, a h3";
    
    const originalMatches = document.querySelectorAll(originalGoogleSelector).length;
    const robustMatches = document.querySelectorAll(robustGoogleSelector).length;

    // Find the actual container of the active AI Overview
    const activeLabelDiagnostics: string[] = [];
    const activeLabel = aiLabels.find(el => (el.textContent ?? "").trim() === "AI Overview");
    if (activeLabel) {
      let current: HTMLElement | null = activeLabel as HTMLElement;
      let depth = 0;
      while (current && depth < 6) {
        activeLabelDiagnostics.push(
          `Depth ${depth}: <${current.tagName} class="${current.className}">, innerText length: ${current.innerText?.length}, snippet: ${current.innerText?.slice(0, 100).replace(/\n/g, " ")}`
        );
        current = current.parentElement as HTMLElement | null;
        depth++;
      }
    }

    const aiOverviewContainers: any[] = [];
    for (const el of aiLabels) {
      // Walk up parents to find the actual content container
      let current = el.parentElement as HTMLElement | null;
      let depth = 0;
      let foundContainer = null;
      const labelLength = ((el as HTMLElement).innerText || "").trim().length;
      
      while (current && depth < 6) {
        const currentLength = (current.innerText || "").trim().length;
        if (currentLength > labelLength + 40) {
          foundContainer = current;
          break;
        }
        current = current.parentElement as HTMLElement | null;
        depth++;
      }
      
      const container = foundContainer || el.closest("div.w7Z57c, div.P7xzyf, div.M84ruz, div.g") || el.parentElement;
      if (container) {
        aiOverviewContainers.push(container);
      }
    }

    // Use innerText to avoid hidden error messages
    for (const container of aiOverviewContainers) {
      const text = (container as HTMLElement).innerText || "";
      if (
        !text.includes("not available") && 
        !text.includes("Can't generate") && 
        !text.includes("Try again later")
      ) {
        aiOverview = text
          .replace(/^(✦\s*)?AI Overview/i, "")
          .trim()
          .replace(/\s+/g, " ");
        break;
      }
    }

    const fsEl = document.querySelector("div.L55CZd, div.yfND5c, [data-attrid='wa-organic-search']") as HTMLElement;
    if (fsEl) {
      featuredSnippet = (fsEl.innerText ?? "").trim().replace(/\s+/g, " ");
    }

    // Find the main search results container to exclude header/footer links
    const searchContainer = document.getElementById("search") || 
                            document.getElementById("rso") || 
                            document.getElementById("links") || 
                            document.getElementById("b_results") || 
                            document.body;

    let anchors = Array.from(searchContainer.querySelectorAll(robustGoogleSelector));
    const rawMatchedCount = anchors.length;

    const results: any[] = [];
    const seen = new Set<string>();
    const debugAnchors: any[] = [];
    let firstAnchorParentList: string[] = [];

    for (const anchor of anchors as HTMLElement[]) {
      if (anchor.tagName !== "A") continue;
      
      const href = anchor.getAttribute("href") ?? "";
      const title = (anchor.textContent ?? "").trim().replace(/\s+/g, " ");
      
      if (firstAnchorParentList.length === 0) {
        let parent = anchor.parentElement;
        while (parent && firstAnchorParentList.length < 5) {
          firstAnchorParentList.push(`${parent.tagName}.${parent.className.split(" ").join(".")}`);
          parent = parent.parentElement;
        }
      }

      debugAnchors.push({ title, href });
      if (!href || !title) continue;

      let absolute = "";
      try {
        absolute = new URL(href, window.location.href).toString();
      } catch {
        continue;
      }

      if (!absolute.startsWith("http")) continue;
      if (absolute.includes("/settings") || absolute.includes("/preferences")) continue;
      if (seen.has(absolute)) continue;
      seen.add(absolute);

      const container = anchor.closest("div.g, div.N54PNb, div.kb0PBd, li.b_algo, article[data-testid='result'], div.nr_w") as HTMLElement;
      let snippet = "";
      if (container) {
        const snippetEl = container.querySelector(
          "div.VwiC3b, span.aCOpbc, div.kb0B2d, div.Og3r5, span.Z237dB, div.b_caption, p"
        ) as HTMLElement;
        if (snippetEl) {
          snippet = (snippetEl.innerText ?? "").trim().replace(/\s+/g, " ");
        } else {
          const containerText = (container.innerText ?? "").trim().replace(/\s+/g, " ");
          snippet = containerText.replace(title, "").trim();
        }
      }

      results.push({ title, url: absolute, snippet: snippet.slice(0, 150) });
    }

    return {
      activeLabelDiagnostics,
      originalMatches,
      robustMatches,
      aiOverviewFound: !!aiOverview,
      aiOverview,
      featuredSnippet,
      rawMatchedCount,
      anchorsCount: anchors.length,
      resultsCount: results.length,
      results: results.slice(0, 5),
      debugAnchors: debugAnchors.slice(0, 20),
      firstAnchorParentList,
      debugAiLabels,
    };
  });

  console.log("Search Data:", JSON.stringify(searchData, null, 2));

  await session.close();
}

main().catch(console.error);
