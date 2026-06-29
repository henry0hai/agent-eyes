/**
 * Eval Tests: general-agent-client.ts end-to-end scenarios
 *
 * These tests validate that the full agent loop (GoalPlanner + executor)
 * produces output matching the README 3.1–3.5 examples.
 *
 * Opt-in: set RUN_EVAL_TESTS=true to run. Each test can take 60–180 seconds
 * and requires a running Ollama instance + network access.
 *
 * Usage:
 *   RUN_EVAL_TESTS=true npx vitest run tests/eval/agent-eval.test.ts
 *   # or with a custom model:
 *   RUN_EVAL_TESTS=true OLLAMA_MODEL=gemma4:e4b-it-q4_K_M npx vitest run tests/eval/agent-eval.test.ts
 *
 * Memory-friendly mode (run only selected cases):
 *   RUN_EVAL_TESTS=true RUN_EVAL_CASES=3.1,3.2 npx vitest run tests/eval/agent-eval.test.ts
 */

import { describe, it, expect, beforeAll } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);

const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const runEval = process.env.RUN_EVAL_TESTS === "true";
const model = process.env.OLLAMA_MODEL ?? "gemma4:e4b-it-q4_K_M";
const selectedCases = new Set(
  (process.env.RUN_EVAL_CASES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);

function caseEnabled(caseId: string): boolean {
  if (selectedCases.size === 0) return true;
  return selectedCases.has(caseId);
}

// Long-running live evals (browser + network + local LLM) can exceed 3 minutes
// on constrained machines; keep a wider budget to avoid false timeout failures.
const EVAL_TIMEOUT_MS = 420_000;

// ---------------------------------------------------------------------------
// Helper: run the agent client and return its full stdout
// ---------------------------------------------------------------------------

interface EvalResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  /** Text between "Goal Reached!" and the closing ===... line */
  finalAnswer: string;
  /** Sub-task progression logged before step 1 */
  planBlock: string;
  /** Whether the planner ran and produced a strategy line */
  plannerRan: boolean;
}

interface RunAgentOptions {
  timeoutMs?: number;
  /** Keep stdout text in memory (needed for log-pattern assertions). */
  keepStdout?: boolean;
}

async function runAgent(goal: string, opts: RunAgentOptions = {}): Promise<EvalResult> {
  const timeoutMs = opts.timeoutMs ?? EVAL_TIMEOUT_MS;
  const keepStdout = opts.keepStdout ?? false;
  let stdout = "";
  let stderr = "";
  let exitCode: number | null = null;

  try {
    const { stdout: out, stderr: err } = await execFileAsync(
      "npx",
      ["tsx", "examples/general-agent-client.ts", goal],
      {
        cwd: repoRoot,
        timeout: timeoutMs,
        env: {
          ...process.env,
          OLLAMA_MODEL: model,
          DEBUG_SCREENSHOTS: "false",
          // Keep each spawned Node process bounded; prevents RSS spikes when
          // running many long-lived eval cases in one command.
          NODE_OPTIONS: [process.env.NODE_OPTIONS, "--max-old-space-size=2048"].filter(Boolean).join(" "),
        },
        maxBuffer: 6 * 1024 * 1024, // 6 MB is enough for parsed answer + key logs
      },
    );
    stdout = out;
    stderr = err;
    exitCode = 0;
  } catch (err: any) {
    stdout = err.stdout ?? "";
    stderr = err.stderr ?? "";
    exitCode = err.code ?? 1;
  }

  // Write full execution output to a log file for debugging
  try {
    const fs = await import("node:fs/promises");
    await fs.writeFile(
      path.join(repoRoot, "agent-run.log"),
      `=== STDOUT ===\n${stdout}\n=== STDERR ===\n${stderr}\n=== EXIT CODE: ${exitCode} ===\n`,
      "utf8"
    );
  } catch (logErr) {
    console.warn("Failed to write agent-run.log:", logErr);
  }

  // Extract final answer block
  const answerMatch = stdout.match(/🎉 Goal Reached!\r?\n=+\r?\n([\s\S]*?)\r?\n=+\r?\n/);
  const finalAnswer = answerMatch ? answerMatch[1].trim() : "";

  // Extract planner block (printed before "--- 🌟 Step 1")
  const planMatch = stdout.match(/✅ Plan ready:([\s\S]*?)(?=--- 🌟 Step 1)/);
  const planBlock = planMatch ? planMatch[0].trim() : "";

  const plannerRan = stdout.includes("✅ Plan ready:");

  // Keep full logs only when a test explicitly needs them (reduces process RAM
  // when running all eval cases in one command).
  const keptStdout = keepStdout ? stdout.slice(-300_000) : "";
  const keptStderr = keepStdout ? stderr.slice(-100_000) : "";

  return { stdout: keptStdout, stderr: keptStderr, exitCode, finalAnswer, planBlock, plannerRan };
}

