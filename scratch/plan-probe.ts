import { planGoal } from "../src/ai/goal-planner.js";
import { OllamaClient } from "../src/ai/ollama-client.js";

async function main() {
  const ollama = new OllamaClient();
  const plan = await planGoal({
    goal: "goto tuoitre.vn and summarize a list of 10 news items for me",
    model: process.env.OLLAMA_MODEL || "gemma4:e4b-it-q4_K_M",
    ollama,
  });
  console.log(JSON.stringify(plan.subTasks, null, 2));
}

main().catch((error) => {
  const err = error as Error;
  console.error(err?.message || String(error));
  process.exit(1);
});
