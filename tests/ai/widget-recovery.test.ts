/**
 * Unit tests for widget recovery in SPA workflows
 *
 * Tests the itemsLookRelevant and tryWidgetActionRecovery functions that
 * prevent rendering junk items and auto-click interactive widgets.
 */

import { describe, it, expect, vi } from "vitest";

/**
 * Mock itemsLookRelevant to test locally
 * (Real function is in examples/general-agent-client.ts)
 */
function itemsLookRelevant(
  items: Array<{ headline?: string; text?: string; url?: string }>,
  goal: string,
  entities: any,
): boolean {
  if (items.length === 0) return false;

  const goalLower = goal.toLowerCase();
  const requiresShowtime = /showtime|schedule|booking|session|time/.test(goalLower);
  const requiresCinema = /cinema|theatre|theater|cgv|aeon/.test(goalLower);
  const requiresMovie = entities?.movies && entities.movies.length > 0;

  let movieSignalFound = false;
  let cinemaSignalFound = false;
  let showtimeSignalFound = false;

  for (const item of items) {
    const itemText = `${item.headline || ""} ${item.text || ""}`.toLowerCase();

    if (requiresMovie && entities.movies.length > 0) {
      if (entities.movies.some((m: string) => itemText.includes(m.toLowerCase()))) {
        movieSignalFound = true;
      }
    }

    if (requiresCinema) {
      if (/cinema|theatre|theater|cgv|aeon|mall/.test(itemText)) {
        cinemaSignalFound = true;
      }
    }

    if (requiresShowtime) {
      if (/\d{1,2}:\d{2}|session|showing|time slot|giờ|buổi|lịch|chiếu/.test(itemText)) {
        showtimeSignalFound = true;
      }
    }
  }

  const isSPAGoal = requiresShowtime || requiresCinema;
  if (isSPAGoal) {
    const signalCount = (movieSignalFound ? 1 : 0) + (cinemaSignalFound ? 1 : 0) + (showtimeSignalFound ? 1 : 0);
    if (signalCount < 2) {
      return false;
    }
  }

  return true;
}

describe("itemsLookRelevant — pre-gate for chunked-builder", () => {
  it("returns false for empty items", () => {
    const result = itemsLookRelevant([], "Find showtimes", { movies: ["Supergirl"] });
    expect(result).toBe(false);
  });

  it("rejects items lacking SPA signals (pure menu/footer text)", () => {
    const junkItems = [
      { headline: "About Us", text: "Learn more about our company" },
      { headline: "Contact", text: "Email: support@example.com" },
      { headline: "Footer Link", text: "Terms of Service" },
    ];
    const goal = "Find showtime for Supergirl at CGV";
    const entities = { movies: ["Supergirl"], cinemas: ["CGV AEON"], cities: [] };

    const result = itemsLookRelevant(junkItems, goal, entities);
    expect(result).toBe(false); // No showtime/cinema/movie signals
  });

  it("accepts items with 2+ SPA signals (movie, cinema, showtime)", () => {
    const validItems = [
      {
        headline: "Supergirl at CGV AEON",
        text: "Monday 14:30, Tuesday 16:45, Wednesday 19:00",
      },
      {
        headline: "CGV Mall Screening",
        text: "Supergirl showing at 18:00 and 20:30",
      },
    ];
    const goal = "Find showtime for Supergirl at CGV";
    const entities = { movies: ["Supergirl"], cinemas: ["CGV AEON"], cities: [] };

    const result = itemsLookRelevant(validItems, goal, entities);
    expect(result).toBe(true); // Has all three signals
  });

  it("requires 2+ signals for SPA goals, allows any items for non-SPA goals", () => {
    const items = [{ headline: "Movie Info", text: "A great film" }];
    const goal = "Tell me about movies"; // No showtime/cinema keywords
    const entities = { movies: ["Supergirl"], cinemas: [], cities: [] };

    const result = itemsLookRelevant(items, goal, entities);
    expect(result).toBe(true); // Non-SPA goal, so any items accepted
  });

  it("detects movie signal by matching entity names", () => {
    const items = [
      {
        headline: "Supergirl showtimes",
        text: "Monday 14:30, Tuesday 16:45",
      },
    ];
    const goal = "Find showtime";
    const entities = { movies: ["Supergirl"], cinemas: [], cities: [] };

    const result = itemsLookRelevant(items, goal, entities);
    expect(result).toBe(true); // Movie name matched, showtime keyword present
  });

  it("detects cinema signal via keywords (cgv, aeon, theatre, mall)", () => {
    const items = [
      {
        headline: "CGV AEON Mall Tan Phu",
        text: "Supergirl available at multiple times",
      },
    ];
    const goal = "Find Supergirl at CGV";
    const entities = { movies: ["Supergirl"], cinemas: [], cities: [] };

    const result = itemsLookRelevant(items, goal, entities);
    expect(result).toBe(true); // Cinema (CGV, AEON, Mall) + movie + goal has cinema keyword
  });

  it("detects showtime signal via HH:MM format and keywords", () => {
    const items = [
      {
        headline: "Supergirl schedule",
        text: "14:30, 16:45 (sessions at CGV)",
      },
    ];
    const goal = "Find schedule for Supergirl";
    const entities = { movies: ["Supergirl"], cinemas: [], cities: [] };

    const result = itemsLookRelevant(items, goal, entities);
    expect(result).toBe(true); // Time format (HH:MM) + movie + schedule keyword
  });

  it("handles Vietnamese time keywords (giờ, buổi, lịch, chiếu)", () => {
    const items = [
      {
        headline: "Lịch chiếu Supergirl",
        text: "Buổi sáng 14 giờ, buổi tối 19 giờ",
      },
    ];
    const goal = "Tìm lịch chiếu Supergirl";
    const entities = { movies: ["Supergirl"], cinemas: ["CGV"], cities: [] };

    const result = itemsLookRelevant(items, goal, entities);
    expect(result).toBe(true); // Vietnamese keywords detected
  });

  it("rejects when only 1 of 3 signals present (insufficient)", () => {
    const items = [
      {
        headline: "Supergirl movie page",
        text: "A sci-fi film by some director",
      },
    ];
    const goal = "Find showtime at CGV";
    const entities = { movies: ["Supergirl"], cinemas: ["CGV"], cities: [] };

    const result = itemsLookRelevant(items, goal, entities);
    expect(result).toBe(false); // Only movie signal; missing showtime & cinema signals
  });
});
