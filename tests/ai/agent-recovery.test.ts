import { describe, expect, it } from "vitest";
import { pickBestSerpResultUrl } from "../../src/ai/agent-recovery.js";
import { createInitialGeneralAgentState } from "../../src/ai/general-agent-state.js";
import type { GoalPlan } from "../../src/ai/goal-planner.js";

function makeSchedulePlan(): GoalPlan {
  return {
    originalGoal: "Go to cgv.vn and find SUPERGIRL showtimes tomorrow",
    sanitizedGoal: "Go to cgv.vn and find SUPERGIRL showtimes tomorrow",
    entities: {
      movies: ["SUPERGIRL"],
      cinemas: ["CGV AEON MALL Tan Phu"],
      cities: ["Ho Chi Minh City"],
      dateRange: "tomorrow",
      otherTargets: [],
    },
    outputSpec: {
      itemCount: null,
      format: "summary",
      comparisonAxes: [],
      needsDeepDive: false,
      requiresInteraction: true,
    },
    strategy: "movie-first",
    strategyRationale: "movie-first schedule flow",
    subTasks: [],
    replanCount: 0,
    preflightPerformed: false,
  };
}

describe("pickBestSerpResultUrl", () => {
  it("prefers CGV links over non-CGV links for schedule goals", () => {
    const state = createInitialGeneralAgentState();
    state.plan = makeSchedulePlan();
    state.collectedData = [
      "Found: SUPERGIRL - Rotten Tomatoes — details (https://www.rottentomatoes.com/m/supergirl_2026)",
      "Found: SUPERGIRL - CGV — booking (https://www.cgv.vn/default/supergirl.html)",
    ];

    const best = pickBestSerpResultUrl(state);
    expect(best).toBe("https://www.cgv.vn/default/supergirl.html");
  });

  it("falls back to canonical CGV movie URL when no suitable CGV result exists", () => {
    const state = createInitialGeneralAgentState();
    state.plan = makeSchedulePlan();
    state.collectedData = [
      "Found: SUPERGIRL - Rotten Tomatoes — details (https://www.rottentomatoes.com/m/supergirl_2026)",
      "Found: SUPERGIRL - IMDb — details (https://www.imdb.com/title/tt12345/)",
    ];

    const best = pickBestSerpResultUrl(state);
    expect(best).toBe("https://www.cgv.vn/default/supergirl.html");
  });
});
