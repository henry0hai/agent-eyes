import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SessionManager } from "../browser/session-manager.js";
import type { Frame, Page } from "playwright";

const interactInputSchema = z
  .object({
    action: z.enum(["click", "type", "select", "press", "hover", "scroll"]),
    target: z.string().trim().nullable().optional(),
    value: z.string().nullable().optional(),
    key: z.string().nullable().optional(),
    timeoutMs: z.number().int().positive().max(120000).nullable().optional().default(8000),
    waitAfterMs: z.number().int().nonnegative().max(10000).nullable().optional().default(500),
    force: z.boolean().nullable().optional().default(false),
  })
  .superRefine((value, ctx) => {
    const target = value.target ?? undefined;
    const val = value.value ?? undefined;
    const key = value.key ?? undefined;

    if (value.action !== "scroll" && !target) {
      ctx.addIssue({
        code: "custom",
        message: "target is required for non-scroll actions",
        path: ["target"],
      });
    }

    if ((value.action === "type" || value.action === "select") && !val) {
      ctx.addIssue({
        code: "custom",
        message: "value is required for type/select actions",
        path: ["value"],
      });
    }

    if (value.action === "press" && !key) {
      ctx.addIssue({
        code: "custom",
        message: "key is required for press action",
        path: ["key"],
      });
    }
  });

function resolveSelector(target: string): string {
  const numeric = Number(target);
  if (!Number.isNaN(numeric) && Number.isFinite(numeric)) {
    return `[data-agent-id='${numeric}']`;
  }

  let cleaned = target
    .replace(/\\'/g, "'")
    .replace(/\\"/g, '"')
    .replace(/\\/g, "");

  // Normalize hallucinated absolute URLs in href/src attribute selectors back to relative contains matches
  cleaned = cleaned.replace(/\[(href|src)=["']?(https?:\/\/[^\]"']+)["']?\]/gi, (match, attrName, urlStr) => {
    try {
      const parsedUrl = new URL(urlStr);
      const relativePart = parsedUrl.pathname + parsedUrl.search + parsedUrl.hash;
      if (relativePart && relativePart !== "/") {
        return `[${attrName}*='${relativePart}']`;
      }
    } catch {
      // Ignore URL parsing errors
    }
    return match;
  });

  // Translate hallucinated jQuery/Playwright pseudo-classes like :has(text="..."), :contains("..."), :has-text("...") to Playwright's >> text="..."
  cleaned = cleaned.replace(/:has\(text=["']([^"']+)["']\)/gi, ' >> text="$1"');
  cleaned = cleaned.replace(/:has-text\(["']([^"']+)["']\)/gi, ' >> text="$1"');
  cleaned = cleaned.replace(/:contains\(["']([^"']+)["']\)/gi, ' >> text="$1"');
  cleaned = cleaned.replace(/:contains\(([^)]+)\)/gi, ' >> text="$1"');

  // Strip remaining unresolved pseudo-classes to avoid syntax errors
  cleaned = cleaned.replace(/:has\([^)]+\)/g, "");
  cleaned = cleaned.replace(/:contains\([^)]+\)/g, "");
  cleaned = cleaned.replace(/:has-text\([^)]+\)/g, "");

  return cleaned.trim();
}

async function findFrameForSelector(page: Page, selector: string): Promise<Frame | Page> {
  // First, check the main page/frame
  try {
    const el = await page.$(selector);
    if (el) return page;
  } catch {
    // Ignore syntax errors
  }

  // Next, search all child frames
  if (page.frames) {
    for (const frame of page.frames()) {
      if (frame === page.mainFrame()) continue;
      try {
        const el = await frame.$(selector);
        if (el) {
          return frame;
        }
      } catch {
        // Ignore syntax/frame errors
      }
    }
  }

  // Default fallback to page
  return page;
}

