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
    /**
     * Multiplier for ANALYSIS_CHUNK_CHARS when extracting focused content from
     * matched selectors. Default 4 = 128K chars (was 2 = 64K). Larger values
     * capture more items per page but increase RAM and processing time.
     */
    focusedContentChunkMultiplier: Number(process.env.AGENT_EYE_FOCUSED_CONTENT_MULTIPLIER ?? "4"),
    /**
     * Spill very large focused content to a temp file and return only a preview
     * in MCP payload. This keeps prompt assembly stable on huge pages.
     */
    focusedContentSpillToDisk: process.env.AGENT_EYE_FOCUSED_CONTENT_SPILL_TO_DISK !== "false",
    focusedContentSpillThresholdChars: Number(process.env.AGENT_EYE_FOCUSED_CONTENT_SPILL_THRESHOLD_CHARS ?? "120000"),
    focusedContentPayloadPreviewChars: Number(process.env.AGENT_EYE_FOCUSED_CONTENT_PAYLOAD_PREVIEW_CHARS ?? "12000"),
    /**
     * Prompt-side focused-content budget controls used by the general agent.
     */
    focusedContentPromptChars: Number(process.env.AGENT_EYE_FOCUSED_CONTENT_PROMPT_CHARS ?? "16000"),
    focusedContentPromptChunkChars: Number(process.env.AGENT_EYE_FOCUSED_CONTENT_PROMPT_CHUNK_CHARS ?? "4000"),
    focusedContentPromptMaxChunks: Number(process.env.AGENT_EYE_FOCUSED_CONTENT_PROMPT_MAX_CHUNKS ?? "4"),
  },
  skill: {
    staleFocusedContentCharsThreshold: Number(process.env.AGENT_EYE_SKILL_STALE_FOCUSED_CHARS ?? "400"),
    staleSelectorMatchThreshold: Number(process.env.AGENT_EYE_SKILL_STALE_SELECTOR_MATCHES ?? "1"),
    staleFailureRefreshThreshold: Number(process.env.AGENT_EYE_SKILL_STALE_FAILURE_THRESHOLD ?? "2"),
  },
};
