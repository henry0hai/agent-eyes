/**
 * Pre-flight validation for MCP tool calls coming from the LLM planner.
 *
 * The LLM sometimes emits structurally-empty tool calls like
 * `browser_interact({})` or `browser_navigate({})`. Letting those through to
 * the MCP transport produces a noisy zod error and burns a step without
 * telling the model anything actionable. This helper returns a specific
 * repair hint per tool so the next planning turn can pick a different
 * action (or supply the missing field).
 *
 * Returns `null` when the call is well-formed.
 */
export function validateToolArgs(action: string, args: Record<string, unknown>): string | null {
  const isMissing = (v: unknown) =>
    v === undefined || v === null || (typeof v === "string" && v.trim() === "");
  const hasNoKeys = Object.keys(args).length === 0;

  switch (action) {
    case "browser_navigate": {
      if (hasNoKeys || isMissing(args.url)) {
        return 'Error: browser_navigate requires { url: "https://..." }. You called it with empty arguments. Either provide a real URL string, or pick a different tool (browser_search if you need to discover a URL, browser_analyze_page if you want to inspect the current page).';
      }
      return null;
    }
    case "browser_search": {
      if (hasNoKeys || isMissing(args.query)) {
        return 'Error: browser_search requires { query: "..." }. You called it with empty arguments.';
      }
      return null;
    }
    case "browser_interact": {
      if (hasNoKeys || isMissing(args.action)) {
        return 'Error: browser_interact requires { action: "click"|"type"|"select"|"press"|"hover"|"scroll", target: "<cssSelector or data-agent-id>" }. You called it with empty arguments. To know WHICH selector to use, first call browser_analyze_page and pick an entry from interactives[] (each entry already has cssSelector and a numeric id).';
      }
      const act = String(args.action);
      if (act !== "scroll" && isMissing(args.target)) {
        return `Error: browser_interact action="${act}" requires a "target" selector. Pick one from the latest interactives[] (e.g. {"action":"click","target":"li.card a"} or use a numeric data-agent-id).`;
      }
      if ((act === "type" || act === "select") && isMissing(args.value)) {
        return `Error: browser_interact action="${act}" requires a "value" argument.`;
      }
      if (act === "press" && isMissing(args.key)) {
        return 'Error: browser_interact action="press" requires a "key" argument (e.g. "Enter").';
      }
      return null;
    }
    case "browser_evaluate_js": {
      if (hasNoKeys || isMissing(args.script)) {
        return 'Error: browser_evaluate_js requires { script: "<JavaScript expression>" }. You called it with empty arguments.';
      }
      return null;
    }
    case "browser_extract_section": {
      if (hasNoKeys) {
        return 'Error: browser_extract_section requires { selectors: ["<cssSelector>", ...] }. You called it with empty arguments. Use selectors from the most recent browser_analyze_page contentSelectors output (e.g. [".article-list", "#main-content"]).';
      }
      // Common LLM mistake: passing `section` (string) or `sectionName` instead
      // of `selectors` (array). Detect and give a targeted repair message so
      // the next planning turn fixes the shape instead of repeating it.
      if (!Array.isArray(args.selectors)) {
        const wrongFields = Object.keys(args).filter((k) => k !== "format" && k !== "maxItemsPerSelector" && k !== "maxChars");
        const passed = wrongFields.length > 0 ? JSON.stringify(args[wrongFields[0]]) : "nothing";
        return `Error: browser_extract_section requires "selectors" (an array of CSS selector strings), but you passed ${wrongFields[0] ?? "no selectors field"}=${passed}. Correct shape: { "selectors": [".article-list", "#main-content"] }. Selectors come from the most recent browser_analyze_page contentSelectors output.`;
      }
      if (args.selectors.length === 0) {
        return 'Error: browser_extract_section requires "selectors" to be a non-empty array of CSS selector strings.';
      }
      for (const s of args.selectors) {
        if (typeof s !== "string" || s.trim() === "") {
          return 'Error: browser_extract_section "selectors" must be an array of non-empty CSS selector strings.';
        }
      }
      return null;
    }
    case "complete": {
      // `complete` has a dedicated guard at the executor layer (it checks the
      // `answer` argument + length thresholds). Nothing to add here.
      return null;
    }
    default:
      return null;
  }
}
