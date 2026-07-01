import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

export async function callTool(
  client: Client,
  name: string,
  toolArgs: Record<string, unknown> = {},
  timeoutMs?: number
): Promise<string> {
  const options = timeoutMs ? { timeout: timeoutMs } : undefined;
  try {
    const result = await client.callTool({ name, arguments: toolArgs }, undefined, options);
    const textContent = (result as any).content?.find((c: any) => c.type === "text")?.text;
    if ((result as any).isError) {
      return `Error: ${textContent ?? "Unknown tool error"}`;
    }
    return textContent ?? JSON.stringify(result);
  } catch (err: any) {
    const message = err?.message || String(err);
    return `Error: ${name} failed${timeoutMs ? ` after ${timeoutMs}ms` : ""}: ${message}`;
  }
}
