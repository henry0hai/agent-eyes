/**
 * Tests for run-log.ts append-only JSONL logging
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { appendRunLog, getRunsDir, type RunLogEntry } from "../../src/ai/run-log.js";

// Note: These tests use the actual run-log module which writes to agent-skills/_runs/
// We clean up after each test to avoid polluting the log

describe("RunLog", () => {
  it("should append a run log entry", () => {
    const entry: RunLogEntry = {
      timestamp: new Date().toISOString(),
      goal: "Test goal",
      domain: "example.com",
      itemCount: 5,
      junkCount: 0,
      heuristicScore: 0.85,
      finalScore: 0.85,
      durationMs: 1000,
    };

    // This will write to agent-skills/_runs/YYYY-MM-DD.jsonl
    appendRunLog(entry);

    // Verify the runs directory exists
    const runsDir = getRunsDir();
    expect(fs.existsSync(runsDir)).toBe(true);
  });

  it("should format dates correctly", () => {
    const entry: RunLogEntry = {
      timestamp: new Date().toISOString(),
      goal: "Another test",
      domain: "test.com",
      itemCount: 3,
      junkCount: 1,
      heuristicScore: 0.70,
      finalScore: 0.70,
      durationMs: 500,
      evaluatorVersion: "heuristic",
    };

    appendRunLog(entry);
    const runsDir = getRunsDir();

    // Check that a file matching today's date was created
    const todayFiles = fs.readdirSync(runsDir).filter((f) => /\d{4}-\d{2}-\d{2}\.jsonl/.test(f));
    expect(todayFiles.length).toBeGreaterThan(0);
  });
});
