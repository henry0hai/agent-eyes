import TurndownService from "turndown";
import { type Cheerio, load } from "cheerio";
import type { Element } from "domhandler";
import type { InteractiveElement, OptimizedContent } from "../types.js";

export interface OptimizeDomInput {
  html: string;
  format: "simplified-html" | "markdown";
  maxChars: number;
  /** Extra selectors to remove (from skill cache — ads, navs, widgets specific to this domain) */
  additionalRemoveSelectors?: string[];
  /** If set, only content matching these selectors is kept (surgical extraction) */
  onlySelectors?: string[];
}

const turndown = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
});

const REMOVED_SELECTORS = [
  "script",
  "style",
  "svg",
  "noscript",
  "template",
  "iframe",
  "canvas",
  ".time-now",
  ".weather-day",
  ".weather-box",
  "footer",
  "[role='contentinfo']",
  ".footer-vne",
  ".vne-footer",
  ".ads",
  ".adv",
  ".ad-container",
  ".banner",
];

const HIDDEN_SELECTORS = [
  "[hidden]",
  "[aria-hidden='true']",
  "input[type='hidden']",
  "[style*='display:none']",
  "[style*='display: none']",
  "[style*='visibility:hidden']",
  "[style*='visibility: hidden']",
];

const INTERACTIVE_SELECTOR = [
  "a[href]",
  "button",
  "input:not([type='hidden'])",
  "select",
  "textarea",
  "[role='button']",
  "[onclick]",
  "[tabindex]",
].join(",");

const ALLOWED_ATTRIBUTES = new Set([
  "href",
  "src",
  "alt",
  "title",
  "value",
  "placeholder",
  "type",
  "name",
  "role",
  "aria-label",
  "data-agent-id",
]);

export function optimizeDom(input: OptimizeDomInput): OptimizedContent {
  const $ = load(input.html);

  // Preserve title and prepend it to body, then strip head, meta, and link elements
  const titleText = $("title").text().trim();
  $("head").remove();
  $("meta").remove();
  $("link").remove();
  if (titleText) {
    $("body").prepend(`<h1 data-agent-eye-title="true">Page Title: ${titleText}</h1>`);
  }

  for (const selector of REMOVED_SELECTORS) {
    $(selector).remove();
  }

  // Apply domain-specific noise selectors from skill cache
  for (const selector of (input.additionalRemoveSelectors ?? [])) {
    try { $(selector).remove(); } catch { /* ignore invalid selectors */ }
  }

  // If onlySelectors set, keep only matching sections (surgical extraction)
  if (input.onlySelectors && input.onlySelectors.length > 0) {
    const kept: string[] = [];
    for (const selector of input.onlySelectors) {
      try {
        $(selector).each((_, el) => {
          kept.push($.html(el));
        });
      } catch { /* ignore invalid selectors */ }
    }
    if (kept.length > 0) {
      $("body").html(kept.join("\n"));
    }
  }

  for (const selector of HIDDEN_SELECTORS) {
    $(selector).remove();
  }

  const interactiveMap: Record<string, InteractiveElement> = {};
  let nextId = 1;

  for (const el of $(INTERACTIVE_SELECTOR).toArray()) {
    if (!("tagName" in el)) {
      continue;
    }

    const node = $(el);
    const existingIdAttr = node.attr("data-agent-id");
    const id = existingIdAttr ? Number(existingIdAttr) : nextId;

    if (existingIdAttr) {
      if (id >= nextId) {
        nextId = id + 1;
      }
    } else {
      node.attr("data-agent-id", String(id));
      nextId += 1;
    }

    const marker = `[ID: ${id}]`;
    const tag = el.tagName;
    if (["a", "button"].includes(tag)) {
      node.prepend(`${marker} `);
    } else {
      node.before(`<span data-agent-eye-marker='${id}'>${marker}</span> `);
    }

    interactiveMap[String(id)] = {
      id,
      tag,
      text: node.text().replace(/\s+/g, " ").trim().slice(0, 120),
      selectorHint: buildSelectorHint(node),
    };
  }

  for (const el of $("*").toArray()) {
    if (!("attribs" in el)) {
      continue;
    }

    const attribs = Object.keys(el.attribs ?? {});
    for (const name of attribs) {
      if (!ALLOWED_ATTRIBUTES.has(name)) {
        $(el).removeAttr(name);
      }
    }
  }

  const simplifiedHtml = $.html();
  const content =
    input.format === "markdown" ? turndown.turndown(simplifiedHtml) : simplifiedHtml;

  const truncated = content.length > input.maxChars ? content.slice(0, input.maxChars) : content;

  return {
    format: input.format,
    content: truncated,
    wasTruncated: truncated.length !== content.length,
    truncatedToChars: input.maxChars,
    approximateTokens: Math.ceil(truncated.length / 4),
    interactiveMap,
  };
}

function buildSelectorHint(node: Cheerio<Element>) {
  const tag = node.prop("tagName")?.toLowerCase() ?? "node";
  const name = node.attr("name");
  const role = node.attr("role");
  const id = node.attr("id");

  if (id) {
    return `${tag}#${id}`;
  }

  if (name) {
    return `${tag}[name='${name}']`;
  }

  if (role) {
    return `${tag}[role='${role}']`;
  }

  return tag;
}
