import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http, { type Server } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SessionManager } from "../../src/browser/session-manager.js";
import { registerBrowserNavigateTool } from "../../src/tools/browser-navigate.js";
import { registerBrowserGetContentTool } from "../../src/tools/browser-get-content.js";
import { registerBrowserInteractTool } from "../../src/tools/browser-interact.js";
import { registerBrowserEvaluateJsTool } from "../../src/tools/browser-evaluate-js.js";
import { registerBrowserScreenshotTool } from "../../src/tools/browser-screenshot.js";
import { registerBrowserSearchTool } from "../../src/tools/browser-search.js";
import { registerBrowserExtractSectionTool } from "../../src/tools/browser-extract-section.js";

type GenericToolCallback = ToolCallback<any>;

interface ToolHarness {
  call: (name: string, args: Record<string, unknown>) => Promise<any>;
  close: () => Promise<void>;
}

function createToolHarness(): ToolHarness {
  const handlers = new Map<string, GenericToolCallback>();
  const sessionManager = new SessionManager();

  const server = {
    registerTool: (
      name: string,
      _config: unknown,
      callback: GenericToolCallback,
    ) => {
      handlers.set(name, callback);
      return {};
    },
  } as unknown as McpServer;

  registerBrowserNavigateTool(server, sessionManager);
  registerBrowserGetContentTool(server, sessionManager);
  registerBrowserInteractTool(server, sessionManager);
  registerBrowserEvaluateJsTool(server, sessionManager);
  registerBrowserScreenshotTool(server, sessionManager);
  registerBrowserSearchTool(server, sessionManager);
  registerBrowserExtractSectionTool(server, sessionManager);

  return {
    call: async (name, args) => {
      const cb = handlers.get(name);
      if (!cb) {
        throw new Error(`Tool handler not found: ${name}`);
      }

      return cb(args, {} as never);
    },
    close: async () => {
      await sessionManager.close();
    },
  };
}

function getStructuredContent(result: any) {
  if (result?.isError) {
    throw new Error(result.content?.[0]?.text ?? "Tool call failed");
  }

  return result.structuredContent;
}

function createFixtureHtml() {
  return `
<!doctype html>
<html>
<head><title>Agent Eye Fixture</title></head>
<body>
  <h1>Fixture</h1>
  <input id="name" type="text" value="" />
  <select id="role">
    <option value="viewer">Viewer</option>
    <option value="admin">Admin</option>
  </select>
  <button id="submit">Submit</button>
  <div id="output"></div>
  <div id="dynamic-state">not-ready</div>

  <script>
    const input = document.getElementById('name');
    const role = document.getElementById('role');
    const output = document.getElementById('output');
    const submit = document.getElementById('submit');

    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        output.textContent = 'pressed:' + input.value;
      }
    });

    submit.addEventListener('click', () => {
      output.textContent = 'clicked:' + input.value + ':' + role.value;
    });

    setTimeout(() => {
      const marker = document.createElement('div');
      marker.id = 'delayed-ready';
      marker.textContent = 'ready';
      document.body.appendChild(marker);
      document.getElementById('dynamic-state').textContent = 'ready';
    }, 450);
  </script>
</body>
</html>
`;
}

