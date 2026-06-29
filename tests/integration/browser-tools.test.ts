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
import { registerBrowserGetNetworkLogsTool } from "../../src/tools/browser-get-network-logs.js";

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
  registerBrowserGetNetworkLogsTool(server, sessionManager);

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
  
  <div id="hover-target" style="width: 100px; height: 30px; background: #eee;">Hover Me</div>

  <div style="position: relative; width: 200px; height: 50px; margin-top: 10px;">
    <button id="covered-btn" style="width: 100%; height: 100%;">Covered Button</button>
    <div id="overlay" style="position: absolute; top: 0; left: 0; width: 100%; height: 100%; background: rgba(255, 0, 0, 0.5);"></div>
  </div>
  <div id="covered-output">not-clicked</div>
  <div class="day" onclick="getSelectDay(this, '20260713')" id="day-tab">Day 13</div>

  <iframe id="iframe-test" srcdoc="
    &lt;html&gt;
      &lt;body&gt;
        &lt;button id='iframe-btn'&gt;Iframe Button&lt;/button&gt;
        &lt;div id='iframe-output'&gt;not-clicked&lt;/div&gt;
        &lt;script&gt;
          document.getElementById('iframe-btn').addEventListener('click', () => {
            document.getElementById('iframe-output').textContent = 'iframe-clicked';
          });
        &lt;/script&gt;
      &lt;/body&gt;
    &lt;/html&gt;
  "></iframe>

  <button id="fetch-btn">Fetch Data</button>

  <div style="height: 2000px;">Spacer</div>
  <div id="scroll-target">Scroll to Me</div>

  <script>
    const input = document.getElementById('name');
    const role = document.getElementById('role');
    const output = document.getElementById('output');
    const submit = document.getElementById('submit');
    const hoverTarget = document.getElementById('hover-target');
    const coveredBtn = document.getElementById('covered-btn');
    const coveredOutput = document.getElementById('covered-output');
    const fetchBtn = document.getElementById('fetch-btn');

    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        output.textContent = 'pressed:' + input.value;
      }
    });

    submit.addEventListener('click', () => {
      output.textContent = 'clicked:' + input.value + ':' + role.value;
    });

    hoverTarget.addEventListener('mouseenter', () => {
      output.textContent = 'hovered';
    });

    coveredBtn.addEventListener('click', () => {
      coveredOutput.textContent = 'fallback-clicked';
    });

    fetchBtn.addEventListener('click', () => {
      fetch('/api/data');
    });

    document.getElementById('day-tab').addEventListener('click', () => {
      output.textContent = 'day-clicked';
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

      if (url.pathname === "/api/data") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: "hello" }));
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

  it("interacts with elements inside an iframe", async () => {
    const harness = createToolHarness();

    try {
      await harness.call("browser_navigate", {
        url: `${baseUrl}/`,
        waitFor: "load",
      });

      // Verify initial state inside the iframe
      const initialFrameVal = await harness.call("browser_evaluate_js", {
        script: "return document.getElementById('iframe-test').contentWindow.document.getElementById('iframe-output').textContent;",
      });
      expect(getStructuredContent(initialFrameVal).result).toBe("not-clicked");

      // Click the button inside the iframe using the same browser_interact tool call
      await harness.call("browser_interact", {
        action: "click",
        target: "#iframe-btn",
      });

      // Verify that the action succeeded and updated the state inside the iframe
      const updatedFrameVal = await harness.call("browser_evaluate_js", {
        script: "return document.getElementById('iframe-test').contentWindow.document.getElementById('iframe-output').textContent;",
      });
      expect(getStructuredContent(updatedFrameVal).result).toBe("iframe-clicked");
    } finally {
      await harness.close();
    }
  });

  it("performs hover and scroll actions", async () => {
    const harness = createToolHarness();

    try {
      await harness.call("browser_navigate", {
        url: `${baseUrl}/`,
        waitFor: "load",
      });

      // Test hover
      await harness.call("browser_interact", {
        action: "hover",
        target: "#hover-target",
      });

      const hoverResult = await harness.call("browser_evaluate_js", {
        script: "return document.querySelector('#output')?.textContent;",
      });
      expect(getStructuredContent(hoverResult).result).toBe("hovered");

      // Test scroll to element
      const scrollResult = await harness.call("browser_interact", {
        action: "scroll",
        target: "#scroll-target",
      });
      expect(getStructuredContent(scrollResult).success).toBe(true);

      // Test page scroll down
      const pageScrollDown = await harness.call("browser_interact", {
        action: "scroll",
        value: "down",
      });
      expect(getStructuredContent(pageScrollDown).success).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it("resiliently clicks covered buttons using JS fallback", async () => {
    const harness = createToolHarness();

    try {
      await harness.call("browser_navigate", {
        url: `${baseUrl}/`,
        waitFor: "load",
      });

      // Verify initial state
      const initialVal = await harness.call("browser_evaluate_js", {
        script: "return document.getElementById('covered-output').textContent;",
      });
      expect(getStructuredContent(initialVal).result).toBe("not-clicked");

      // Interact with the covered button. Regular Playwright click should fail
      // because it's covered by the red overlay.
      // However, our resilient Click fallback should try forced click then JS click,
      // which will succeed.
      const interactResult = await harness.call("browser_interact", {
        action: "click",
        target: "#covered-btn",
        timeoutMs: 1500, // Short timeout to trigger fallback quickly
      });
      expect(getStructuredContent(interactResult).success).toBe(true);

      // Verify it was clicked
      const updatedVal = await harness.call("browser_evaluate_js", {
        script: "return document.getElementById('covered-output').textContent;",
      });
      expect(getStructuredContent(updatedVal).result).toBe("fallback-clicked");
    } finally {
      await harness.close();
    }
  });

  it("captures and retrieves network logs for API requests", async () => {
    const harness = createToolHarness();

    try {
      await harness.call("browser_navigate", {
        url: `${baseUrl}/`,
        waitFor: "load",
      });

      // Verify no API logs initially
      const initialLogsResult = await harness.call("browser_get_network_logs", {
        filterType: "api",
      });
      const initialLogs = getStructuredContent(initialLogsResult).logs;
      expect(initialLogs.length).toBe(0);

      // Trigger the AJAX fetch request by clicking the Fetch Data button
      await harness.call("browser_interact", {
        action: "click",
        target: "#fetch-btn",
        waitAfterMs: 300, // wait a bit for fetch to execute
      });

      // Retrieve network logs
      const logsResult = await harness.call("browser_get_network_logs", {
        filterType: "api",
      });
      const logs = getStructuredContent(logsResult).logs;

      // Check that the request to /api/data was captured
      expect(logs.length).toBeGreaterThanOrEqual(1);
      const apiLog = logs.find((l: any) => l.url.includes("/api/data"));
      expect(apiLog).toBeDefined();
      expect(apiLog?.method).toBe("GET");
      expect(apiLog?.status).toBe(200);
      expect(apiLog?.resourceType).toBe("fetch");
      expect(apiLog?.contentType).toContain("application/json");
    } finally {
      await harness.close();
    }
  });

  it("sanitizes selectors with escaped quotes and backslashes in browser_interact", async () => {
    const harness = createToolHarness();

    try {
      await harness.call("browser_navigate", {
        url: `${baseUrl}/`,
        waitFor: "load",
      });

      // Click the day-tab using a double-escaped selector matching typical LLM patterns
      const result = await harness.call("browser_interact", {
        action: "click",
        target: ".day[onclick*=\\'20260713\\']",
      });
      expect(getStructuredContent(result).success).toBe(true);

      // Verify the element was successfully clicked and output changed
      const outputVal = await harness.call("browser_evaluate_js", {
        script: "return document.getElementById('output').textContent;",
      });
      expect(getStructuredContent(outputVal).result).toBe("day-clicked");
    } finally {
      await harness.close();
    }
  });

  it("supports top-level await in browser_evaluate_js scripts", async () => {
    const harness = createToolHarness();
    try {
      await harness.call("browser_navigate", {
        url: `data:text/html,<html><body><div id="target">hello</div></body></html>`,
      });

      // Use top-level await with a promise that resolves after a short delay
      const result = await harness.call("browser_evaluate_js", {
        script: `
          const delay = ms => new Promise(r => setTimeout(r, ms));
          await delay(100);
          const text = document.getElementById('target').textContent;
          return 'awaited-' + text;
        `,
      });
      expect(getStructuredContent(result).result).toBe("awaited-hello");
    } finally {
      await harness.close();
    }
  });

  it("provides diagnostic hints when click fails on a non-existent selector", async () => {
    const harness = createToolHarness();
    try {
      await harness.call("browser_navigate", {
        url: `data:text/html,<html><body>
          <li id="cgv20260706" class="day cgv-onlyone" onclick="getscheduledate('20260706',this)">07Mon06</li>
          <li id="cgv20260707" class="day cgv-onlyone" onclick="getscheduledate('20260707',this)">07Tue07</li>
        </body></html>`,
      });

      // Try to click a selector that doesn't exist — should get hints
      const result = await harness.call("browser_interact", {
        action: "click",
        target: ".day[onclick*='20260713']", // this date doesn't exist in the DOM
        timeoutMs: 2000, // short timeout so we don't wait 30s
      });
      // The result should be an error with diagnostic hints
      expect(result.isError).toBe(true);
      const errorText = result.content[0].text;
      expect(errorText).toMatch(/Click failed|Selector matched 0 elements/);
      expect(errorText).toMatch(/Hint|Similar elements/);
      // Should find existing .day elements as similar matches
      expect(errorText).toContain("day");
    } finally {
      await harness.close();
    }
  });
});
