import { describe, expect, it } from "vitest";
import { optimizeDom } from "../../src/dom/optimize-dom.js";

describe("optimizeDom", () => {
  it("removes scripts/styles/svg/hidden nodes and tags interactive elements", () => {
    const html = `
      <html>
        <head>
          <style>.hidden { display:none; }</style>
          <script>console.log('x')</script>
        </head>
        <body>
          <svg><circle cx="10" cy="10" r="5"></circle></svg>
          <a href="https://example.com">Go</a>
          <button id="save-btn">Save</button>
          <input name="email" type="text" value="abc" />
          <div hidden>secret</div>
          <div style="display:none">hidden2</div>
        </body>
      </html>
    `;

    const result = optimizeDom({
      html,
      format: "simplified-html",
      maxChars: 100000,
    });

    expect(result.content).not.toContain("<script");
    expect(result.content).not.toContain("<style");
    expect(result.content).not.toContain("<svg");
    expect(result.content).not.toContain("secret");
    expect(result.content).toContain("data-agent-id");
    expect(result.content).toContain("[ID: 1]");
    expect(Object.keys(result.interactiveMap).length).toBeGreaterThanOrEqual(3);
  });

  it("truncates output and reports metadata", () => {
    const html = `<html><body><a href='https://example.com'>Hello</a>${"x".repeat(1000)}</body></html>`;
    const result = optimizeDom({
      html,
      format: "simplified-html",
      maxChars: 100,
    });

    expect(result.wasTruncated).toBe(true);
    expect(result.content.length).toBe(100);
    expect(result.approximateTokens).toBeGreaterThan(0);
  });

  it("supports markdown output", () => {
    const html = `<html><body><h1>Title</h1><a href='https://example.com'>Link</a></body></html>`;
    const result = optimizeDom({
      html,
      format: "markdown",
      maxChars: 10000,
    });

    expect(result.format).toBe("markdown");
    expect(result.content).toContain("Title");
    expect(result.content).toContain("Link");
  });
});
