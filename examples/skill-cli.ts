#!/usr/bin/env node
/**
 * Skill CLI — manage learned domain skills stored in ./agent-skills/
 *
 * Usage:
 *   npx tsx examples/skill-cli.ts list
 *   npx tsx examples/skill-cli.ts show <domain>
 *   npx tsx examples/skill-cli.ts delete <domain>
 *   npx tsx examples/skill-cli.ts refresh <url>   (re-runs browser_analyze_page)
 */

import { SkillManager } from "../src/ai/skill-manager.js";

const args = process.argv.slice(2);
const command = args[0];
const target = args[1];

const manager = new SkillManager();

function printTable(skills: ReturnType<SkillManager["listSkills"]>) {
  if (skills.length === 0) {
    console.log("No skills found. Run the agent on a new page to learn skills.");
    return;
  }
  console.log(`\n🎓 Learned Domain Skills (${skills.length}):`);
  console.log("─".repeat(80));
  console.log(
    `${"Domain".padEnd(30)} ${"Patterns".padEnd(8)} ${"Uses".padEnd(6)} ${"Learned At".padEnd(25)}`
  );
  console.log("─".repeat(80));
  for (const skill of skills) {
    console.log(
      `${skill.domain.padEnd(30)} ${String(skill.patterns.length).padEnd(8)} ${String(skill.successCount ?? 0).padEnd(6)} ${skill.learnedAt}`
    );
  }
  console.log("─".repeat(80));
}

switch (command) {
  case "list": {
    const skills = manager.listSkills();
    printTable(skills);
    break;
  }

  case "show": {
    if (!target) {
      console.error("Usage: skill-cli.ts show <domain>");
      process.exit(1);
    }
    const skill = manager.showSkill(target);
    if (!skill) {
      console.error(`No skill found for domain: "${target}"`);
      process.exit(1);
    }
    console.log(JSON.stringify(skill, null, 2));
    break;
  }

  case "delete": {
    if (!target) {
      console.error("Usage: skill-cli.ts delete <domain>");
      process.exit(1);
    }
    const deleted = manager.deleteSkill(target);
    if (deleted) {
      console.log(`✅ Deleted skill for "${target}"`);
    } else {
      console.error(`No skill found for "${target}"`);
      process.exit(1);
    }
    break;
  }

  case "refresh": {
    if (!target) {
      console.error("Usage: skill-cli.ts refresh <url>");
      process.exit(1);
    }
    console.log(`To refresh skill for ${target}:`);
    console.log(`  npx tsx examples/general-agent-client.ts "analyze ${target}" --force-reanalyze`);
    console.log(`Or run the agent with --force-reanalyze flag (coming soon).`);
    break;
  }

  default: {
    console.log(`
Skill CLI — manage agent-eyes learned domain skills

Commands:
  list                    Show all learned skills
  show <domain>           Show full skill JSON for a domain (e.g. vnexpress.net)
  delete <domain>         Remove a learned skill to force re-learning
  refresh <url>           Instructions to refresh a skill

Examples:
  npx tsx examples/skill-cli.ts list
  npx tsx examples/skill-cli.ts show vnexpress.net
  npx tsx examples/skill-cli.ts delete vnexpress.net
    `);
    break;
  }
}
