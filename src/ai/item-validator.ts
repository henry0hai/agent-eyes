/**
 * Item Validator — optional LLM-based item classification.
 *
 * Classifies each extracted item as article | category | nav | meta.
 * Gated behind LLM_VALIDATE_ITEMS=true environment variable.
 *
 * Use case: when a deterministic heuristic misses junk items, the LLM can catch them.
 */

import type { OllamaClient } from "./ollama-client.js";

export interface ValidableItem {
  headline?: string;
  text?: string;
  url?: string;
  index?: number;
}

export interface ItemValidationResult {
  index: number;
  label: "article" | "category" | "nav" | "meta";
  reason: string;
  keep: boolean;
}

export interface ItemValidatorInput {
  items: ValidableItem[];
  goal: string;
  ollama: OllamaClient;
  model: string;
  /** Batch size for LLM calls (if items exceed this, we split into multiple calls). Default 20. */
  batchSize?: number;
}

/**
 * Validate items using the LLM. Returns classification for each item.
 * Skips items that are missing headline and url entirely (too little signal).
 *
 * @param input Items to validate, goal context, Ollama client + model.
 * @returns Array of validation results in input order. Empty array on LLM failure.
 */
export async function validateItemsWithLlm(input: ItemValidatorInput): Promise<ItemValidationResult[]> {
  const { items, goal, ollama, model, batchSize = 20 } = input;

  if (items.length === 0) return [];

  // Filter out items with no real content
  const validatableItems = items
    .map((item, idx) => ({
      ...item,
      index: item.index ?? idx,
    }))
    .filter((item) => (item.headline || item.text) && item.url);

  if (validatableItems.length === 0) return [];

  const results: ItemValidationResult[] = [];

  // Process in batches
  for (let i = 0; i < validatableItems.length; i += batchSize) {
    const batch = validatableItems.slice(i, Math.min(i + batchSize, validatableItems.length));
    const itemTexts = batch
      .map(
        (item, idx) =>
          `${idx + 1}. "${item.headline || item.text || "no headline"}" — URL: ${item.url}`,
      )
      .join("\n");

    const prompt = `User goal: ${goal}

Classify each item below as ONE of:
- "article": a news/blog post, product page, or substantive content (KEEP)
- "category": a section/tag/filter page or collection hub (DROP)
- "nav": navigation link, home, menu item, "more", "all" (DROP)
- "meta": error page, placeholder, "couldn't play", help page (DROP)

Items to classify:
${itemTexts}

For each item, respond with ONLY valid JSON (no markdown, no prose):
{
  "classifications": [
    { "index": 1, "label": "article", "reason": "..." },
    { "index": 2, "label": "category", "reason": "..." },
    ...
  ]
}`;

    try {
      const responseText = await ollama.generate({
        model,
        system:
          "You are a strict content classifier. Classify items as article (content) vs category/nav/meta (junk). JSON only.",
        prompt,
        temperature: 0.0,
        format: "json",
        options: { num_predict: 512 },
      });

      const parsed = JSON.parse(responseText);
      if (Array.isArray(parsed.classifications)) {
        for (const cls of parsed.classifications) {
          const label = cls.label as string;
          if (["article", "category", "nav", "meta"].includes(label)) {
            const origItem = batch[cls.index - 1];
            results.push({
              index: origItem.index,
              label: label as "article" | "category" | "nav" | "meta",
              reason: cls.reason ?? "",
              keep: label === "article",
            });
          }
        }
      }
    } catch (err) {
      console.warn(`⚠️ Item validator batch ${Math.floor(i / batchSize) + 1} failed: ${err}`);
      // On failure, conservatively keep all items
      for (const item of batch) {
        results.push({
          index: item.index,
          label: "article",
          reason: "validator failed; defaulting to keep",
          keep: true,
        });
      }
    }
  }

  // Ensure results match input order and include indices
  return results.sort((a, b) => a.index - b.index);
}