describe("browser tools integration", () => {
  let server: Server;
  let baseUrl = "";

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");

      if (url.pathname === "/search") {
        const query = url.searchParams.get("q") ?? "";
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`
          <html>
            <body>
              <a href="https://example.com/a">Result A for ${query}</a>
              <a href="https://example.com/b">Result B for ${query}</a>
              <a href="/relative">Relative</a>
            </body>
          </html>
        `);
        return;
      }

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(createFixtureHtml());
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          throw new Error("Failed to get fixture server address");
        }

        baseUrl = `http://127.0.0.1:${address.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }

        resolve();
      });
    });
  });

  it("navigates, interacts, evaluates js, and captures optimized content", async () => {
    const harness = createToolHarness();

    try {
      const navigate = await harness.call("browser_navigate", {
        url: `${baseUrl}/`,
        waitFor: "load",
      });
      const navData = getStructuredContent(navigate);
      expect(navData.finalUrl).toContain(baseUrl);

      await harness.call("browser_interact", {
        action: "type",
        target: "#name",
        value: "Alice",
      });

      await harness.call("browser_interact", {
        action: "press",
        target: "#name",
        key: "Enter",
      });

      const pressEval = await harness.call("browser_evaluate_js", {
        script: "return document.querySelector('#output')?.textContent;",
      });
      expect(getStructuredContent(pressEval).result).toBe("pressed:Alice");

      await harness.call("browser_interact", {
        action: "select",
        target: "#role",
        value: "admin",
      });

      await harness.call("browser_interact", {
        action: "click",
        target: "#submit",
      });

      const clickEval = await harness.call("browser_evaluate_js", {
        script: "return document.querySelector('#output')?.textContent;",
      });
      expect(getStructuredContent(clickEval).result).toBe("clicked:Alice:admin");

      const contentResult = await harness.call("browser_get_content", {
        format: "simplified-html",
        includeInteractiveMap: true,
      });
      const contentData = getStructuredContent(contentResult);
      expect(contentData.content).toContain("data-agent-id");
      expect(Object.keys(contentData.interactiveMap).length).toBeGreaterThan(0);
    } finally {
      await harness.close();
    }
  });

  it("captures screenshot as base64 payload", async () => {
    const harness = createToolHarness();

    try {
      await harness.call("browser_navigate", {
        url: `${baseUrl}/`,
        waitFor: "load",
      });

      const screenshot = await harness.call("browser_screenshot", {
        fullPage: false,
        type: "png",
      });

      const payload = getStructuredContent(screenshot);
      expect(payload.mimeType).toBe("image/png");
      expect(payload.base64.length).toBeGreaterThan(100);
      expect(payload.sizeBytes).toBeGreaterThan(100);
    } finally {
      await harness.close();
    }
  });

  it("waits for dynamic selector before taking screenshot", async () => {
    const harness = createToolHarness();

    try {
      await harness.call("browser_navigate", {
        url: `${baseUrl}/`,
        waitFor: "load",
      });

      const start = Date.now();
      const screenshot = await harness.call("browser_screenshot", {
        fullPage: false,
        type: "png",
        waitForSelector: "#delayed-ready",
        waitTimeoutMs: 3000,
      });
      const elapsedMs = Date.now() - start;

      const payload = getStructuredContent(screenshot);
      expect(payload.mimeType).toBe("image/png");
      expect(payload.base64.length).toBeGreaterThan(100);
      expect(elapsedMs).toBeGreaterThanOrEqual(300);

      const state = await harness.call("browser_evaluate_js", {
        script: "return document.querySelector('#dynamic-state')?.textContent;",
      });
      expect(getStructuredContent(state).result).toBe("ready");
    } finally {
      await harness.close();
    }
  });

  it("searches using local search template and returns top links", async () => {
    const harness = createToolHarness();

    try {
      const search = await harness.call("browser_search", {
        query: "agent eye",
        searchUrlTemplate: `${baseUrl}/search?q={query}`,
        maxResults: 2,
      });

      const payload = getStructuredContent(search);
      expect(payload.resultCount).toBe(2);
      expect(payload.results[0].url).toContain("https://example.com");
    } finally {
      await harness.close();
    }
  }, 30000);

  it("returns selector diagnostics for section extraction", async () => {
    const harness = createToolHarness();

    try {
      await harness.call("browser_navigate", {
        url: `${baseUrl}/`,
        waitFor: "load",
      });

      const extraction = await harness.call("browser_extract_section", {
        selectors: ["#output", ".missing-selector"],
      });
      const payload = getStructuredContent(extraction);

      expect(payload.totalMatchedElements).toBeGreaterThan(0);
      expect(payload.successfulSelectors).toContain("#output");
      expect(payload.failedSelectors).toContain(".missing-selector");
      expect(payload.likelyStaleSelectors).toBe(false);
      expect(Array.isArray(payload.sections)).toBe(true);
    } finally {
      await harness.close();
    }
  });
});
