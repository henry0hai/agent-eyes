/**
 * Ollama client for local LLM inference
 * Connects to local ollama instance (default: http://localhost:11434)
 */

export interface OllamaGenerateOptions {
  model: string;
  prompt: string;
  system?: string;
  stream?: boolean;
  temperature?: number;
  top_k?: number;
  top_p?: number;
  format?: "json";
}

export interface OllamaGenerateResponse {
  model: string;
  response: string;
  done: boolean;
  context?: number[];
  total_duration?: number;
  load_duration?: number;
  prompt_eval_count?: number;
  prompt_eval_duration?: number;
  eval_count?: number;
  eval_duration?: number;
}

export class OllamaClient {
  private baseUrl: string;
  private defaultModel: string;

  constructor(
    baseUrl: string = process.env.OLLAMA_BASE_URL || "http://localhost:11434",
    defaultModel: string = process.env.OLLAMA_MODEL || "gemma4:e4b-it-q4_K_M",
  ) {
    this.baseUrl = baseUrl;
    this.defaultModel = defaultModel;
  }

  /**
   * Generate text using ollama
   */
  async generate(options: OllamaGenerateOptions): Promise<string> {
    const model = options.model || this.defaultModel;

    try {
      const response = await fetch(`${this.baseUrl}/api/generate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          prompt: options.prompt,
          system: options.system,
          stream: options.stream ?? false,
          temperature: options.temperature ?? 0.7,
          top_k: options.top_k ?? 40,
          top_p: options.top_p ?? 0.9,
          format: options.format,
        }),
      });

      if (!response.ok) {
        const details = await response.text().catch(() => "");
        throw new Error(
          `Ollama API error (${response.status} ${response.statusText})${details ? `: ${details}` : ""}`,
        );
      }

      const data = (await response.json()) as OllamaGenerateResponse;
      return data.response;
    } catch (error) {
      throw new Error(
        `Failed to generate with ollama: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * List available models
   */
  async listModels(): Promise<string[]> {
    try {
      const response = await fetch(`${this.baseUrl}/api/tags`, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
        },
      });

      if (!response.ok) {
        const details = await response.text().catch(() => "");
        throw new Error(
          `Ollama API error (${response.status} ${response.statusText})${details ? `: ${details}` : ""}`,
        );
      }

      const data = (await response.json()) as { models?: Array<{ name: string }> };
      return data.models?.map((m) => m.name) || [];
    } catch (error) {
      throw new Error(
        `Failed to list models: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Check if ollama is available
   */
  async isAvailable(): Promise<boolean> {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);

      const response = await fetch(`${this.baseUrl}/api/tags`, {
        method: "GET",
        signal: controller.signal,
      });

      clearTimeout(timeoutId);
      return response.ok;
    } catch {
      return false;
    }
  }
}
