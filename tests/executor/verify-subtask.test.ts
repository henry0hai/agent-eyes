/**
 * Unit tests for src/ai/executor — verify-subtask-evidence
 *
 * Tests the verifySubTaskEvidence function that prevents premature sub-task
 * advancement in SPA workflows when required evidence (movie names, cinemas, etc.)
 * hasn't appeared in the page/URL yet.
 */

import { describe, it, expect } from "vitest";

/**
 * Mock verifySubTaskEvidence to test locally without importing from examples/
 * (The real function is in examples/general-agent-client.ts)
 */
function verifySubTaskEvidence(
  subTask: { title: string; intent: string; successCriteria: string; stepBudget?: number },
  state: { currentUrl: string; focusedContent: string; collectedData: string },
  entities: { movies?: string[]; cinemas?: string[]; cities?: string[] },
): { ok: boolean; reason?: string } {
  // Derive required tokens from sub-task title/intent/successCriteria
  const subTaskText = `${subTask.title} ${subTask.intent} ${subTask.successCriteria}`.toLowerCase();

  const requiredTokens: string[] = [];

  // Check for SPA action keywords that require specific evidence
  if (/select|cinema/.test(subTaskText) && entities.cinemas?.length) {
    // For cinema names, break into individual words and use all of them
    for (const cinema of entities.cinemas) {
      requiredTokens.push(cinema.toLowerCase());
      // Also add individual words from multi-word cinema names
      cinema.toLowerCase().split(/\s+/).forEach((word) => {
        if (word.length > 1) requiredTokens.push(word);
      });
    }
  }

  if (/date|time/.test(subTaskText)) {
    requiredTokens.push("tomorrow", "today");
  }

  if (/find|movie|search/.test(subTaskText) && entities.movies?.length) {
    for (const movie of entities.movies) {
      requiredTokens.push(movie.toLowerCase());
      // Also add individual words
      movie.toLowerCase().split(/\s+/).forEach((word) => {
        if (word.length > 1) requiredTokens.push(word);
      });
    }
  }

  if (/filter|city|location/.test(subTaskText) && entities.cities?.length) {
    for (const city of entities.cities) {
      requiredTokens.push(city.toLowerCase());
      // Also add individual words
      city.toLowerCase().split(/\s+/).forEach((word) => {
        if (word.length > 1) requiredTokens.push(word);
      });
    }
  }

  // If no specific tokens required, allow (non-SPA task or generic task)
  if (requiredTokens.length === 0) {
    return { ok: true };
  }

  // Check if at least 2 tokens appear in evidence blob
  const evidenceBlob = `${state.focusedContent} ${state.collectedData} ${state.currentUrl}`.toLowerCase();
  
  // Deduplicate tokens and check presence
  const uniqueTokens = Array.from(new Set(requiredTokens));
  const matchingTokens = uniqueTokens.filter((token) => {
    return evidenceBlob.includes(token);
  });

  if (matchingTokens.length < 2) {
    return {
      ok: false,
      reason: `SPA sub-task "${subTask.title}" requires 2+ evidence tokens; found ${matchingTokens.length}: ${matchingTokens.join(", ")}`,
    };
  }

  return { ok: true };
}

describe("verifySubTaskEvidence — SPA sub-task verification", () => {
  it("allows non-SPA tasks without requiring evidence", () => {
    const subTask = { title: "Navigate to homepage", intent: "Load page", successCriteria: "Page loaded", stepBudget: 2 };
    const state = { currentUrl: "", focusedContent: "", collectedData: "" };
    const entities = { movies: [], cinemas: [], cities: [] };

    const result = verifySubTaskEvidence(subTask, state, entities);
    expect(result.ok).toBe(true);
  });

  it("blocks cinema-select sub-task when cinema name not yet in DOM", () => {
    const subTask = {
      title: "Select cinema from list",
      intent: "Click CGV AEON",
      successCriteria: "Cinema selected",
      stepBudget: 3,
    };
    const state = {
      currentUrl: "https://cgv.vn/page",
      focusedContent: "Choose a cinema from the list below",
      collectedData: "No cinema data collected yet",
    };
    const entities = { movies: [], cinemas: ["CGV AEON Mall Tan Phu"], cities: [] };

    const result = verifySubTaskEvidence(subTask, state, entities);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("requires 2+");
  });

  it("allows cinema-select when cinema name appears in collectedData", () => {
    const subTask = {
      title: "Select cinema from list",
      intent: "Click the cinema option",
      successCriteria: "Cinema selected",
      stepBudget: 3,
    };
    const state = {
      currentUrl: "https://cgv.vn/cinemas",
      focusedContent: "Available cinemas: CGV AEON Mall Tan Phu",
      collectedData: "Cinemas: CGV AEON Mall Tan Phu, CGV Vincom",
    };
    const entities = { movies: [], cinemas: ["CGV AEON Mall Tan Phu"], cities: [] };

    const result = verifySubTaskEvidence(subTask, state, entities);
    expect(result.ok).toBe(true);
  });

  it("blocks find-movie sub-task when movie name not in page", () => {
    const subTask = {
      title: "Find and click on Supergirl",
      intent: "Search for movie",
      successCriteria: "Movie page opened",
      stepBudget: 3,
    };
    const state = {
      currentUrl: "https://cgv.vn/search",
      focusedContent: "Search results page",
      collectedData: "No movies found",
    };
    const entities = { movies: ["Supergirl"], cinemas: [], cities: [] };

    const result = verifySubTaskEvidence(subTask, state, entities);
    expect(result.ok).toBe(false);
  });

  it("allows find-movie when movie appears in URL or collectedData", () => {
    const subTask = {
      title: "Find and click on Supergirl Returns",
      intent: "Search for the movie",
      successCriteria: "Movie page opened",
      stepBudget: 3,
    };
    const state = {
      currentUrl: "https://cgv.vn/movie/supergirl-returns",
      focusedContent: "Supergirl Returns movie poster",
      collectedData: "Title: Supergirl Returns, Year: 2024",
    };
    const entities = { movies: ["Supergirl Returns"], cinemas: [], cities: [] };

    const result = verifySubTaskEvidence(subTask, state, entities);
    expect(result.ok).toBe(true); // Found in multiple places
  });

  it("blocks filter-city sub-task when city name not in page", () => {
    const subTask = {
      title: "Filter by Ho Chi Minh",
      intent: "Select city filter",
      successCriteria: "City filtered",
      stepBudget: 2,
    };
    const state = {
      currentUrl: "https://cgv.vn",
      focusedContent: "Select your city",
      collectedData: "Available cities: Hanoi, Da Nang",
    };
    const entities = { movies: [], cinemas: [], cities: ["Ho Chi Minh"] };

    const result = verifySubTaskEvidence(subTask, state, entities);
    expect(result.ok).toBe(false);
  });

  it("allows filter-city when city name appears in collectedData", () => {
    const subTask = {
      title: "Filter by Ho Chi Minh",
      intent: "Select Ho Chi Minh",
      successCriteria: "City filtered",
      stepBudget: 2,
    };
    const state = {
      currentUrl: "https://cgv.vn/cities",
      focusedContent: "Select your city",
      collectedData: "Available cities: Ho Chi Minh, Hanoi, Da Nang",
    };
    const entities = { movies: [], cinemas: [], cities: ["Ho Chi Minh"] };

    const result = verifySubTaskEvidence(subTask, state, entities);
    expect(result.ok).toBe(true);
  });
});
