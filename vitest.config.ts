import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Load .env before any test file so OLLAMA_MODEL, OLLAMA_BASE_URL,
    // AGENT_EYE_* etc. are available to all tests without manual imports.
    setupFiles: ["dotenv/config"],
  },
});
