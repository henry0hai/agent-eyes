import { describe, expect, it } from "vitest";
import {
  getRememberedBookingButtonSelector,
  isOverlyGenericClickTarget,
  verifySubTaskEvidence,
  isCgvShowtimeMismatch,
  buildStrictEvidenceBlob,
  isCgvShowtimeDateMismatch,
  getShowtimeGoalStatus,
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

describe("agent-evidence — cgv showtime matching and log filtering", () => {
  it("filters click/navigation/completed logs from strict evidence blob", () => {
    const state = createInitialGeneralAgentState();
    state.currentUrl = "https://www.cgv.vn/default/minions-monsters.html";
    state.focusedContent = "minions movie schedule widget";
    state.collectedData = [
      "Navigated to: https://www.cgv.vn/default/minions-monsters.html",
      "Clickable widget: selector=\"#cgv_site_012\" text=\"CGV Aeon Tân Phú\"",
      "Cinema match clicked: \"CGV Aeon Tân Phú\" (tag=SPAN, id=cgv_site_012)",
      "Recovery: Clicked cinema by text match (CGV AEON MALL Tan Phu) → \"CGV Aeon Tân Phú\"",
      "✅ Select the cinema and date to extract showtimes: completed (via cinema recovery click)",
    ];

    const blob = buildStrictEvidenceBlob(state);
    expect(blob).toContain("cgv_site_012");
    expect(blob).toContain("cgv aeon tan phu"); // from clickable widget
    expect(blob).not.toContain("clicked");
    expect(blob).not.toContain("recovery");
    expect(blob).not.toContain("completed");
  });

  it("detects cgv showtime cinema mismatch", () => {
    const state = createInitialGeneralAgentState();
    state.currentUrl = "https://www.cgv.vn/default/minions-monsters.html";
    state.collectedData = [
      "Clickable widget: selector=\"#cgv_site_012\" text=\"CGV Aeon Tân Phú\"",
      "Found: 12:20 (https://www.cgv.vn/default/cinemas/booking/tickets/site/004/seq/14551748/dy/20260702)",
    ];

    // CGV AEON MALL Tan Phu corresponds to cgv_site_012, so it expects site/012/ in showtimes.
    // Since only site/004/ is present, it should detect a mismatch.
    expect(isCgvShowtimeMismatch(state, "CGV AEON MALL Tan Phu")).toBe(true);

    // If we add a matching showtime, it should not be a mismatch.
    state.collectedData.push(
      "Found: 16:20 (https://www.cgv.vn/default/cinemas/booking/tickets/site/012/seq/14551750/dy/20260702)"
    );
    expect(isCgvShowtimeMismatch(state, "CGV AEON MALL Tan Phu")).toBe(false);
  });

  it("detects cgv showtime date mismatch", () => {
    const state = createInitialGeneralAgentState();
    state.currentUrl = "https://www.cgv.vn/default/minions-monsters.html";
    
    const now = new Date();
    const mmToday = String(now.getMonth() + 1).padStart(2, "0");
    const ddToday = String(now.getDate()).padStart(2, "0");
    const compactToday = `${now.getFullYear()}${mmToday}${ddToday}`;

    const tomorrow = new Date(Date.now() + 24 * 3600 * 1000);
    const mmTomorrow = String(tomorrow.getMonth() + 1).padStart(2, "0");
    const ddTomorrow = String(tomorrow.getDate()).padStart(2, "0");
    const compactTomorrow = `${tomorrow.getFullYear()}${mmTomorrow}${ddTomorrow}`;

    // Tomorrow date query should treat today's showtime as mismatch.
    state.collectedData = [
      `Found: 12:20 (https://www.cgv.vn/default/cinemas/booking/tickets/site/012/seq/14551748/dy/${compactToday})`,
    ];
    expect(isCgvShowtimeDateMismatch(state, "Go tomorrow")).toBe(true);

    // If we add a matching tomorrow showtime, it should NOT be a mismatch.
    state.collectedData.push(
      `Found: 16:20 (https://www.cgv.vn/default/cinemas/booking/tickets/site/012/seq/14551750/dy/${compactTomorrow})`
    );
    expect(isCgvShowtimeDateMismatch(state, "Go tomorrow")).toBe(false);
  });

  it("detects today vs tomorrow mismatch when today is requested", () => {
    const state = createInitialGeneralAgentState();
    state.currentUrl = "https://www.cgv.vn/default/minions-monsters.html";

    const now = new Date();
    const mmToday = String(now.getMonth() + 1).padStart(2, "0");
    const ddToday = String(now.getDate()).padStart(2, "0");
    const compactToday = `${now.getFullYear()}${mmToday}${ddToday}`;

    const tomorrow = new Date(Date.now() + 24 * 3600 * 1000);
    const mmTomorrow = String(tomorrow.getMonth() + 1).padStart(2, "0");
    const ddTomorrow = String(tomorrow.getDate()).padStart(2, "0");
    const compactTomorrow = `${tomorrow.getFullYear()}${mmTomorrow}${ddTomorrow}`;

    // Today is requested. Tomorrow's showtime is a mismatch.
    state.collectedData = [
      `Found: 12:20 (https://www.cgv.vn/default/cinemas/booking/tickets/site/012/seq/14551748/dy/${compactTomorrow})`,
    ];
    expect(isCgvShowtimeDateMismatch(state, "Go today")).toBe(true);

    // If today's showtime is added, mismatch should be false.
    state.collectedData.push(
      `Found: 16:20 (https://www.cgv.vn/default/cinemas/booking/tickets/site/012/seq/14551750/dy/${compactToday})`
    );
    expect(isCgvShowtimeDateMismatch(state, "Go today")).toBe(false);
  });

  it("checks getShowtimeGoalStatus requirements for cgv.vn", () => {
    const state = createInitialGeneralAgentState();
    state.currentUrl = "https://www.cgv.vn/default/cinox/site/cgv-celadon-tan-phu";
    state.plan = {
      sanitizedGoal: "Go to cgv.vn and find the movie schedule for Minion & Monster today at CGV AEON MALL Tan Phu",
      strategy: "location-first",
      entities: {
        movies: ["Minion & Monster"],
        cinemas: ["CGV AEON MALL Tan Phu"],
        cities: [],
        dateRange: "today",
        otherTargets: [],
      },
      outputSpec: { format: "summary" } as any,
      subTasks: [],
    } as any;

    // If collectedData only contains the movie name and a raw time without a ticket booking URL, it should fail.
    state.collectedData = [
      "Clickable widget: selector=\"#cgv_site_012\" text=\"CGV Aeon Tân Phú\"",
      "Found: Minions & Monsters showing at 16:20",
    ];
    let status = getShowtimeGoalStatus(state, state.plan!.sanitizedGoal);
    expect(status.satisfied).toBe(false);
    expect(status.missing).toContain("showtimes");

    // Once a valid booking URL is added, it should succeed.
    const now = new Date();
    const mmToday = String(now.getMonth() + 1).padStart(2, "0");
    const ddToday = String(now.getDate()).padStart(2, "0");
    const compactToday = `${now.getFullYear()}${mmToday}${ddToday}`;

    state.collectedData.push(
      `Found: 16:20 (https://www.cgv.vn/default/cinemas/booking/tickets/site/012/seq/14551750/dy/${compactToday})`
    );
    status = getShowtimeGoalStatus(state, state.plan!.sanitizedGoal);
    expect(status.satisfied).toBe(true);
  });
});


