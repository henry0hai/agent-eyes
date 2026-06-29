/**
 * Unit tests for src/ai/goal-planner.ts
 *
 * All LLM calls are mocked — tests run without Ollama.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { planGoal, heuristicStrategy } from "../../src/ai/goal-planner.js";
import type { GoalEntities } from "../../src/ai/goal-planner.js";
import { SkillManager, type DomainSkill } from "../../src/ai/skill-manager.js";

// ---------------------------------------------------------------------------
// Minimal mock OllamaClient
// ---------------------------------------------------------------------------

function makeMockOllama(responses: string[]) {
  let callIndex = 0;
  return {
    generate: vi.fn().mockImplementation(async () => {
      const resp = responses[callIndex] ?? responses[responses.length - 1];
      callIndex++;
      return resp;
    }),
    isAvailable: vi.fn().mockResolvedValue(true),
  };
}

// ---------------------------------------------------------------------------
// Helpers to write a skill file into a temp directory
// ---------------------------------------------------------------------------

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "goal-planner-test-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeCgvSkill(dir: string) {
  const skill: DomainSkill = {
    domain: "cgv.vn",
    patterns: [{ urlPattern: "cgv.vn", pageType: "other", contentSelectors: ["li.poster-film"], noiseSelectors: [], extractionHints: {} }],
    learnedAt: new Date().toISOString(),
    version: 1,
    successCount: 5,
  };
  const manager = new SkillManager(dir);
  manager.saveSkill(skill);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("heuristicStrategy (no LLM)", () => {
  it("picks movie-first when both movie and cinema are present", () => {
    const entities: GoalEntities = {
      movies: ["Supergirl"],
      cinemas: ["CGV AEON Mall Tan Phu"],
      cities: ["Ho Chi Minh"],
      dateRange: "next week",
      otherTargets: [],
    };
    expect(heuristicStrategy(entities)).toBe("movie-first");
  });

  it("picks location-first when only a cinema is named", () => {
    const entities: GoalEntities = {
      movies: [],
      cinemas: ["CGV AEON Mall Tan Phu"],
      cities: [],
      dateRange: "",
      otherTargets: [],
    };
    expect(heuristicStrategy(entities)).toBe("location-first");
  });

  it("picks search-first when only a movie title is given", () => {
    const entities: GoalEntities = {
      movies: ["Supergirl"],
      cinemas: [],
      cities: [],
      dateRange: "",
      otherTargets: [],
    };
    expect(heuristicStrategy(entities)).toBe("search-first");
  });

  it("picks direct-navigate for empty entities", () => {
    const entities: GoalEntities = {
      movies: [],
      cinemas: [],
      cities: [],
      dateRange: "",
      otherTargets: [],
    };
    expect(heuristicStrategy(entities)).toBe("direct-navigate");
  });
});

describe("planGoal — sanitize phase (mocked LLM)", () => {
  it("corrects 'avaialbe' spelling and extracts entities", async () => {
    const sanitizeResponse = JSON.stringify({
      corrected: "Go to cgv.vn and find the schedule for Supergirl in Ho Chi Minh next week, give me the available schedule for CGV AEON Mall Tan Phu.",
      entities: {
        movies: ["Supergirl"],
        cinemas: ["CGV AEON Mall Tan Phu"],
        cities: ["Ho Chi Minh"],
        dateRange: "next week",
        otherTargets: [],
      },
    });

    const strategyResponse = JSON.stringify({ strategy: "movie-first", rationale: "Specific movie + cinema named." });

    const decomposeResponse = JSON.stringify({
      subTasks: [
        { id: "st1", title: "Navigate to cgv.vn", intent: "Navigate to homepage", successCriteria: "On homepage", suggestedTools: ["browser_navigate"], stepBudget: 2, depends_on: [] },
        { id: "st2", title: "Find Supergirl", intent: "Locate movie page", successCriteria: "On movie page", suggestedTools: ["browser_analyze_page", "browser_interact"], stepBudget: 3, depends_on: ["st1"] },
      ],
    });

    const ollama = makeMockOllama([sanitizeResponse, strategyResponse, decomposeResponse]);

    const plan = await planGoal({
      goal: "go to cgv.vn and find the scheduler for SUPERGIRL in Ho Chi Minh next week, give me the avaialbe scheduler",
      model: "test-model",
      ollama: ollama as any,
      skillsDir: tmpDir,
    });

    expect(plan.sanitizedGoal).toContain("available");
    expect(plan.entities.movies).toContain("Supergirl");
    expect(plan.entities.cinemas).toContain("CGV AEON Mall Tan Phu");
    expect(plan.entities.dateRange).toBe("next week");
  });
});

describe("planGoal — strategy selection (mocked LLM)", () => {
  it("picks movie-first strategy for the CGV Supergirl goal", async () => {
    const sanitizeResponse = JSON.stringify({
      corrected: "Go to cgv.vn, find schedule for Supergirl at CGV AEON Mall Tan Phu next week.",
      entities: {
        movies: ["Supergirl"],
        cinemas: ["CGV AEON Mall Tan Phu"],
        cities: ["Ho Chi Minh"],
        dateRange: "next week",
        otherTargets: [],
      },
    });

    const strategyResponse = JSON.stringify({ strategy: "movie-first", rationale: "Specific movie + specific cinema." });

    const decomposeResponse = JSON.stringify({
      subTasks: [
        { id: "st1", title: "Navigate", intent: "go to site", successCriteria: "on site", suggestedTools: ["browser_navigate"], stepBudget: 2, depends_on: [] },
      ],
    });

    const ollama = makeMockOllama([sanitizeResponse, strategyResponse, decomposeResponse]);

    const plan = await planGoal({
      goal: "go to cgv.vn find schedule supergirl aeon mall tan phu",
      model: "test-model",
      ollama: ollama as any,
      skillsDir: tmpDir,
    });

    expect(plan.strategy).toBe("movie-first");
    expect(plan.strategyRationale).not.toBe("");
  });

  it("falls back to heuristic strategy when LLM returns invalid strategy name", async () => {
    const sanitizeResponse = JSON.stringify({
      corrected: "Find Supergirl schedule",
      entities: { movies: ["Supergirl"], cinemas: ["CGV AEON"], cities: [], dateRange: "", otherTargets: [] },
    });
    const badStrategyResponse = JSON.stringify({ strategy: "fly-to-the-moon", rationale: "nonsense" });
    const decomposeResponse = JSON.stringify({ subTasks: [] });

    const ollama = makeMockOllama([sanitizeResponse, badStrategyResponse, decomposeResponse]);

    const plan = await planGoal({
      goal: "find Supergirl schedule cgv aeon",
      model: "test-model",
      ollama: ollama as any,
      skillsDir: tmpDir,
    });

    // Should fall back to heuristic (movie + cinema → movie-first)
    expect(["movie-first", "location-first", "search-first", "direct-navigate"]).toContain(plan.strategy);
  });
});

describe("planGoal — decomposition (mocked LLM)", () => {
  it("produces sub-tasks with valid step budgets (1–8)", async () => {
    const sanitizeResponse = JSON.stringify({
      corrected: "Go to cgv.vn, find schedule for Supergirl at CGV AEON Tan Phu next week.",
      entities: { movies: ["Supergirl"], cinemas: ["CGV AEON Tan Phu"], cities: ["Ho Chi Minh"], dateRange: "next week", otherTargets: [] },
    });
    const strategyResponse = JSON.stringify({ strategy: "movie-first", rationale: "Movie+cinema." });
    const decomposeResponse = JSON.stringify({
      subTasks: [
        { id: "st1", title: "Navigate", intent: "go", successCriteria: "on site", suggestedTools: ["browser_navigate"], stepBudget: 2, depends_on: [] },
        { id: "st2", title: "Find movie", intent: "find movie page", successCriteria: "on movie page", suggestedTools: ["browser_analyze_page"], stepBudget: 3, depends_on: ["st1"] },
        { id: "st3", title: "Open booking", intent: "click mua ve", successCriteria: "widget visible", suggestedTools: ["browser_interact"], stepBudget: 4, depends_on: ["st2"] },
        { id: "st4", title: "Select cinema", intent: "click cinema", successCriteria: "cinema selected", suggestedTools: ["browser_interact", "browser_evaluate_js"], stepBudget: 4, depends_on: ["st3"] },
        { id: "st5", title: "Extract showtimes", intent: "read schedule", successCriteria: "showtimes found", suggestedTools: ["browser_evaluate_js", "browser_ocr_chunk"], stepBudget: 6, depends_on: ["st4"] },
      ],
    });

    const ollama = makeMockOllama([sanitizeResponse, strategyResponse, decomposeResponse]);

    const plan = await planGoal({
      goal: "go to cgv.vn supergirl aeon tan phu next week",
      model: "test-model",
      ollama: ollama as any,
      skillsDir: tmpDir,
    });

    expect(plan.subTasks.length).toBe(5);
    for (const st of plan.subTasks) {
      expect(st.stepBudget).toBeGreaterThanOrEqual(1);
      expect(st.stepBudget).toBeLessThanOrEqual(8);
      expect(st.id).toBeTruthy();
      expect(st.title).toBeTruthy();
    }
  });

  it("uses fallback decomposition when LLM returns empty subTasks array", async () => {
    const sanitizeResponse = JSON.stringify({
      corrected: "Go to cgv.vn, find Supergirl at CGV AEON Tan Phu.",
      entities: { movies: ["Supergirl"], cinemas: ["CGV AEON Tan Phu"], cities: ["Ho Chi Minh"], dateRange: "next week", otherTargets: [] },
    });
    const strategyResponse = JSON.stringify({ strategy: "movie-first", rationale: "Movie+cinema." });
    const emptyDecomposeResponse = JSON.stringify({ subTasks: [] });

    const ollama = makeMockOllama([sanitizeResponse, strategyResponse, emptyDecomposeResponse]);

    const plan = await planGoal({
      goal: "cgv supergirl aeon tan phu",
      model: "test-model",
      ollama: ollama as any,
      skillsDir: tmpDir,
    });

    expect(plan.subTasks.length).toBeGreaterThan(0);
    expect(plan.subTasks.every((st) => st.stepBudget >= 1)).toBe(true);
  });
});

describe("planGoal — re-plan cap", () => {
  it("throws when replanCount exceeds maxReplanCount", async () => {
    const ollama = makeMockOllama(["{}"]); // won't even be called

    await expect(
      planGoal({
        goal: "some goal",
        model: "test-model",
        ollama: ollama as any,
        skillsDir: tmpDir,
        replanCount: 3,
        maxReplanCount: 2,
      }),
    ).rejects.toThrow("Re-plan cap reached");
  });

  it("filters completed sub-tasks from re-planned output", async () => {
    const sanitizeResponse = JSON.stringify({
      corrected: "Go to cgv.vn, Supergirl at CGV AEON.",
      entities: { movies: ["Supergirl"], cinemas: ["CGV AEON"], cities: [], dateRange: "next week", otherTargets: [] },
    });
    const strategyResponse = JSON.stringify({ strategy: "movie-first", rationale: "Movie+cinema." });
    const decomposeResponse = JSON.stringify({
      subTasks: [
        { id: "st1", title: "Navigate", intent: "go", successCriteria: "done", suggestedTools: ["browser_navigate"], stepBudget: 2, depends_on: [] },
        { id: "st2", title: "Find movie", intent: "find", successCriteria: "done", suggestedTools: ["browser_analyze_page"], stepBudget: 3, depends_on: ["st1"] },
        { id: "st3", title: "Book", intent: "click", successCriteria: "done", suggestedTools: ["browser_interact"], stepBudget: 4, depends_on: ["st2"] },
      ],
    });

    const ollama = makeMockOllama([sanitizeResponse, strategyResponse, decomposeResponse]);

    const plan = await planGoal({
      goal: "cgv supergirl",
      model: "test-model",
      ollama: ollama as any,
      skillsDir: tmpDir,
      replanCount: 1,
      maxReplanCount: 2,
      completedSubTaskIds: ["st1", "st2"],
    });

    // st1 and st2 are "done", so re-plan should only return the remaining tasks
    expect(plan.subTasks.every((st) => !["st1", "st2"].includes(st.id))).toBe(true);
    expect(plan.replanCount).toBe(1);
  });
});

describe("planGoal — skill cache detection", () => {
  it("detects cgv.vn as cached when the skill file exists and goal contains 'cgv.vn'", async () => {
    writeCgvSkill(tmpDir);

    const sanitizeResponse = JSON.stringify({
      corrected: "Go to cgv.vn and find Supergirl.",
      entities: { movies: ["Supergirl"], cinemas: ["CGV AEON"], cities: [], dateRange: "next week", otherTargets: [] },
    });
    const strategyResponse = JSON.stringify({ strategy: "movie-first", rationale: "Movie+cinema, domain cached." });
    const decomposeResponse = JSON.stringify({
      subTasks: [
        { id: "st1", title: "Navigate", intent: "go", successCriteria: "done", suggestedTools: ["browser_navigate"], stepBudget: 2, depends_on: [] },
      ],
    });

    const searchFn = vi.fn();
    const ollama = makeMockOllama([sanitizeResponse, strategyResponse, decomposeResponse]);

    const plan = await planGoal({
      goal: "go to cgv.vn and find Supergirl schedule",
      model: "test-model",
      ollama: ollama as any,
      searchFn,
      skillsDir: tmpDir,
    });

    // Domain is cached → preflight search should NOT have been called
    expect(plan.preflightPerformed).toBe(false);
    expect(searchFn).not.toHaveBeenCalled();
  });
});
