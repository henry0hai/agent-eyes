/**
 * Extraction field templates for common use cases.
 * Each template defines a set of ExtractionFields for a specific document type.
 * Can be overridden by passing custom fields to browser_extract_structured.
 */

import { ExtractionField } from "../dom/llm-dom-extractor.js";

export type ExtractionTemplateName = "showtime" | "news_article" | "product" | "search_result" | "generic";

/**
 * Showtime/cinema booking template.
 * Extracts movie titles, showtimes, formats, and booking URLs from cinema schedule pages.
 */
export const SHOWTIME_TEMPLATE: ExtractionField[] = [
  {
    key: "movie",
    description:
      "Movie title (e.g., 'Oppenheimer', 'Minion & Monster'). Return the exact title found on the page.",
    minConfidence: 0.85,
    criticality: "high",
  },
  {
    key: "format",
    description:
      "Movie format/version (e.g., '2D Vietnam Sub', '3D IMAX', '4DX', '2D Vietnam Dub'). Include language and screen format if available.",
    minConfidence: 0.7,
    criticality: "medium",
  },
  {
    key: "time",
    description:
      "Showtime in HH:MM format (e.g., '14:00', '16:30', '21:30'). Extract the time of the showing.",
    minConfidence: 0.9,
    criticality: "high",
  },
  {
    key: "bookingUrl",
    description:
      "Direct booking/ticket purchase URL. Should contain booking endpoint and date parameter (e.g., https://cgv.vn/booking/tickets/site/012/dy/20260705).",
    minConfidence: 0.75,
    criticality: "medium",
  },
  {
    key: "cinemaName",
    description: "Name of the cinema/theater location (e.g., 'CGV Aeon Tan Phu', 'Vincom Binh Duong').",
    minConfidence: 0.8,
    criticality: "high",
  },
];

/**
 * News article template.
 * Extracts structured news/article content.
 */
export const NEWS_ARTICLE_TEMPLATE: ExtractionField[] = [
  {
    key: "headline",
    description: "Article headline or title",
    minConfidence: 0.85,
    criticality: "high",
  },
  {
    key: "author",
    description: "Author name(s)",
    minConfidence: 0.6,
    criticality: "medium",
  },
  {
    key: "date",
    description: "Publication date (ISO format YYYY-MM-DD or YYYY-MM-DD HH:MM:SS if time available)",
    minConfidence: 0.75,
    criticality: "high",
  },
  {
    key: "summary",
    description: "Article summary or first 200 chars of body text",
    minConfidence: 0.7,
    criticality: "medium",
  },
  {
    key: "category",
    description: "Article category or section (e.g., 'Technology', 'Politics')",
    minConfidence: 0.65,
    criticality: "low",
  },
];

/**
 * Product listing template.
 * Extracts structured product information from e-commerce or product pages.
 */
export const PRODUCT_TEMPLATE: ExtractionField[] = [
  {
    key: "name",
    description: "Product name or title",
    minConfidence: 0.85,
    criticality: "high",
  },
  {
    key: "price",
    description: "Current price with currency (e.g., '$19.99', '199,000 VND')",
    minConfidence: 0.8,
    criticality: "high",
  },
  {
    key: "rating",
    description: "Product rating (e.g., '4.5/5', '4.5 stars')",
    minConfidence: 0.7,
    criticality: "medium",
  },
  {
    key: "availability",
    description: "Availability status (e.g., 'In stock', 'Out of stock', '5 units left')",
    minConfidence: 0.75,
    criticality: "medium",
  },
  {
    key: "description",
    description: "Brief product description (100-200 chars)",
    minConfidence: 0.65,
    criticality: "low",
  },
];

/**
 * Search results template.
 * Extracts structured search result entries.
 */
export const SEARCH_RESULT_TEMPLATE: ExtractionField[] = [
  {
    key: "title",
    description: "Search result title or heading",
    minConfidence: 0.85,
    criticality: "high",
  },
  {
    key: "url",
    description: "Result URL or link",
    minConfidence: 0.9,
    criticality: "high",
  },
  {
    key: "snippet",
    description: "Search result snippet or preview text (100-200 chars)",
    minConfidence: 0.7,
    criticality: "medium",
  },
  {
    key: "domain",
    description: "Domain or source name (e.g., 'example.com')",
    minConfidence: 0.75,
    criticality: "medium",
  },
];

/**
 * Generic template.
 * A minimal set of generic fields for unspecified content.
 */
export const GENERIC_TEMPLATE: ExtractionField[] = [
  {
    key: "title",
    description: "Main title or heading",
    minConfidence: 0.8,
    criticality: "high",
  },
  {
    key: "content",
    description: "Main content or body text (200-300 chars)",
    minConfidence: 0.7,
    criticality: "medium",
  },
  {
    key: "url",
    description: "Associated URL or link",
    minConfidence: 0.75,
    criticality: "medium",
  },
];

/**
 * Registry mapping template names to field definitions.
 */
export const EXTRACTION_TEMPLATES: Record<ExtractionTemplateName, ExtractionField[]> = {
  showtime: SHOWTIME_TEMPLATE,
  news_article: NEWS_ARTICLE_TEMPLATE,
  product: PRODUCT_TEMPLATE,
  search_result: SEARCH_RESULT_TEMPLATE,
  generic: GENERIC_TEMPLATE,
};

/**
 * Resolve a template by name and optionally merge with custom field overrides.
 * @param templateName - Name of the template to resolve
 * @param customFields - Optional array of custom fields to merge/override
 * @returns Merged field array
 */
export function resolveTemplate(
  templateName: ExtractionTemplateName,
  customFields?: ExtractionField[],
): ExtractionField[] {
  const baseTemplate = EXTRACTION_TEMPLATES[templateName] || EXTRACTION_TEMPLATES.generic;

  if (!customFields || customFields.length === 0) {
    return baseTemplate;
  }

  // Create a map of custom fields by key
  const customMap = new Map(customFields.map((f) => [f.key, f]));

  // Merge: start with base template, override/add custom fields
  const merged = baseTemplate.map((f) => customMap.get(f.key) || f);

  // Add any custom fields not in base template
  for (const [key, field] of customMap) {
    if (!merged.find((f) => f.key === key)) {
      merged.push(field);
    }
  }

  return merged;
}

/**
 * Detect the appropriate extraction template based on goal text and entities.
 * @param goal - The user's goal/request
 * @returns Template name, or null if no match
 */
export function detectExtractionTemplate(goal: string): ExtractionTemplateName | null {
  const g = goal.toLowerCase();

  // Showtime patterns: showtime/schedule/booking/movie/cinema/theatre
  if (/showtime|schedule|booking?|mua\s*v[eê]|suất\s*chiếu|lịch|cinema|theatre|theater|showtimes/.test(g)) {
    return "showtime";
  }

  // News patterns: news/article/headline/story/journalist
  if (/news|article|headline|story|journalist|publication|report|scoop/.test(g)) {
    return "news_article";
  }

  // Product patterns: product/price/buy/shop/store/review/specs
  if (/product|price|buy|shop|store|review|specs?|features?|rating/.test(g)) {
    return "product";
  }

  // Search result patterns: search/find/look for/results
  if (/search\s+results?|find\s+.*\s+results?|search\s+for|look\s+for/.test(g)) {
    return "search_result";
  }

  return null;
}
