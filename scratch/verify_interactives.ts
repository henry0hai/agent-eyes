import { load } from "cheerio";
import * as fs from "fs";

const html = fs.readFileSync("cgv_site.html", "utf-8");
const $ = load(html);
for (const tag of ["script", "style", "noscript", "template"]) {
  try { $(tag).remove(); } catch { /* ignore */ }
}

const INTERACTIVE_SELECTOR = [
  "[onclick]",
  "a[href]",
  "button",
  "input",
  "select",
  "textarea",
  "[role=button]",
  "[role=tab]",
  "[role=link]",
  "[tabindex]",
  "[data-date]",
].join(",");

const elements = $("body").find(INTERACTIVE_SELECTOR).toArray();
let count = 0;
for (const el of elements) {
  const $el = $(el);
  const id = $el.attr("id")?.trim() || undefined;
  const tag = ((el as any).tagName || (el as any).name || "").toLowerCase();
  
  const rawHref = $el.attr("href");
  const rawOnclick = $el.attr("onclick");
  const text = $el.text().replace(/\s+/g, " ").trim().slice(0, 80) || undefined;
  
  if (!id && !rawOnclick && !rawHref && !text) continue;
  count++;
  if (id === "cgv20260630") {
    console.log(`Found cgv20260630 at index ${count}`);
    break;
  }
}
console.log(`Total checked: ${count}`);
