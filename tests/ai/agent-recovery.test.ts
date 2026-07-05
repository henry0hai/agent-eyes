import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  pickBestSerpResultUrl,
  tryResolveMovieTitleMatch,
  tryExtractShowtimesWithLLM,
} from "../../src/ai/agent-recovery.js";
import { createInitialGeneralAgentState } from "../../src/ai/general-agent-state.js";
import type { GoalPlan } from "../../src/ai/goal-planner.js";
import { callTool } from "../../src/ai/agent-mcp-call.js";
import type { OllamaClient } from "../../src/ai/ollama-client.js";

vi.mock("../../src/ai/agent-mcp-call.js", () => ({
  callTool: vi.fn(),
}));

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

describe("tryResolveMovieTitleMatch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("successfully resolves target movie title using local fuzzy matching", async () => {
    const state = createInitialGeneralAgentState();
    const mockClient = {} as any;
    const mockOllama = { generate: vi.fn() } as unknown as OllamaClient;

    // Mock browser_evaluate_js tool call to return movie titles
    vi.mocked(callTool).mockResolvedValue(
      JSON.stringify({ result: ["Minions: Sự Trỗi Dậy Của Gru", "Despicable Me 4"] })
    );

    const result = await tryResolveMovieTitleMatch(
      mockClient,
      state,
      "Minion & Monster",
      "mock-model",
      mockOllama
    );

    expect(result).toBe("Minions: Sự Trỗi Dậy Của Gru");
    expect(mockOllama.generate).not.toHaveBeenCalled(); // Should match locally without calling LLM
  });

  it("falls back to LLM semantic matching when fuzzy match fails", async () => {
    const state = createInitialGeneralAgentState();
    const mockClient = {} as any;
    const mockOllama = {
      generate: vi.fn().mockResolvedValue(JSON.stringify({ matchedTitle: "Kẻ Trộm Mặt Trăng 4" })),
    } as unknown as OllamaClient;

    vi.mocked(callTool).mockResolvedValue(
      JSON.stringify({ result: ["Kẻ Trộm Mặt Trăng 4", "Inside Out 2"] })
    );

    const result = await tryResolveMovieTitleMatch(
      mockClient,
      state,
      "Minions & Monsters",
      "mock-model",
      mockOllama
    );

    expect(result).toBe("Kẻ Trộm Mặt Trăng 4");
    expect(mockOllama.generate).toHaveBeenCalled();
  });
});

describe("tryExtractShowtimesWithLLM", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("successfully extracts showtimes and booking URLs using LLM DOM analysis", async () => {
    const mockClient = {} as any;
    const mockOllama = {
      generate: vi.fn().mockResolvedValue(
        JSON.stringify({
          title: "MINIONS & QUÁI VẬT",
          showtimes: "2D Vietnam Sub: 16:30, 21:30, 22:30",
          bookingUrls: ["https://www.cgv.vn/en/cinemas/booking/tickets/site/012/seq/14629118/dy/20260705"]
        })
      )
    } as unknown as OllamaClient;

    // Mock browser_evaluate_js serialization script output
    vi.mocked(callTool).mockResolvedValue(
      JSON.stringify({
        result: [{
          text: "MINIONS & QUÁI VẬT P 2D Vietnam Sub 16:30 21:30 22:30",
          links: [{
            text: "16:30",
            href: "https://www.cgv.vn/en/cinemas/booking/tickets/site/012/seq/14629118/dy/20260705"
          }]
        }]
      })
    );

    const result = await tryExtractShowtimesWithLLM(
      mockClient,
      "Minion & Monster",
      "mock-model",
      mockOllama
    );

    expect(result).not.toBeNull();
    
    const parsed = JSON.parse(result!);
    expect(parsed.result[0].title).toBe("MINIONS & QUÁI VẬT");
    expect(parsed.result[0].showtimes).toBe("2D Vietnam Sub: 16:30, 21:30, 22:30");
    expect(parsed.result[0].bookingUrls[0]).toContain("booking/tickets/site/012");
    expect(mockOllama.generate).toHaveBeenCalled();
  });
});
