import { describe, expect, it } from "vitest";
import { extractWithSelectors } from "../../src/ai/page-analyzer.js";

describe("extractWithSelectors", () => {
  it("strips script tags from extracted content", () => {
    const html = `
      <html>
      <body>
        <div class="main-container">
          <h1>Movie Title</h1>
          <p>Description of the movie.</p>
          <script>
            function Quickbooking() {
              var dates = ['20260628', '20260629', '20260630'];
              for (var i = 0; i < dates.length; i++) {
                getSelectDay(obj, dates[i]);
              }
            }
          </script>
          <div class="schedule">
            <span>10:30 AM</span>
            <span>2:00 PM</span>
          </div>
          <script>var tracking = { pageId: 123 };</script>
        </div>
      </body>
      </html>
    `;

    const result = extractWithSelectors(html, ["div.main-container"]);

    // Should contain visible content
    expect(result).toContain("Movie Title");
    expect(result).toContain("Description of the movie");
    expect(result).toContain("10:30 AM");
    expect(result).toContain("2:00 PM");

    // Should NOT contain script content
    expect(result).not.toContain("Quickbooking");
    expect(result).not.toContain("getSelectDay");
    expect(result).not.toContain("20260628");
    expect(result).not.toContain("tracking");
  });

  it("strips style tags from extracted content", () => {
    const html = `
      <html>
      <body>
        <div class="content">
          <style>.hidden { display: none; } .red { color: #ff0000; }</style>
          <p>Visible text</p>
        </div>
      </body>
      </html>
    `;

    const result = extractWithSelectors(html, ["div.content"]);

    expect(result).toContain("Visible text");
    expect(result).not.toContain("display: none");
    expect(result).not.toContain("#ff0000");
  });

  it("returns empty string when no selectors match", () => {
    const html = `<html><body><div class="main">Hello</div></body></html>`;
    const result = extractWithSelectors(html, [".nonexistent"]);
    expect(result).toBe("");
  });

  it("truncates content exceeding maxChars", () => {
    const longText = "A".repeat(1000);
    const html = `<html><body><div class="main">${longText}</div></body></html>`;
    const result = extractWithSelectors(html, ["div.main"], 100);
    expect(result.length).toBeLessThanOrEqual(100);
  });
});
