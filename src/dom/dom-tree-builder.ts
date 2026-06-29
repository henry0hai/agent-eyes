import { load, type Cheerio } from "cheerio";
import type { Element } from "domhandler";

export interface SimplifiedNode {
  id?: number;
  tag: string;
  text?: string;
  attributes?: Record<string, string>;
  children?: SimplifiedNode[];
}

const NOISE_SELECTORS = [
  "script", "style", "svg", "noscript", "template", "iframe", "canvas",
  "link", "meta", ".ads", ".adv", ".ad-container", ".banner"
];

const INTERACTIVE_SELECTOR = [
  "a[href]",
  "button",
  "input:not([type='hidden'])",
  "select",
  "textarea",
  "[role='button']",
  "[role='tab']",
  "[role='link']",
  "[onclick]",
  "[tabindex]",
  "[data-date]",
  "[data-day]",
  "[data-time]",
  "[data-action]",
].join(",");

const PRESERVED_ATTRIBUTES = [
  "href", "type", "placeholder", "name", "role", "aria-label", "value", "onclick", "class", "id"
];

function buildSelectorHint(node: Cheerio<any>): string {
  const tag = node.prop("tagName")?.toLowerCase() ?? "";
  const id = node.attr("id");
  if (id) return `${tag}#${id}`;

  const name = node.attr("name");
  if (name) return `${tag}[name='${name}']`;

  const role = node.attr("role");
  if (role) return `${tag}[role='${role}']`;

  const dataDate = node.attr("data-date");
  if (dataDate) return `${tag}[data-date='${dataDate}']`;

  const classes = (node.attr("class") || "").trim().split(/\s+/).filter(Boolean);
  if (classes.length > 0) {
    return `${tag}.${classes.slice(0, 2).join(".")}`;
  }

  return tag;
}

export class DomTree {
  root: SimplifiedNode;
  private idMap: Map<number, SimplifiedNode> = new Map();

  constructor(root: SimplifiedNode) {
    this.root = root;
    this.buildIndex();
  }

  private buildIndex() {
    const queue: SimplifiedNode[] = [this.root];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.id !== undefined) {
        this.idMap.set(current.id, current);
      }
      if (current.children) {
        queue.push(...current.children);
      }
    }
  }

  public findById(id: number): SimplifiedNode | undefined {
    return this.idMap.get(id);
  }

  public dfs(visit: (node: SimplifiedNode) => void) {
    const traverse = (node: SimplifiedNode) => {
      visit(node);
      if (node.children) {
        for (const child of node.children) {
          traverse(child);
        }
      }
    };
    traverse(this.root);
  }

  public bfs(visit: (node: SimplifiedNode) => void) {
    const queue: SimplifiedNode[] = [this.root];
    while (queue.length > 0) {
      const current = queue.shift()!;
      visit(current);
      if (current.children) {
        queue.push(...current.children);
      }
    }
  }

  public toXMLString(): string {
    return serializeTree(this.root, 0);
  }
}

function serializeTree(node: SimplifiedNode, depth = 0): string {
  const indent = "  ".repeat(depth);
  const idStr = node.id !== undefined ? ` agent-id="${node.id}"` : "";
  const attrsStr = node.attributes
    ? " " + Object.entries(node.attributes)
        .filter(([k]) => k !== "selectorHint")
        .map(([k, v]) => `${k}="${v.replace(/"/g, '&quot;')}"`)
        .join(" ")
    : "";
  const textStr = node.text ? ` text="${node.text.replace(/"/g, '&quot;')}"` : "";

  const hasChildren = node.children && node.children.length > 0;
  
  if (hasChildren) {
    let result = `${indent}<${node.tag}${idStr}${attrsStr}${textStr}>\n`;
    result += node.children!.map(child => serializeTree(child, depth + 1)).join("\n");
    result += `\n${indent}</${node.tag}>`;
    return result;
  } else {
    return `${indent}<${node.tag}${idStr}${attrsStr}${textStr} />`;
  }
}

export function buildSimplifiedDomTree(html: string): DomTree {
  const $ = load(html);

  // Clean noise first
  for (const s of NOISE_SELECTORS) {
    try { $(s).remove(); } catch { /* ignore */ }
  }

  // Find max data-agent-id to continue sequential numbering
  let nextId = 1;
  $(INTERACTIVE_SELECTOR).each((_, el) => {
    const $el = $(el);
    const existing = $el.attr("data-agent-id");
    if (existing) {
      const num = Number(existing);
      if (!Number.isNaN(num) && num >= nextId) {
        nextId = num + 1;
      }
    }
  });

  // Assign agent ID to interactive elements that don't have one
  $(INTERACTIVE_SELECTOR).each((_, el) => {
    const $el = $(el);
    if (!$el.attr("data-agent-id")) {
      $el.attr("data-agent-id", String(nextId++));
    }
  });

  const rootElement = $("body").length > 0 ? $("body").get(0) : $.root().get(0);
  if (!rootElement) {
    throw new Error("No root element found in HTML");
  }

  const walk = (el: Element): SimplifiedNode | null => {
    const node = $(el);
    const tag = (el.tagName || "").toLowerCase();
    if (!tag) return null;

    // Skip hidden elements
    const isHidden = node.is("[hidden], [aria-hidden='true'], input[type='hidden']") ||
      (node.attr("style") || "").replace(/\s/g, "").includes("display:none");
    if (isHidden) return null;

    const isInteractive = node.is(INTERACTIVE_SELECTOR);
    const isHeading = /h[1-6]/.test(tag);
    const isStructural = ["main", "article", "section", "form", "ul", "ol", "li"].includes(tag);

    const agentIdAttr = node.attr("data-agent-id");
    const id = agentIdAttr ? Number(agentIdAttr) : undefined;

    const attributes: Record<string, string> = {};
    for (const attr of PRESERVED_ATTRIBUTES) {
      const val = node.attr(attr);
      if (val) {
        attributes[attr] = val;
      }
    }

    // Capture dynamic data attributes
    const attrs = el.attribs || {};
    for (const key of Object.keys(attrs)) {
      if (key.startsWith("data-") && key !== "data-agent-id") {
        attributes[key] = attrs[key];
      }
    }

    if (id !== undefined) {
      attributes["selectorHint"] = buildSelectorHint(node);
    }

    // Interactive elements collapse their child text and do not recurse
    if (isInteractive) {
      const text = node.text().replace(/\s+/g, " ").trim();
      return {
        id,
        tag,
        text: text || undefined,
        attributes: Object.keys(attributes).length > 0 ? attributes : undefined
      };
    }

    // Traverse children
    const children: SimplifiedNode[] = [];
    node.children().each((_, childEl) => {
      if (childEl.type === "tag") {
        const childNode = walk(childEl as Element);
        if (childNode) {
          children.push(childNode);
        }
      }
    });

    let text: string | undefined;
    if (isHeading) {
      text = node.text().replace(/\s+/g, " ").trim();
    }

    // structural, heading, or has meaningful children/content
    if (isStructural || isHeading || children.length > 0 || text) {
      return {
        id,
        tag,
        text: text || undefined,
        attributes: Object.keys(attributes).length > 0 ? attributes : undefined,
        children: children.length > 0 ? children : undefined
      };
    }

    return null;
  };

  const rootNode = walk(rootElement as Element) || { tag: "body" };
  return new DomTree(rootNode);
}
