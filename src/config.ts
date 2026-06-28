import path from "node:path";
import os from "node:os";

export type BrowserMode = "persistent" | "incognito";

const profileRoot = process.env.AGENT_EYE_PROFILE_ROOT
  ? path.resolve(process.env.AGENT_EYE_PROFILE_ROOT)
  : path.join(os.homedir(), ".agent-eye", "profiles");

export const config = {
  browser: {
    headless: process.env.AGENT_EYE_HEADLESS !== "false",
    defaultNavigationTimeoutMs: Number(process.env.AGENT_EYE_NAV_TIMEOUT_MS ?? "30000"),
    profileRoot,
  },
  content: {
    defaultFormat: "simplified-html" as const,
    defaultMaxChars: Number(process.env.AGENT_EYE_MAX_CHARS ?? "50000"),
    defaultModel: (process.env.AGENT_EYE_MODEL ?? "default") as "deep-seek" | "llama2" | "default",
  },
  skill: {
    staleFocusedContentCharsThreshold: Number(process.env.AGENT_EYE_SKILL_STALE_FOCUSED_CHARS ?? "400"),
    staleSelectorMatchThreshold: Number(process.env.AGENT_EYE_SKILL_STALE_SELECTOR_MATCHES ?? "1"),
    staleFailureRefreshThreshold: Number(process.env.AGENT_EYE_SKILL_STALE_FAILURE_THRESHOLD ?? "2"),
  },
};
