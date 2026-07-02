import { describe, expect, it } from "vitest";
import { applyToolResult } from "../../src/ai/agent-tool-result-handlers.js";
import { createInitialGeneralAgentState } from "../../src/ai/general-agent-state.js";

describe("applyToolResult — browser_search Found ingestion", () => {
  const mockSkillManager = {
    loadSkill: () => null,
    withGlobalConfig: (_domain: string, skill: unknown) => skill,
  } as any;

  it("stores SERP results as canonical Found facts", () => {
    const state = createInitialGeneralAgentState();
    const payload = {
      url: "https://www.google.com/search?q=supergirl",
      results: [
        {
          title: "SUPERGIRL - CGV",
          url: "https://www.cgv.vn/default/supergirl.html",
          snippet: "Movie detail page",
        },
        {
          title: "Now showing - CGV",
          url: "https://www.cgv.vn/default/movies/now-showing.html",
          snippet: "Browse all movies",
        },
      ],
    };

    applyToolResult({
      state,
      decision: { action: "browser_search", arguments: { query: "SUPERGIRL", site: "current" } },
      resultText: JSON.stringify(payload),
      skillManager: mockSkillManager,
      goal: "Find SUPERGIRL schedule",
    });

    const found = state.collectedData.filter((x) => x.startsWith("Found:"));
    expect(found).toHaveLength(2);
    expect(found[0]).toContain("Found: SUPERGIRL - CGV — Movie detail page (https://www.cgv.vn/default/supergirl.html)");
    expect(found[1]).toContain("Found: Now showing - CGV — Browse all movies (https://www.cgv.vn/default/movies/now-showing.html)");
  });

  it("deduplicates identical Found facts across repeated identical searches", () => {
    const state = createInitialGeneralAgentState();
    const payload = {
      url: "https://www.google.com/search?q=supergirl",
      results: [
        {
          title: "SUPERGIRL - CGV",
          url: "https://www.cgv.vn/default/supergirl.html",
          snippet: "Movie detail page",
        },
      ],
    };

    applyToolResult({
      state,
      decision: { action: "browser_search", arguments: { query: "SUPERGIRL" } },
      resultText: JSON.stringify(payload),
      skillManager: mockSkillManager,
      goal: "Find SUPERGIRL schedule",
    });
    applyToolResult({
      state,
      decision: { action: "browser_search", arguments: { query: "SUPERGIRL" } },
      resultText: JSON.stringify(payload),
      skillManager: mockSkillManager,
      goal: "Find SUPERGIRL schedule",
    });

    const found = state.collectedData.filter((x) => x.startsWith("Found:"));
    expect(found).toHaveLength(1);
  });

  it("does not add Found facts when search payload has no results", () => {
    const state = createInitialGeneralAgentState();

    applyToolResult({
      state,
      decision: { action: "browser_search", arguments: { query: "SUPERGIRL" } },
      resultText: JSON.stringify({ url: "https://www.google.com/search?q=supergirl", results: [] }),
      skillManager: mockSkillManager,
      goal: "Find SUPERGIRL schedule",
    });

    const found = state.collectedData.filter((x) => x.startsWith("Found:"));
    expect(found).toHaveLength(0);
  });
});