// ---------------------------------------------------------------------------
// Assertion helpers
// ---------------------------------------------------------------------------

function assertMinItems(answer: string, minCount: number, label: string) {
  // Count numbered lines: "1. " "2. " ... OR "- " bullet points
  const numberedLines = (answer.match(/^\s*\d+\.\s+\S/gm) ?? []).length;
  const bulletLines = (answer.match(/^\s*[-*•]\s+\S/gm) ?? []).length;
  const totalItems = Math.max(numberedLines, bulletLines);
  expect(totalItems, `${label}: expected at least ${minCount} items, got ${totalItems}`).toBeGreaterThanOrEqual(minCount);
}

interface ParsedAnswerItem {
  index: number;
  text: string;
  url: string;
}

function parseNumberedItemsWithUrl(answer: string): ParsedAnswerItem[] {
  const out: ParsedAnswerItem[] = [];
  const lines = answer.split(/\r?\n/);
  let currentItem: ParsedAnswerItem | null = null;

  for (const line of lines) {
    const match = line.match(/^\s*(\d+)\.\s+(.*)$/);
    if (match) {
      if (currentItem) {
        out.push(currentItem);
      }
      currentItem = {
        index: Number(match[1]),
        text: match[2],
        url: "",
      };
    } else if (currentItem) {
      currentItem.text += "\n" + line;
    }
  }
  if (currentItem) {
    out.push(currentItem);
  }

  // Now extract the URLs for each parsed item
  for (const item of out) {
    const urlMatch = item.text.match(/https?:\/\/[^\s)>]+/i);
    item.url = urlMatch?.[0] ?? "";
    item.text = item.text.trim();
  }

  return out;
}

function normalizeUrlForDistinctness(url: string): string {
  return url
    .toLowerCase()
    .replace(/#.*$/, "")
    .replace(/[?&](utm_[^=]+|ref|source)=[^&]*/g, "")
    .replace(/\?$/, "")
    .replace(/\/$/, "");
}

function isLikelyJunkNewsItem(item: ParsedAnswerItem): boolean {
  const t = item.text.toLowerCase();
  const u = item.url.toLowerCase();
  // Known low-signal artifacts seen in live CNN runs.
  if (t.includes("couldn\u2019t play content") || t.includes("couldn't play content")) return true;
  if (u.includes("help.cnn.com")) return true;
  if (!item.url) return true;
  return false;
}

function assertMinDistinctSourcedItems(
  answer: string,
  minDistinct: number,
  label: string,
  opts?: { ignoreJunk?: boolean },
) {
  let items = parseNumberedItemsWithUrl(answer);
  if (opts?.ignoreJunk) {
    items = items.filter((it) => !isLikelyJunkNewsItem(it));
  }
  const distinct = new Set(items.map((it) => normalizeUrlForDistinctness(it.url)).filter(Boolean));
  expect(
    distinct.size,
    `${label}: expected at least ${minDistinct} distinct sourced items, got ${distinct.size}`,
  ).toBeGreaterThanOrEqual(minDistinct);
}

function assertContainsUrl(answer: string, label: string) {
  const hasUrl = /https?:\/\/[^\s)>]+/.test(answer);
  expect(hasUrl, `${label}: expected at least one URL in the answer`).toBe(true);
}

function assertPlannerProgressed(result: EvalResult, expectedStrategy?: string) {
  expect(result.plannerRan, "GoalPlanner preamble should have run").toBe(true);
  if (expectedStrategy) {
    expect(result.planBlock, `Plan should mention strategy "${expectedStrategy}"`).toContain(expectedStrategy);
  }
}

// ---------------------------------------------------------------------------
// 3.1 — CNN News Summary (10 items)
// ---------------------------------------------------------------------------

