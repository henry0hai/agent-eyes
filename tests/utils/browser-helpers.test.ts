import { describe, it, expect } from "vitest";
import { makeUrlsAbsolute } from "../../src/utils/browser-helpers.js";

describe("makeUrlsAbsolute", () => {
  const baseUrl = "https://example.com/blog/";

  it("resolves relative hrefs to absolute URLs", () => {
    const html = `
      <div>
        <a id="link1" href="/home">Home</a>
        <a id="link2" href="about.html">About</a>
        <a id="link3" href="https://another.com/news">External</a>
      </div>
    `;

    const result = makeUrlsAbsolute(html, baseUrl);

    expect(result).toContain('id="link1" href="https://example.com/home"');
    expect(result).toContain('id="link2" href="https://example.com/blog/about.html"');
    expect(result).toContain('id="link3" href="https://another.com/news"');
  });

  it("resolves relative srcs to absolute URLs", () => {
    const html = `
      <div>
        <img id="img1" src="/images/logo.png" />
        <img id="img2" src="thumb.jpg" />
        <img id="img3" src="https://images.com/pic.jpg" />
      </div>
    `;

    const result = makeUrlsAbsolute(html, baseUrl);

    expect(result).toContain('id="img1" src="https://example.com/images/logo.png"');
    expect(result).toContain('id="img2" src="https://example.com/blog/thumb.jpg"');
    expect(result).toContain('id="img3" src="https://images.com/pic.jpg"');
  });

  it("resolves srcset and data-srcset attributes", () => {
    const html = `
      <div>
        <img id="srcset1" srcset="/img/small.jpg 480w, medium.jpg 800w, https://external.com/large.jpg 1200w" />
        <img id="srcset2" data-srcset="/img/lazy-small.jpg 1x, lazy-med.jpg 2x" />
      </div>
    `;

    const result = makeUrlsAbsolute(html, baseUrl);

    expect(result).toContain(
      'id="srcset1" srcset="https://example.com/img/small.jpg 480w, https://example.com/blog/medium.jpg 800w, https://external.com/large.jpg 1200w"'
    );
    expect(result).toContain(
      'id="srcset2" data-srcset="https://example.com/img/lazy-small.jpg 1x, https://example.com/blog/lazy-med.jpg 2x"'
    );
  });

  it("resolves lazy-load attributes", () => {
    const html = `
      <div>
        <img id="lazy1" data-src="/images/lazy.png" />
        <img id="lazy2" data-lazy-src="lazy-thumb.jpg" />
        <img id="lazy3" data-original="/original.jpg" />
      </div>
    `;

    const result = makeUrlsAbsolute(html, baseUrl);

    expect(result).toContain('id="lazy1" data-src="https://example.com/images/lazy.png"');
    expect(result).toContain('id="lazy2" data-lazy-src="https://example.com/blog/lazy-thumb.jpg"');
    expect(result).toContain('id="lazy3" data-original="https://example.com/original.jpg"');
  });

  it("resolves protocol-relative URLs", () => {
    const html = `
      <div>
        <a id="link" href="//domain.com/page">Link</a>
        <img id="img" src="//domain.com/image.png" />
      </div>
    `;

    const result = makeUrlsAbsolute(html, baseUrl);

    expect(result).toContain('id="link" href="https://domain.com/page"');
    expect(result).toContain('id="img" src="https://domain.com/image.png"');
  });

  it("leaves javascript:, data:, and hash anchors untouched", () => {
    const html = `
      <div>
        <a id="js" href="javascript:void(0)">JS</a>
        <a id="hash" href="#comments">Hash</a>
        <img id="data" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" />
      </div>
    `;

    const result = makeUrlsAbsolute(html, baseUrl);

    expect(result).toContain('id="js" href="javascript:void(0)"');
    expect(result).toContain('id="hash" href="#comments"');
    expect(result).toContain('id="data" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="');
  });
});
