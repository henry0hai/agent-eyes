/**
 * browser_extract_structured - MCP tool for LLM-based structured DOM extraction.
 *
 * Extracts structured data from the current page using field templates and LLM analysis.
 * Supports single-record (one value per field) and list-mode (multiple records).
 *
 * Examples:
 *   - Extract movie showtimes: {template: "showtime"}
 *   - Extract news articles: {template: "news_article", maxItems: 10}
 *   - Custom fields: {template: "showtime", fields: [{key: "customField", description: "..."}]}
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  ExtractionTemplateName,
  resolveTemplate
} from "../ai/extraction-templates.js";
import { OllamaClient } from "../ai/ollama-client.js";
import type { SessionManager } from "../browser/session-manager.js";
import {
  ExtractionField,
  LlmGenerateClient,
  extractFieldsFromDomWithLlm,
  runConsensusExtraction,
} from "../dom/llm-dom-extractor.js";

/**
 * Input schema for the tool.
 */
const browserExtractStructuredInputSchema = z.object({
  /** Template name (showtime, news_article, product, search_result, generic) */
  template: z.enum(["showtime", "news_article", "product", "search_result", "generic"]).optional().default("generic"),
  /** Custom extraction fields (overrides template) */
  fields: z.array(z.object({
    key: z.string(),
    description: z.string(),
  })).optional(),
  /** CSS selector to scope extraction to a specific DOM area (optional) */
  scopeSelector: z.string().optional(),
  /** Maximum number of records to extract (for list mode; default 1) */
  maxItems: z.number().int().min(1).max(100).optional().default(1),
  /** Use consensus extraction (3 runs + voting; slower but more reliable) */
  consensus: z.boolean().optional().default(false),
  /** Ollama model name */
  model: z.string().optional().default(process.env.OLLAMA_MODEL || "gemma4:e4b-it-q4_K_M"),
});

/**
 * A single extracted record (one set of field values).
 */
interface StructuredRecord {
  [fieldKey: string]: string | undefined;
}

/**
 * Result from browser_extract_structured.
 */
interface StructuredExtractionToolResult {
  url: string;
  template: ExtractionTemplateName;
  mode: "single" | "list";
  items: StructuredRecord[];
  totalCandidates: number;
  averageConfidence: number;
  extractionDurationMs: number;
  restricted: boolean;
}

/**
 * Adapter for the LLM client interface expected by llm-dom-extractor.
 */
class OllamaLlmAdapter implements LlmGenerateClient {
  constructor(private ollamaClient: OllamaClient) { }

  async generate(options: {
    model: string;
    prompt: string;
    system?: string;
    temperature?: number;
  }): Promise<string> {
    const result = await this.ollamaClient.generate({
      model: options.model,
      prompt: options.prompt,
      system: options.system,
      temperature: options.temperature,
    });
    // OllamaClient.generate() returns a string directly
    return result || "";
  }
}

/**
 * Attempt to extract multiple records from the DOM by:
 * 1. Running the standard extractor (single pass)
 * 2. Grouping candidates by evidence proximity
 * 3. Emitting an array of records
 *
 * This is a simplified approach: groups candidates by chunks and builds records.
 * For complex pages, a second LLM pass could be added to reconcile groupings.
 */
async function extractMultipleRecords(
  html: string,
  url: string,
  fields: ExtractionField[],
  client: LlmGenerateClient,
  model: string,
  maxItems: number,
): Promise<{ records: StructuredRecord[]; candidates: number }> {
  // Run single-pass extraction to get all candidates
  const result = await extractFieldsFromDomWithLlm({
    html,
    url,
    model,
    fields,
    client,
    maxChunks: 12, // Increase chunks for list mode to capture more records
  });

  // Group candidates by chunkId to form candidate records
  const recordsByChunk: Record<string, Map<string, string>> = {};

  for (const candidate of result.candidates) {
    if (!recordsByChunk[candidate.chunkId]) {
      recordsByChunk[candidate.chunkId] = new Map();
    }
    // For each chunk, keep the highest-confidence value per field
    const existing = recordsByChunk[candidate.chunkId].get(candidate.field);
    if (
      !existing ||
      candidate.confidence > (result.candidates.find((c) => c.field === candidate.field && c.value === existing)?.confidence || 0)
    ) {
      recordsByChunk[candidate.chunkId].set(candidate.field, candidate.value);
    }
  }

  // Convert chunk-based records to final records
  const records: StructuredRecord[] = [];
  for (const [, fieldMap] of Object.entries(recordsByChunk)) {
    if (records.length >= maxItems) {
      break;
    }

    const record: StructuredRecord = {};
    let hasRelevantData = false;

    for (const field of fields) {
      const value = fieldMap.get(field.key) || "unknown";
      record[field.key] = value;
      if (value !== "unknown") {
        hasRelevantData = true;
      }
    }

    // Only include records that have at least one non-unknown field
    if (hasRelevantData) {
      records.push(record);
    }
  }

  return {
    records,
    candidates: result.candidates.length,
  };
}

