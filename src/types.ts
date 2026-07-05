import type { BrowserMode } from "./config.js";

export type NavigateWaitFor = "networkidle" | "load" | "domcontentloaded";

export interface NavigateOptions {
  url: string;
  mode?: BrowserMode;
  profile?: string;
  timeoutMs?: number;
  waitFor?: NavigateWaitFor;
}

export interface NavigateResult {
  mode: BrowserMode;
  profile: string;
  finalUrl: string;
  statusCode: number;
  loadTimeMs: number;
}

export interface InteractiveElement {
  id: number;
  tag: string;
  text: string;
  selectorHint: string;
}

export interface OptimizedContent {
  format: "simplified-html" | "markdown";
  content: string;
  wasTruncated: boolean;
  truncatedToChars: number;
  approximateTokens: number;
  interactiveMap: Record<string, InteractiveElement>;
}

export interface NetworkLog {
  url: string;
  method: string;
  resourceType: string;
  status: number;
  contentType: string;
  timestamp: number;
}

// Structured extraction types
export type ExtractionTemplateName = "showtime" | "news_article" | "product" | "search_result" | "generic";

export interface ExtractionFieldDef {
  key: string;
  description: string;
  minConfidence?: number;
  criticality?: "high" | "medium" | "low";
}

export interface StructuredRecord {
  [fieldKey: string]: string | undefined;
}

export interface StructuredExtractionResult {
  url: string;
  template: ExtractionTemplateName;
  mode: "single" | "list";
  items: StructuredRecord[];
  totalCandidates: number;
  averageConfidence: number;
  extractionDurationMs: number;
  restricted: boolean;
}
