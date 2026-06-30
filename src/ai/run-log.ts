/**
 * Run Log — append-only JSONL of evaluation results for learning & analytics.
 *
 * Stores one entry per run at `agent-skills/_runs/YYYY-MM-DD.jsonl`.
 * Each line is a JSON object capturing: goal, domain, strategy, scores, timings, and evaluation results.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const runsDir = path.join(repoRoot, "agent-skills", "_runs");

export interface RunLogEntry {
  /** ISO timestamp of the run */
  timestamp: string;
  /** Original user goal */
  goal: string;
  /** Sanitized goal from the planner (if available) */
  sanitizedGoal?: string;
  /** Domain the agent was operating on (e.g. "vnexpress.net") */
  domain: string;
  /** Strategy selected by the planner ("movie-first" | "location-first" | "search-first" | "direct-navigate" | "unknown") */
  strategy?: string;
  /** Number of items in the final answer */
  itemCount: number;
  /** Number of items the user requested (if applicable) */
  expectedCount?: number | null;
  /** Number of junk items detected by the evaluator */
  junkCount: number;
  /** Heuristic evaluation score (0-1) */
  heuristicScore: number;
  /** LLM evaluation score (0-1) if LLM evaluator was run */
  llmScore?: number;
  /** Final score used for learning */
  finalScore: number;
  /** Total duration in milliseconds */
  durationMs: number;
  /** Number of LLM calls during the run */
  llmCallCount?: number;
  /** Number of times the planner re-ran (re-plans) */
  replanCount?: number;
  /** Number of times the agent retried for self-correction */
  retryCount?: number;
  /** Whether the final answer was improved via self-correction retry */
  hadRetry?: boolean;
  /** Evaluator that was run ("heuristic" | "llm-judge" | "hybrid") */
  evaluatorVersion?: string;
  /** Comma-separated list of detected junk URL patterns */
  junkPatterns?: string[];
}

/**
 * Ensure _runs directory exists.
 */
function ensureRunsDir(): void {
  if (!fs.existsSync(runsDir)) {
    fs.mkdirSync(runsDir, { recursive: true });
  }
}

/**
 * Get the current date in YYYY-MM-DD format.
 */
function getDateStr(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Append a run log entry to today's JSONL file.
 */
export function appendRunLog(entry: RunLogEntry): void {
  try {
    ensureRunsDir();
    const dateStr = getDateStr();
    const logPath = path.join(runsDir, `${dateStr}.jsonl`);
    const line = JSON.stringify(entry) + "\n";
    fs.appendFileSync(logPath, line, "utf-8");
  } catch (err) {
    console.warn(`⚠️ Failed to append run log: ${err}`);
  }
}

/**
 * Read all entries from today's run log.
 */
export function readTodayRunLog(): RunLogEntry[] {
  try {
    ensureRunsDir();
    const dateStr = getDateStr();
    const logPath = path.join(runsDir, `${dateStr}.jsonl`);
    if (!fs.existsSync(logPath)) return [];

    const content = fs.readFileSync(logPath, "utf-8");
    return content
      .trim()
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        try {
          return JSON.parse(line) as RunLogEntry;
        } catch {
          return null;
        }
      })
      .filter(Boolean) as RunLogEntry[];
  } catch (err) {
    console.warn(`⚠️ Failed to read run log: ${err}`);
    return [];
  }
}

/**
 * Get the directory path for run logs (useful for CLI tools).
 */
export function getRunsDir(): string {
  ensureRunsDir();
  return runsDir;
}