export function registerBrowserExtractStructuredTool(
  server: McpServer,
  sessionManager: SessionManager,
) {
  server.registerTool(
    "browser_extract_structured",
    {
      title: "Extract Structured Data",
      description:
        "Extract structured data from the current page using LLM-based DOM analysis. " +
        "Supports templates (showtime, news_article, product, search_result, generic) and custom fields. " +
        "Returns one or more structured records with field values.",
      inputSchema: browserExtractStructuredInputSchema,
    },
    async (args: any) => {
      try {
        const result = await handleBrowserExtractStructured(args, sessionManager);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `browser_extract_structured failed: ${message}`,
            },
          ],
        };
      }
    },
  );
}

/**
 * Handler for browser_extract_structured tool.
 */
export async function handleBrowserExtractStructured(
  input: any,
  sessionManager: SessionManager,
): Promise<StructuredExtractionToolResult> {
  const startTime = Date.now();

  // Get current page
  const page = sessionManager.getActivePage();
  if (!page) {
    throw new Error("No page loaded. Use browser_navigate first.");
  }

  const currentUrl = page.url();

  // Resolve template
  const templateName = (input.template || "generic") as ExtractionTemplateName;
  const fields = resolveTemplate(templateName, input.fields);

  // Get HTML (scoped or full)
  let html = "";
  if (input.scopeSelector) {
    html = await page.evaluate((selector: string) => {
      const elem = document.querySelector(selector);
      return elem ? elem.outerHTML : "";
    }, input.scopeSelector);

    if (!html) {
      console.warn(
        `[browser_extract_structured] scopeSelector "${input.scopeSelector}" did not match any elements.`,
      );
    }
  }

  if (!html) {
    html = await page.content();
  }

  // Get LLM client
  const ollamaClient = new OllamaClient();
  const llmClient = new OllamaLlmAdapter(ollamaClient);

  // Determine mode based on maxItems
  const maxItems = input.maxItems ?? 1;
  const mode = maxItems > 1 ? "list" : "single";

  // Run extraction
  let items: StructuredRecord[];
  let totalCandidates: number;

  try {
    if (mode === "single") {
      // Single-record mode: use reconciliation
      // NOTE: Large pages (>50KB) with consensus mode exceed 60s MCP timeout.
      // Default to single-pass extraction for speed; disable consensus by default.
      const useConsensus = input.consensus === true && html.length < 30000;

      if (useConsensus) {
        console.log(`[browser_extract_structured] Using consensus extraction on ${html.length} byte page`);
      } else if (input.consensus === true) {
        console.log(`[browser_extract_structured] Skipping consensus on large page (${html.length} bytes > 30KB limit to avoid MCP timeout)`);
      }

      const result = useConsensus
        ? await runConsensusExtraction({
          html,
          url: currentUrl,
          model: input.model || "gemma4:e4b",
          fields,
          client: llmClient,
          maxChunks: 5, // Reduce chunks to speed up extraction
        })
        : await extractFieldsFromDomWithLlm({
          html,
          url: currentUrl,
          model: input.model || "gemma4:e4b",
          fields,
          client: llmClient,
          maxChunks: 5, // Reduce chunks: fewer LLM calls = faster extraction
          chunkSizeChars: 6000, // Larger chunks to cover more content per LLM call
        });

      items = [result.values as StructuredRecord];
      totalCandidates = result.candidates.length;
    } else {
      // Multi-record mode: extract and group by chunk
      // For list mode, never use consensus to keep speed reasonable
      const { records, candidates } = await extractMultipleRecords(
        html,
        currentUrl,
        fields,
        llmClient,
        input.model || "gemma4:e4b",
        maxItems,
      );

      items = records;
      totalCandidates = candidates;
    }
  } catch (error) {
    const timeElapsed = Date.now() - startTime;
    console.error(`[browser_extract_structured] Extraction failed after ${timeElapsed}ms: ${error instanceof Error ? error.message : String(error)}`);
    throw new Error(`Extraction failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  // Compute average confidence from candidates if available
  const averageConfidence = totalCandidates > 0 ? 0.7 : 0; // Placeholder; enhanced later

  const durationMs = Date.now() - startTime;

  return {
    url: currentUrl,
    template: templateName,
    mode,
    items,
    totalCandidates,
    averageConfidence,
    extractionDurationMs: durationMs,
    restricted: false,
  };
}