async function gatherSelectorHints(
  targetFrame: Frame | Page,
  failedSelector: string,
): Promise<string> {
  try {
    // Extract a keyword from the selector to search for similar elements
    // e.g., ".day[onclick*='20260706']" → look for elements with class "day" or onclick containing the date
    const hints = await targetFrame.evaluate((sel: string) => {
      const results: string[] = [];

      // Try to extract a base class/tag from the failed selector
      const classMatch = sel.match(/\.([a-zA-Z0-9_-]+)/);
      const idMatch = sel.match(/#([a-zA-Z0-9_-]+)/);
      const attrMatch = sel.match(/\[([a-zA-Z-]+)\*?=['"]?([^'"\]]+)['"]?\]/);

      let candidates: Element[] = [];

      if (classMatch) {
        candidates = Array.from(document.querySelectorAll(`.${classMatch[1]}`)).slice(0, 10);
      } else if (idMatch) {
        const el = document.getElementById(idMatch[1]);
        if (el) candidates = [el];
      } else if (attrMatch) {
        candidates = Array.from(document.querySelectorAll(`[${attrMatch[1]}]`)).slice(0, 10);
      }

      // If no candidates from parsing, try broader search
      if (candidates.length === 0) {
        // Look for clickable elements nearby
        candidates = Array.from(document.querySelectorAll('[onclick], [role="button"], button, a')).slice(0, 10);
      }

      for (const el of candidates.slice(0, 5)) {
        const tag = el.tagName.toLowerCase();
        const id = el.id ? `#${el.id}` : '';
        const cls = el.className && typeof el.className === 'string'
          ? '.' + el.className.trim().split(/\s+/).join('.')
          : '';
        const text = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 50);
        const onclick = el.getAttribute('onclick') || '';
        const onclickHint = onclick ? ` onclick="${onclick.slice(0, 60)}"` : '';
        results.push(`  - ${tag}${id}${cls} (text: "${text}"${onclickHint})`);
      }

      return results.join('\n');
    }, failedSelector);

    return hints || '';
  } catch {
    return '';
  }
}

async function performResilientClick(
  targetFrame: Frame | Page,
  selector: string,
  timeoutMs: number,
  forceOption: boolean
): Promise<void> {
  // Pre-flight: fast existence check (~500ms) so wrong selectors don't
  // burn the full 30 s timeout. CGV-style cases (`a[data-date='20260706']`
  // when the real selector is `#cgv20260706`) were costing 30 s × 4 retries
  // = 2 minutes of wasted agent budget per page.
  try {
    const count = await targetFrame.locator(selector).count();
    if (count === 0) {
      const hints = await gatherSelectorHints(targetFrame, selector);
      const hintBlock = hints
        ? `\nNo elements match this selector. Similar elements found on the page:\n${hints}\nPick a selector from interactives[] / the auto-stored "Clickable:" facts in memory — copy it VERBATIM. NEVER translate an id like 'cgv20260706' into '[data-date=...]'. Use '#cgv20260706'.`
        : `\nNo elements match this selector AND no similar clickable elements were found. Call browser_evaluate_js with: return Array.from(document.querySelectorAll('[onclick],[id]')).slice(0,40).map(e=>({tag:e.tagName,id:e.id,cls:e.className,onclick:String(e.getAttribute('onclick')||'').slice(0,80),text:e.textContent.trim().slice(0,40)})) — then click using one of the returned ids as #<id>.`;
      throw new Error(`Selector matched 0 elements (fast-fail in <1s).${hintBlock}`);
    }
  } catch (e: any) {
    // Re-throw our fast-fail; otherwise treat as syntax/locator error and try the normal path
    if (typeof e?.message === "string" && e.message.startsWith("Selector matched 0 elements")) {
      throw e;
    }
    // fall through to normal click path so original Playwright error surfaces
  }

  // Try 1: Standard click
  try {
    await targetFrame.click(selector, { timeout: timeoutMs, force: forceOption });
    return;
  } catch (error: any) {
    const message = error instanceof Error ? error.message : String(error);
    
    // Try 2: JavaScript-based click fallback
    try {
      await targetFrame.$eval(selector, (el) => (el as HTMLElement).click());
      return;
    } catch (jsError: any) {
      // Try 3: Gather diagnostic hints for the model
      const hints = await gatherSelectorHints(targetFrame, selector);
      const hintBlock = hints
        ? `\nHint: Similar elements found on page:\n${hints}\nTry using one of these selectors instead, or use browser_analyze_page to discover the correct selectors.`
        : `\nNo similar elements found. The element may not exist on this page. Try browser_analyze_page to discover available selectors.`;
      throw new Error(`Click failed. Original error: ${message}${hintBlock}`);
    }
  }
}

