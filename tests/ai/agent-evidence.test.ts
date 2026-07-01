import { describe, expect, it } from "vitest";
import {
  getRememberedBookingButtonSelector,
  isOverlyGenericClickTarget,
  verifySubTaskEvidence,
} from "../../src/ai/agent-evidence.js";
import { createInitialGeneralAgentState } from "../../src/ai/general-agent-state.js";
import type { SubTask } from "../../src/ai/goal-planner.js";

describe("agent-evidence — booking click guard", () => {
  it("treats modal containers as overly generic click targets", () => {
    expect(isOverlyGenericClickTarget("#colorbox")).toBe(true);
    expect(isOverlyGenericClickTarget(".cboxOverlay")).toBe(true);
    expect(isOverlyGenericClickTarget("div")).toBe(true);
  });

  it("prefers booking selector with buy text", () => {
    const state = createInitialGeneralAgentState();
    state.collectedData = [
      "Clickable widget: selector=\"button.btn-booking\" text=\"Trailer\"",
      "Clickable widget: selector=\"button.button.btn-booking\" text=\"Mua vé\"",
    ];

    expect(getRememberedBookingButtonSelector(state)).toBe("button.button.btn-booking");
  });
});

describe("agent-evidence — navigate sub-task verification", () => {
  function navSubTask(successCriteria: string): SubTask {
    return {
      id: "s2",
      title: "Search or navigate to the SUPERGIRL movie page",
      intent: "Land on the dedicated movie landing page",
      successCriteria,
      suggestedTools: ["browser_search", "browser_navigate"],
      stepBudget: 3,
      depends_on: ["s1"],
    };
  }

  it("blocks advance when still on SERP and target landing evidence is missing", () => {
    const state = createInitialGeneralAgentState();
    state.currentUrl = "https://www.google.com/search?q=SUPERGIRL";
    state.focusedContent = "Search results on Google";

    const result = verifySubTaskEvidence(
      navSubTask("The browser is on the dedicated movie landing page for SUPERGIRL."),
      state,
      { movies: ["SUPERGIRL"], cinemas: [], cities: [] },
    );

    expect(result.ok).toBe(false);
    expect(result.reason).toContain("landing on SUPERGIRL");
  });

  it("allows advance when URL already matches target movie page slug", () => {
    const state = createInitialGeneralAgentState();
    state.currentUrl = "https://www.cgv.vn/default/supergirl.html";

    const result = verifySubTaskEvidence(
      navSubTask("The browser is on the dedicated movie landing page for SUPERGIRL."),
      state,
      { movies: ["SUPERGIRL"], cinemas: [], cities: [] },
    );

    expect(result.ok).toBe(true);
  });

  it("blocks advance when landed on wrong movie page", () => {
    const state = createInitialGeneralAgentState();
    state.currentUrl = "https://www.cgv.vn/default/minions-and-monsters.html";
    state.focusedContent = "MINIONS & QUAI VAT";

    const result = verifySubTaskEvidence(
      navSubTask("The browser is on the dedicated movie landing page for SUPERGIRL."),
      state,
      { movies: ["SUPERGIRL"], cinemas: [], cities: [] },
    );

    expect(result.ok).toBe(false);
    expect(result.reason).toContain("SUPERGIRL");
  });

  it("does not force movie landing for non-movie deep-link tasks", () => {
    const state = createInitialGeneralAgentState();
    state.currentUrl = "https://www.cgv.vn/default/cinox";

    const subTask: SubTask = {
      id: "s1",
      title: "Deep-link to CGV Vietnam showtime / cinema listing",
      intent: "Open cinox landing page",
      successCriteria: "The browser is on https://www.cgv.vn/default/cinox",
      suggestedTools: ["browser_navigate"],
      stepBudget: 2,
      depends_on: [],
    };

    const result = verifySubTaskEvidence(subTask, state, { movies: ["SUPERGIRL"], cinemas: [], cities: [] });
    expect(result.ok).toBe(true);
  });

  it("blocks cinema/date selection tasks without date-tab evidence", () => {
    const state = createInitialGeneralAgentState();
    state.currentUrl = "https://www.cgv.vn/default/supergirl.html";
    state.focusedContent = "Supergirl movie page";

    const subTask: SubTask = {
      id: "s5",
      title: "Select CGV AEON MALL Tan Phu and verify date tabs",
      intent: "Select target cinema then confirm date tabs",
      successCriteria: "Schedule is focused on target cinema and date options are visible",
      suggestedTools: ["browser_interact", "browser_analyze_page"],
      stepBudget: 5,
      depends_on: ["s4"],
    };

    const result = verifySubTaskEvidence(subTask, state, {
      movies: ["SUPERGIRL"],
      cinemas: ["CGV AEON MALL Tan Phu"],
      cities: ["Ho Chi Minh City"],
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("Cinema/date selection not verified yet");
  });
});