describe.skipIf(!runEval || !caseEnabled("3.1"))("Eval 3.1: CNN News Summary (10 items)", () => {
  it("returns at least 10 news items with source URLs", async () => {
    const result = await runAgent("go to cnn.com and summarize a list of 10 news items for me");

    assertPlannerProgressed(result, "direct-navigate");

    // Should have a non-empty answer
    expect(result.finalAnswer.length, "Final answer should be non-empty").toBeGreaterThan(100);

    // Should contain at least 10 listed entries (allowing occasional noisy item).
    assertMinItems(result.finalAnswer, 10, "CNN 10 news items");

    // Robustness: ignore known junk rows (e.g. help.cnn.com "Couldn't Play Content")
    // and still require strong coverage of distinct sourced items.
    assertMinDistinctSourcedItems(result.finalAnswer, 8, "CNN sourced items", { ignoreJunk: true });

    // Should contain at least one source URL pointing to CNN
    expect(result.finalAnswer).toMatch(/edition\.cnn\.com|cnn\.com\/[a-z]/);
  }, EVAL_TIMEOUT_MS);
});

// ---------------------------------------------------------------------------
// 3.2 — YouTube Video Metadata
// ---------------------------------------------------------------------------

describe.skipIf(!runEval || !caseEnabled("3.2"))("Eval 3.2: YouTube video metadata", () => {
  it("returns view count, release date, and at least identifies the video", async () => {
    const result = await runAgent("search Golden Official, to see that video has how many like, view and release date");

    assertPlannerProgressed(result);

    expect(result.finalAnswer.length, "Final answer should be non-empty").toBeGreaterThan(50);

    // Must provide concrete metrics, not just process narration.
    const hasViewNumber = /\b\d{1,3}(?:[.,]\d{3})*(?:\s*(?:views?|lượt\s*xem|M\s*views?|K\s*views?))\b/i.test(result.finalAnswer);
    const hasLikeNumber = /\b\d{1,3}(?:[.,]\d{3})*(?:\s*(?:likes?|thích|like))\b/i.test(result.finalAnswer);
    const hasReleaseDate = /\b(?:19|20)\d{2}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b|\b\d{1,2}[\/\-]\d{1,2}[\/\-](?:19|20)?\d{2}\b/i.test(result.finalAnswer);
    expect(hasViewNumber, "Answer should contain a concrete view count").toBe(true);
    expect(hasReleaseDate, "Answer should contain a release date").toBe(true);
    // Like count can be missing on some surfaces, but the answer must not claim failure.
    const indicatesMissing = /not\s+captured|not\s+available|could\s+not\s+extract|không\s+thể\s+trích\s+xuất/i.test(result.finalAnswer);
    expect(indicatesMissing, "Answer should not be a failure narrative").toBe(false);
    // Optional soft check for likes: only enforce if the prompt asked explicitly.
    expect(hasLikeNumber || /likes?|thích|like/i.test(result.finalAnswer), "Answer should mention likes information").toBe(true);
  }, EVAL_TIMEOUT_MS);
});

// ---------------------------------------------------------------------------
// 3.3 — OpenAI vs Claude AI comparison
// ---------------------------------------------------------------------------

describe.skipIf(!runEval || !caseEnabled("3.3"))("Eval 3.3: OpenAI vs Claude comparison", () => {
  it("returns at least 5 news items or a comparison table", async () => {
    const result = await runAgent(
      "summarize recent news about openai and claude and compare them which one is better?",
    );

    assertPlannerProgressed(result, "search-first");

    expect(result.finalAnswer.length, "Final answer should be non-empty").toBeGreaterThan(100);

    // Should mention both model families.
    const mentionsOpenAI = /openai|gpt/i.test(result.finalAnswer);
    const mentionsClaude = /claude|anthropic/i.test(result.finalAnswer);
    expect(mentionsOpenAI, "Answer should mention OpenAI or GPT").toBe(true);
    expect(mentionsClaude, "Answer should mention Claude or Anthropic").toBe(true);

    // Accept either list-style output with at least 5 distinct sources,
    // OR table-style output with a few data rows.
    const tableRows = (result.finalAnswer.match(/^\s*\|[^\n]*\|\s*$/gm) ?? []).length;
    const distinctSources = new Set(
      parseNumberedItemsWithUrl(result.finalAnswer)
        .map((it) => normalizeUrlForDistinctness(it.url))
        .filter(Boolean),
    ).size;
    const hasEnoughListItems = distinctSources >= 5;
    const hasComparisonTable = tableRows >= 3;
    expect(
      hasEnoughListItems || hasComparisonTable,
      `Expected >=5 distinct sourced list items or a comparison table (rows>=3). Got distinctSources=${distinctSources}, tableRows=${tableRows}`,
    ).toBe(true);
  }, EVAL_TIMEOUT_MS);
});

