import type { Page } from "playwright";
import { load } from "cheerio";

/**
 * Convert relative URLs (href, src, srcset and lazy-load attributes) in HTML to absolute URLs
 */
export function makeUrlsAbsolute(html: string, baseUrl: string): string {
  if (!baseUrl) return html;
  
  const $ = load(html);

  const resolveUrl = (ref: string | undefined | null): string | undefined => {
    if (!ref) return undefined;
    const trimmed = ref.trim();
    if (!trimmed || trimmed.startsWith("javascript:") || trimmed.startsWith("#")) return undefined;
    if (trimmed.startsWith("data:")) return undefined;
    try {
      return new URL(trimmed, baseUrl).href;
    } catch {
      return undefined;
    }
  };

  const resolveSrcset = (srcset: string): string => {
    return srcset
      .split(",")
      .map((part) => {
        const trimmedPart = part.trim();
        const parts = trimmedPart.split(/\s+/);
        if (parts[0]) {
          const absolute = resolveUrl(parts[0]);
          if (absolute) {
            parts[0] = absolute;
          }
        }
        return parts.join(" ");
      })
      .join(", ");
  };

  // Resolve hrefs
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href");
    const absolute = resolveUrl(href);
    if (absolute) {
      $(el).attr("href", absolute);
    }
  });

  // Resolve srcs
  $("[src]").each((_, el) => {
    const src = $(el).attr("src");
    const absolute = resolveUrl(src);
    if (absolute) {
      $(el).attr("src", absolute);
    }
  });

  // Resolve lazy-load and srcset attributes
  const lazyAttrs = ["data-src", "data-lazy-src", "data-original", "data-srcset", "srcset"];
  for (const attr of lazyAttrs) {
    $(`img[${attr}], [${attr}]`).each((_, el) => {
      const val = $(el).attr(attr);
      if (!val) return;
      
      if (attr === "srcset" || attr === "data-srcset") {
        $(el).attr(attr, resolveSrcset(val));
      } else {
        const absolute = resolveUrl(val);
        if (absolute) {
          $(el).attr(attr, absolute);
        }
      }
    });
  }

  return $.html();
}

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
        await page.waitForLoadState("networkidle", { timeout: waitTimeoutMs });
      } catch {
        // Proceed if timeout (page might already be idle)
      }
    }
  } catch (error) {
    console.warn("Wait for page ready failed:", error instanceof Error ? error.message : String(error));
  }
}