async function performResilientType(
  targetFrame: Frame | Page,
  selector: string,
  value: string,
  timeoutMs: number
): Promise<void> {
  try {
    await targetFrame.fill(selector, value, { timeout: timeoutMs });
    return;
  } catch (error: any) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      await targetFrame.$eval(
        selector,
        (el, val) => {
          const input = el as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
          input.value = val;
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.dispatchEvent(new Event("change", { bubbles: true }));
        },
        value
      );
      return;
    } catch (jsError: any) {
      throw new Error(`Fill failed. Original error: ${message}. JS fallback error: ${jsError.message}`);
    }
  }
}

async function performResilientSelect(
  targetFrame: Frame | Page,
  selector: string,
  value: string,
  timeoutMs: number
): Promise<void> {
  try {
    await targetFrame.selectOption(selector, value, { timeout: timeoutMs });
    return;
  } catch (error: any) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      await targetFrame.$eval(
        selector,
        (el, val) => {
          const select = el as HTMLSelectElement;
          const options = Array.from(select.options);
          const opt = options.find((o) => o.value === val || o.text === val);
          if (opt) {
            select.value = opt.value;
          } else {
            select.value = val;
          }
          select.dispatchEvent(new Event("change", { bubbles: true }));
          select.dispatchEvent(new Event("input", { bubbles: true }));
        },
        value
      );
      return;
    } catch (jsError: any) {
      throw new Error(`Select failed. Original error: ${message}. JS fallback error: ${jsError.message}`);
    }
  }
}

async function performResilientPress(
  targetFrame: Frame | Page,
  selector: string,
  key: string,
  timeoutMs: number
): Promise<void> {
  try {
    await targetFrame.press(selector, key, { timeout: timeoutMs });
    return;
  } catch (error: any) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      await targetFrame.$eval(
        selector,
        (el, k) => {
          const htmlEl = el as HTMLElement;
          htmlEl.focus();
          const eventOpts = { key: k, bubbles: true, cancelable: true };
          htmlEl.dispatchEvent(new KeyboardEvent("keydown", eventOpts));
          htmlEl.dispatchEvent(new KeyboardEvent("keypress", eventOpts));
          htmlEl.dispatchEvent(new KeyboardEvent("keyup", eventOpts));
        },
        key
      );
      return;
    } catch (jsError: any) {
      throw new Error(`Press failed. Original error: ${message}. JS fallback error: ${jsError.message}`);
    }
  }
}

async function performResilientHover(
  targetFrame: Frame | Page,
  selector: string,
  timeoutMs: number
): Promise<void> {
  try {
    await targetFrame.hover(selector, { timeout: timeoutMs });
    return;
  } catch (error: any) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      await targetFrame.$eval(selector, (el) => {
        const htmlEl = el as HTMLElement;
        const mouseOverEvent = new MouseEvent("mouseover", { bubbles: true, cancelable: true });
        const mouseEnterEvent = new MouseEvent("mouseenter", { bubbles: true, cancelable: true });
        htmlEl.dispatchEvent(mouseOverEvent);
        htmlEl.dispatchEvent(mouseEnterEvent);
      });
      return;
    } catch (jsError: any) {
      throw new Error(`Hover failed. Original error: ${message}. JS fallback error: ${jsError.message}`);
    }
  }
}

