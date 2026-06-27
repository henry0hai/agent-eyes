#!/usr/bin/env node

/**
 * Example MCP Client for Agent Eye
 * 
 * This demonstrates how to use the Agent Eye MCP server to:
 * 1. Navigate to Google
 * 2. Search for "huntrix golden lyrics"
 * 3. Click the first YouTube result
 * 4. Extract video metadata (view count, like count, upload date)
 * 5. Export as JSON
 * 
 * Usage:
 *   node examples/youtube-search-client.js
 * 
 * Requirements:
 *   - Agent Eye MCP server running: npm run dev
 *   - Node.js 22.14.0+
 */

import { spawn } from "child_process";
import * as readline from "readline";

interface ToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

interface ToolResult {
  content: Array<{
    type: string;
    text?: string;
  }>;
  isError?: boolean;
}

/**
 * Simple MCP client that communicates with Agent Eye server via stdio
 */
class AgentEyeClient {
  private process: ReturnType<typeof spawn> | null = null;
  private requestId = 0;
  private pendingRequests = new Map<
    number,
    { resolve: Function; reject: Function }
  >();
  private rl: readline.Interface | null = null;

  async connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        // Start Agent Eye MCP server
        this.process = spawn("npm", ["run", "dev"], {
          cwd: process.cwd(),
          stdio: ["pipe", "pipe", "inherit"],
        });

        if (!this.process.stdout) {
          reject(new Error("Failed to connect to server stdout"));
          return;
        }

        // Set up readline for processing server messages
        this.rl = readline.createInterface({
          input: this.process.stdout,
          crlfDelay: Infinity,
        });

        let initialized = false;

        this.rl.on("line", (line) => {
          try {
            const message = JSON.parse(line);

            // Check for initialization messages
            if (message.jsonrpc === "2.0" && !initialized) {
              if (message.result?.capabilities) {
                initialized = true;
              }
            }

            // Handle responses
            if (message.id !== undefined && this.pendingRequests.has(message.id)) {
              const { resolve } = this.pendingRequests.get(message.id)!;
              this.pendingRequests.delete(message.id);

              if (message.result) {
                resolve(message.result);
              } else if (message.error) {
                resolve({ error: message.error });
              }
            }
          } catch {
            // Ignore parse errors from initialization messages
          }
        });

        // Wait for server to be ready
        setTimeout(() => {
          if (initialized || this.process) {
            resolve();
          } else {
            reject(new Error("Server initialization timeout"));
          }
        }, 2000);
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * Call an MCP tool
   */
  async callTool(toolName: string, args: Record<string, unknown>): Promise<ToolResult | null> {
    if (!this.process?.stdin) {
      throw new Error("Not connected to server");
    }

    const id = ++this.requestId;
    const request = {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: toolName,
        arguments: args,
      },
    };

    return new Promise((resolve, reject) => {
      this.pendingRequests.set(id, { resolve, reject });

      const json = JSON.stringify(request) + "\n";
      this.process!.stdin!.write(json, (error) => {
        if (error) {
          this.pendingRequests.delete(id);
          reject(error);
        }
      });

      // Timeout after 60 seconds
      setTimeout(() => {
        if (this.pendingRequests.has(id)) {
          this.pendingRequests.delete(id);
          reject(new Error(`Tool ${toolName} timed out`));
        }
      }, 60000);
    });
  }

  async close(): Promise<void> {
    return new Promise((resolve) => {
      if (this.rl) {
        this.rl.close();
      }
      if (this.process) {
        this.process.kill();
        this.process.on("exit", () => resolve());
        setTimeout(() => resolve(), 1000);
      } else {
        resolve();
      }
    });
  }
}

/**
 * Example: Search for Huntrix Golden lyrics on YouTube
 */
