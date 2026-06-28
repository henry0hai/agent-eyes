import * as fs from "node:fs";
import { jsonrepair } from "jsonrepair";

function escapeUnescapedQuotesInStringValues(jsonStr: string): string {
  const regex = /:\s*"([\s\S]*?)"\s*(?=,\s*"[a-zA-Z0-9_-]+"\s*:|\s*\}\s*,\s*"|\s*\}\s*\}|\s*\}$)/g;
  return jsonStr.replace(regex, (match, content) => {
    // Escape any double quotes in content that are not already escaped
    const escapedContent = content.replace(/(?<!\\)"/g, '\\"');
    return `: "${escapedContent}"`;
  });
}

function cleanAndParseJson(raw: string): any {
  let cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  cleaned = cleaned
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/, "")
    .trim();
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    throw new Error(`No JSON found in raw text`);
  }
  
  let jsonSubStr = cleaned.slice(firstBrace, lastBrace + 1);
  
  // Apply our custom regex-based escaper first to fix unescaped double quotes inside string values
  jsonSubStr = escapeUnescapedQuotesInStringValues(jsonSubStr);
  
  // 1. Try standard JSON parse
  try {
    return JSON.parse(jsonSubStr);
  } catch (e1) {
    // 2. Try parsing with jsonrepair (fixes trailing commas, truncated brackets, single quotes)
    try {
      const repaired = jsonrepair(jsonSubStr);
      return JSON.parse(repaired);
    } catch (e2) {
      // 3. Fallback to escaping raw control characters
      try {
        let escaped = jsonSubStr.replace(/"(?:\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"/g, (match) => {
          return match.replace(/[\x00-\x1f]/g, (ch) => {
            switch (ch) {
              case "\b": return "\\b";
              case "\t": return "\\t";
              case "\n": return "\\n";
              case "\f": return "\\f";
              case "\r": return "\\r";
              default:
                return "\\u" + ("0000" + ch.charCodeAt(0).toString(16)).slice(-4);
            }
          });
        });
        const repairedEscaped = jsonrepair(escaped);
        return JSON.parse(repairedEscaped);
      } catch (e3: any) {
        throw new Error(`JSON repair failed. Raw error: ${e3.message}`);
      }
    }
  }
}

const file3 = fs.readFileSync("debug-json-failures/step-3-attempt-1.txt", "utf8");
const file4 = fs.readFileSync("debug-json-failures/step-4-attempt-1.txt", "utf8");

console.log("Testing file 3 (missing arguments key on complete action)...");
try {
  const res3 = cleanAndParseJson(file3);
  console.log("Success! Parsed action:", res3.action);
  console.log("Parsed reasoning:", res3.reasoning.slice(0, 100) + "...");
} catch (err: any) {
  console.error("Failed parsing file 3:", err.message);
}

console.log("\nTesting file 4 (unescaped quotes in string)...");
try {
  const res4 = cleanAndParseJson(file4);
  console.log("Success! Parsed action:", res4.action);
  console.log("Parsed reasoning:", res4.reasoning.slice(0, 100) + "...");
  console.log("Parsed answer snippet:", res4.arguments.answer.slice(0, 200) + "...");
} catch (err: any) {
  console.error("Failed parsing file 4:", err.message);
}