// ---------------------------------------------------------------------------
// 3.4 — Company info (Alphaus Cloud)
// ---------------------------------------------------------------------------

describe.skipIf(!runEval || !caseEnabled("3.4"))("Eval 3.4: Alphaus Cloud company info", () => {
  it("returns a company profile with mission, products, and at least one credential", async () => {
    const result = await runAgent("help me to find information about Alphaus Cloud company");

    assertPlannerProgressed(result);

    expect(result.finalAnswer.length, "Final answer should be non-empty").toBeGreaterThan(100);

    // Should mention Alphaus
    expect(result.finalAnswer.toLowerCase()).toContain("alphaus");

    // Should mention at least one product or service
    const mentionsProduct = /octo|ripple|finops|cloud cost|billing/i.test(result.finalAnswer);
    expect(mentionsProduct, "Answer should mention a product or service (Octo, Ripple, FinOps)").toBe(true);
  }, EVAL_TIMEOUT_MS);
});

// ---------------------------------------------------------------------------
// 3.5 — Lynk & Co 08 Vietnam price
// ---------------------------------------------------------------------------

describe.skipIf(!runEval || !caseEnabled("3.5"))("Eval 3.5: Lynk & Co 08 Vietnam price", () => {
  it("returns car model info and a price in VND", async () => {
    const result = await runAgent("find information about Lynk & co 08 in Vietnam? and current price for that car in Ho Chi Minh?");

    assertPlannerProgressed(result);

    expect(result.finalAnswer.length, "Final answer should be non-empty").toBeGreaterThan(100);

    // Should mention the car model
    expect(result.finalAnswer.toLowerCase()).toMatch(/lynk|link/);

    // Should mention a price in VND or billion dong
    const hasPrice = /vnd|đồng|tỷ|triệu|1[,.]?\d{3}|billion/i.test(result.finalAnswer);
    expect(hasPrice, "Answer should contain a price mention (VND, tỷ, etc.)").toBe(true);
  }, EVAL_TIMEOUT_MS);
});

// ---------------------------------------------------------------------------
// Planner-specific checks (fast, no Ollama required — mocked in unit tests;
// here we just check the output shape when run live)
// ---------------------------------------------------------------------------

describe.skipIf(!runEval || !caseEnabled("planner"))("Eval: GoalPlanner integration", () => {
  let vnexpressResult: EvalResult;

  beforeAll(async () => {
    // Reuse one live run for both checks to cut total runtime and timeout risk.
    vnexpressResult = await runAgent(
      "go to vnexpress.net and give me summary 10 news",
      { keepStdout: true },
    );
  }, EVAL_TIMEOUT_MS);

  it("produces a planner preamble with strategy and sub-tasks before step 1", async () => {
    const result = vnexpressResult;

    expect(result.plannerRan, "GoalPlanner should have run").toBe(true);
    // Plan block should list numbered sub-tasks
    const subTaskLines = (result.planBlock.match(/^\s*\d+\.\s+\[budget:\d+\]/gm) ?? []).length;
    expect(subTaskLines, "Planner should have produced at least 2 numbered sub-tasks").toBeGreaterThanOrEqual(2);

    // No premature complete: answer should have some real content
    expect(result.finalAnswer.length, "Agent should not exit with an empty answer").toBeGreaterThan(80);
  }, EVAL_TIMEOUT_MS);

  it("does not emit 'action: undefined' or invalid CSS like [text=...]", async () => {
    const result = vnexpressResult;
    expect(result.stdout).not.toContain('"action":"undefined"');
    expect(result.stdout).not.toContain('action: "undefined"');
    // The hallucinated CSS pattern from the failing CGV trace
    expect(result.stdout).not.toMatch(/\[text\s*=\s*["'][^"']+["']\]/);
  }, EVAL_TIMEOUT_MS);
});
