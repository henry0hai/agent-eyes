export type ModelProfile = "deep-seek" | "llama2" | "default" | "gemma4";

export interface ModelTokenBudget {
  name: string;
  contextLimit: number;
  recommendedMaxContent: number;
}

export const MODEL_PROFILES: Record<ModelProfile, ModelTokenBudget> = {
  "deep-seek": {
    name: "DeepSeek (8k context)",
    contextLimit: 8000,
    recommendedMaxContent: 4000,
  },
  "llama2": {
    name: "Llama2 (4k context)",
    contextLimit: 4096,
    recommendedMaxContent: 2000,
  },
  default: {
    name: "Default (16k context)",
    contextLimit: 16000,
    recommendedMaxContent: 8000,
  },
  "gemma4": {
    name: "Gemma 4 (128k context)",
    contextLimit: 131072,
    recommendedMaxContent: 8000,  // conservative for reasoning quality
  },
};

/** Chunk size for page analysis: 8K tokens ≈ 32K chars */
export const ANALYSIS_CHUNK_TOKENS = 8000;
export const ANALYSIS_CHUNK_CHARS = ANALYSIS_CHUNK_TOKENS * 4;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function getModelProfile(name?: string): ModelTokenBudget {
  const key = (name?.toLowerCase() as ModelProfile) ?? "default";
  return MODEL_PROFILES[key] || MODEL_PROFILES.default;
}
