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
  options?: Record<string, any>;
  /**
   * How long Ollama keeps the model loaded in memory after this request.
   * Default "10m" so back-to-back calls (e.g. the chunked answer builder's
   * 5 quick LLM calls) never trigger a reload. Set to "0" to unload immediately.
   */
  keep_alive?: string | number;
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
  /**
   * Shared num_ctx for EVERY request from this client.
   *
   * IMPORTANT: Ollama keeps a separate model instance loaded for each distinct
   * (model, num_ctx) pair. If different code paths pass different num_ctx
   * values, Ollama silently loads MULTIPLE copies of the same model into
   * RAM/VRAM, causing big memory spikes (3.3 GB → 9+ GB observed for
   * gemma4:e4b-it-q4_K_M). We therefore enforce a single num_ctx for the
   * entire process so only one instance is ever resident.
   *
   * Override via env: OLLAMA_NUM_CTX=8192
   */
  private readonly numCtx: number;
  /**
   * Default keep_alive sent with every request. Keeps the model warm during
   * bursts of back-to-back calls (planner preamble, chunked answer builder)
   * so we don't pay the load cost between each request.
   *
   * Override via env: OLLAMA_KEEP_ALIVE=10m | 0 | -1
   */
  private readonly keepAlive: string;

  constructor(
    baseUrl: string = process.env.OLLAMA_BASE_URL || "http://localhost:11434",
    defaultModel: string = process.env.OLLAMA_MODEL || "gemma4:e4b-it-q4_K_M",
  ) {
    this.baseUrl = baseUrl;
    this.defaultModel = defaultModel;
    const envCtx = Number(process.env.OLLAMA_NUM_CTX);
    this.numCtx = Number.isFinite(envCtx) && envCtx >= 1024 ? envCtx : 16384;
    this.keepAlive = process.env.OLLAMA_KEEP_ALIVE || "10m";
  }

  /**
   * Generate text using ollama
   */
  async generate(options: OllamaGenerateOptions): Promise<string> {
    const model = options.model || this.defaultModel;

    // Strip num_ctx from any caller-supplied options to enforce the shared
    // context size. Letting a caller change num_ctx would force Ollama to
    // load a second model instance and double our memory footprint.
    let callerOptions: Record<string, any> = options.options ?? {};
    if ("num_ctx" in callerOptions) {
      const { num_ctx: _ignored, ...rest } = callerOptions;
      if (_ignored !== this.numCtx) {
        console.warn(
          `[OllamaClient] Ignoring caller num_ctx=${_ignored}; using shared ${this.numCtx} to avoid loading a duplicate model instance.`,
        );
      }
      callerOptions = rest;
    }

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
          format: options.format,
          keep_alive: options.keep_alive ?? this.keepAlive,
          options: {
            num_ctx: this.numCtx,
            num_predict: 2048,
            temperature: options.temperature ?? 0.7,
            top_k: options.top_k ?? 40,
            top_p: options.top_p ?? 0.9,
            ...callerOptions,
          },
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

  /**
   * Get the base URL of the Ollama instance
   */
  getBaseUrl(): string {
    return this.baseUrl;
  }
}
