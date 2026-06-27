import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const inputSchema = z.object({
  goal: z.string(),
  context: z.string().optional(),
  maxSteps: z.number().int().positive().optional(),
  model: z.string().optional(),
});

const server = new McpServer({
  name: "agent-eye-fixture-server",
  version: "1.0.0",
});

server.registerTool(
  "ai_orchestrate_workflow",
  {
    title: "Mock AI Orchestrate Workflow",
    description: "Fixture tool used to validate stdio MCP client connectivity.",
    inputSchema,
  },
  async (args) => {
    const response = {
      success: true,
      steps_executed: 4,
      result: {
        view_count: "1.25M views",
        like_count: "25K likes",
        upload_date: "Jun 15, 2024",
      },
      history: [
        { type: "navigate", params: { url: "https://example.com" } },
        { type: "search", params: { query: args.goal } },
      ],
      error: null,
    };

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(response, null, 2),
        },
      ],
      structuredContent: response,
    };
  },
);

await server.connect(new StdioServerTransport());