async function searchYouTubeVideo(): Promise<void> {
  const client = new AgentEyeClient();

  try {
    console.log("🔗 Connecting to Agent Eye MCP server...\n");
    await client.connect();

    console.log("✓ Connected\n");
    console.log("📍 Step 1: Navigate to Google\n");

    // Step 1: Navigate to Google
    const googleNav = await client.callTool("browser_navigate", {
      url: "https://www.google.com",
      mode: "persistent",
      profile: "youtube-search",
    });

    if (!googleNav) {
      throw new Error("Failed to navigate to Google");
    }

    console.log("✓ Navigated to Google\n");

    // Step 2: Search for "huntrix golden lyrics"
    console.log(
      "🔍 Step 2: Search for 'huntrix golden lyrics'\n",
    );

    // Type in search box
    await client.callTool("browser_interact", {
      action: "type",
      target: "input[name='q']",
      value: "huntrix golden lyrics",
    });

    // Press Enter to search
    await client.callTool("browser_interact", {
      action: "press",
      target: "input[name='q']",
      key: "Enter",
    });

    // Wait for results to load
    await new Promise((r) => setTimeout(r, 3000));

    console.log("✓ Search completed\n");

    // Step 3: Get search results and find YouTube link
    console.log(
      "🎥 Step 3: Find first YouTube result\n",
    );

    const resultsContent = await client.callTool("browser_get_content", {
      format: "simplified-html",
      includeInteractiveMap: true,
      maxChars: 20000,
    });

    if (!resultsContent) {
      throw new Error("Failed to get search results");
    }

    console.log("✓ Retrieved search results\n");

    // In a real scenario with proper interactive map, we'd use the IDs
    // For now, we'll try to click directly via CSS selector

    console.log(
      "🖱️  Step 4: Click first YouTube result or navigate directly\n",
    );

    // Try to click YouTube link, with fallback to direct navigation
    let youtubeSuccess = false;

    try {
      await client.callTool("browser_interact", {
        action: "click",
        target: "a[href*='youtube.com']",
      });
      youtubeSuccess = true;
      console.log("✓ Clicked YouTube link\n");
    } catch {
      console.log(
        "⚠️  Click failed, using fallback: direct navigation to YouTube\n",
      );

      // Fallback: navigate directly to YouTube search
      await client.callTool("browser_navigate", {
        url: "https://www.youtube.com/results?search_query=huntrix+golden+lyrics",
        mode: "persistent",
        profile: "youtube-search",
      });

      youtubeSuccess = true;
      console.log("✓ Navigated directly to YouTube\n");
    }

    if (!youtubeSuccess) {
      throw new Error("Failed to access YouTube results");
    }

    // Step 5: Click first video
    console.log("▶️  Step 5: Open first video\n");

    await client.callTool("browser_interact", {
      action: "click",
      target: "a[href*='/watch']",
    });

    await new Promise((r) => setTimeout(r, 2000));

    console.log("✓ Video opened\n");

    // Step 6: Extract metadata
    console.log("📊 Step 6: Extract video metadata\n");

    const videoContent = await client.callTool("browser_get_content", {
      format: "simplified-html",
      maxChars: 15000,
      model: "default",
    });

    if (!videoContent) {
      throw new Error("Failed to get video content");
    }

    // Try to extract metadata via JavaScript evaluation
    const metadata = await client.callTool("browser_evaluate_js", {
      script: `
        ({
          title: document.title,
          views: document.querySelector('[aria-label*="views"]')?.textContent || 
                  document.querySelector('.view-count')?.textContent || 
                  'Not found',
          likes: document.querySelector('[aria-label*="like"]')?.textContent || 
                 document.querySelector('.like-count')?.textContent || 
                 'Not found',
          uploadDate: document.querySelector('.upload-date-short')?.textContent || 
                      document.querySelector('[aria-label*="uploaded"]')?.textContent || 
                      'Not found'
        })
      `,
      restricted: true,
    });

    console.log("✓ Metadata extracted\n");

    // Step 7: Export as JSON
    console.log("💾 Step 7: Export results as JSON\n");

    const results = {
      success: true,
      query: "huntrix golden lyrics",
      url: "https://www.youtube.com/results?search_query=huntrix+golden+lyrics",
      video_metadata: metadata,
      timestamp: new Date().toISOString(),
    };

    console.log("=== VIDEO METADATA ===\n");
    console.log(JSON.stringify(results, null, 2));
    console.log("\n✓ Search completed successfully");

  } catch (error) {
    console.error("\n❌ Error:", error instanceof Error ? error.message : error);
    process.exit(1);
  } finally {
    await client.close();
  }
}

// Run the example
searchYouTubeVideo().catch(console.error);
