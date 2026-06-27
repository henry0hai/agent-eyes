/**
 * warm-session.ts
 *
 * Human-in-the-loop session warmer.
 *
 * PURPOSE
 * -------
 * Google (and YouTube) detect headless Chromium and show CAPTCHAs.
 * This script opens a VISIBLE browser window on the target sites so a human
 * can solve any CAPTCHA once.  Playwright's persistent context automatically
 * saves all cookies, localStorage, and browser-trust state to disk.
 * Subsequent headless runs reuse the same profile and are treated as a
 * "known" session — no more CAPTCHAs.
 *
 * USAGE
 * -----
 *   npm run warm-session                        # warms the default profile
 *   AGENT_EYE_PROFILE=my-profile npm run warm-session
 *
 * FLOW
 * ----
 *   1. Launch Chromium headful with the persistent profile.
 *   2. Open google.com → wait for human to solve CAPTCHA / log in.
 *   3. Open youtube.com → wait for human to dismiss consent / log in.
 *   4. Pause 10 s so any async saves finish.
 *   5. Close browser — Playwright flushes the profile to disk.
 *
 * After this script completes, run your tests / MCP server in headless mode
 * and the saved session will be reused automatically.
 */

import path from "node:path";
import os from "node:os";
import readline from "node:readline";
import { chromium } from "playwright";

// ── Config ────────────────────────────────────────────────────────────────────

const PROFILE_NAME = process.env.AGENT_EYE_PROFILE ?? "default";
const PROFILE_ROOT = process.env.AGENT_EYE_PROFILE_ROOT
  ? path.resolve(process.env.AGENT_EYE_PROFILE_ROOT)
  : path.join(os.homedir(), ".agent-eye", "profiles");
const PROFILE_DIR = path.join(PROFILE_ROOT, PROFILE_NAME);

const SITES: Array<{ label: string; url: string }> = [
  { label: "Google", url: "https://www.google.com" },
  { label: "YouTube", url: "https://www.youtube.com" },
];

// ── Helpers ───────────────────────────────────────────────────────────────────

function waitForEnter(message: string): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(message, () => {
      rl.close();
      resolve();
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log("\n╔══════════════════════════════════════════════════════╗");
  console.log("║          agent-eyes  ·  Session Warmer               ║");
  console.log("╚══════════════════════════════════════════════════════╝");
  console.log(`\nProfile : ${PROFILE_NAME}`);
  console.log(`Location: ${PROFILE_DIR}`);
  console.log(`\nA visible browser window will open on each site.`);
  console.log(`Solve any CAPTCHAs, accept consent banners, or log in.`);
  console.log(`Then press ENTER here to continue to the next site.\n`);

  // Launch headful with the same persistent profile the server/tests use
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,                      // visible — human must interact
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disable-dev-shm-usage",
      "--no-default-browser-check",
    ],
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    viewport: { width: 1280, height: 900 },
    locale: "en-US",
    timezoneId: "America/New_York",
  });

  const page = await context.newPage();

  for (const site of SITES) {
    console.log(`─── Opening ${site.label} (${site.url}) ───`);
    try {
      await page.goto(site.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    } catch {
      // Non-fatal — the page may have redirected; the human can handle it
    }

    await waitForEnter(
      `  ✋  Solve any CAPTCHA / consent on ${site.label}, then press ENTER to continue... `,
    );
    console.log(`  ✓  ${site.label} session recorded\n`);
  }

  console.log("⏳  Waiting 5 s for browser to flush state to disk...");
  await sleep(5_000);

  await context.close();

  console.log(`\n✅  Session saved to: ${PROFILE_DIR}`);
  console.log(`\nYou can now run tests / the MCP server in headless mode.`);
  console.log(`They will reuse this session and skip CAPTCHAs.\n`);
  console.log(`  npm run test:e2e`);
  console.log(`  npm run test:ai-live\n`);
}

main().catch((err) => {
  console.error("warm-session failed:", err);
  process.exit(1);
});