export function registerBrowserInteractTool(server: McpServer, sessionManager: SessionManager) {
  server.registerTool(
    "browser_interact",
    {
      title: "Interact With Page",
      description:
        "Perform interaction actions (click/type/select/press/hover/scroll) using CSS selectors or numeric agent IDs.",
      inputSchema: interactInputSchema,
    },
    async (args) => {
      try {
        const page = sessionManager.getActivePage();
        
        // Map nulls from AI models to undefined/defaults
        const targetVal = args.target ?? undefined;
        const valueVal = args.value ?? undefined;
        const keyVal = args.key ?? undefined;
        const timeoutMsVal = args.timeoutMs ?? 30000;
        const waitAfterMsVal = args.waitAfterMs ?? 500;
        const forceVal = args.force ?? false;

        let selector: string | undefined = undefined;
        let targetFrame: Frame | Page = page;

        if (targetVal) {
          if (targetVal.startsWith("http://") || targetVal.startsWith("https://")) {
            throw new Error(`Target "${targetVal}" appears to be a URL, not a CSS selector or agent ID. Did you mean to use "browser_navigate" instead?`);
          }

          const baseSelector = resolveSelector(targetVal);
          const frameWithSelector = await findFrameForSelector(page, baseSelector);
          
          let elementExists = false;
          try {
            const el = await frameWithSelector.$(baseSelector);
            if (el) {
              elementExists = true;
            }
          } catch {
            // Ignore syntax errors
          }

          if (elementExists) {
            selector = baseSelector;
            targetFrame = frameWithSelector;
          } else {
            const escaped = targetVal.replace(/"/g, '\\"');
            const textSelector = `text="${escaped}"`;
            const frameWithText = await findFrameForSelector(page, textSelector);
            
            let textElementExists = false;
            try {
              const el = await frameWithText.$(textSelector);
              if (el) {
                textElementExists = true;
              }
            } catch {
              // Ignore syntax errors
            }

            if (textElementExists) {
              console.log(`Resolved plain target "${targetVal}" to text selector "${textSelector}" in frame ${frameWithText.url()}`);
              selector = textSelector;
              targetFrame = frameWithText;
            } else {
              selector = baseSelector;
              targetFrame = frameWithSelector;
            }
          }
        }

        switch (args.action) {
          case "click":
            if (!selector) throw new Error("target is required for click action");
            await performResilientClick(targetFrame, selector, timeoutMsVal, forceVal);
            break;
          case "type":
            if (!selector) throw new Error("target is required for type action");
            await performResilientType(targetFrame, selector, valueVal ?? "", timeoutMsVal);
            break;
          case "select":
            if (!selector) throw new Error("target is required for select action");
            await performResilientSelect(targetFrame, selector, valueVal ?? "", timeoutMsVal);
            break;
          case "press":
            if (!selector) throw new Error("target is required for press action");
            await performResilientPress(targetFrame, selector, keyVal ?? "Enter", timeoutMsVal);
            break;
          case "hover":
            if (!selector) throw new Error("target is required for hover action");
            await performResilientHover(targetFrame, selector, timeoutMsVal);
            break;
          case "scroll":
            if (selector) {
              await targetFrame.$eval(selector, (el) => {
                el.scrollIntoView({ behavior: "smooth", block: "center" });
              });
            } else {
              await page.evaluate((val) => {
                if (val === "up") {
                  window.scrollBy({ top: -window.innerHeight * 0.8, behavior: "smooth" });
                } else if (val === "top") {
                  window.scrollTo({ top: 0, behavior: "smooth" });
                } else if (val === "bottom") {
                  window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
                } else {
                  window.scrollBy({ top: window.innerHeight * 0.8, behavior: "smooth" });
                }
              }, valueVal);
            }
            break;
          default:
            throw new Error(`Unsupported action: ${args.action}`);
        }

        if (waitAfterMsVal > 0) {
          await page.waitForTimeout(waitAfterMsVal).catch(() => {});
        }

        const payload = {
          action: args.action,
          target: targetVal,
          resolvedSelector: selector,
          currentUrl: page.url(),
          success: true,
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
              text: `browser_interact failed: ${message}`,
            },
          ],
        };
      }
    },
  );
}
