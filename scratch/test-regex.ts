import * as fs from "node:fs";

function escapeUnescapedQuotesInStringValues(jsonStr: string): string {
  // Regex to match string values in JSON:
  // It starts with : followed by " and ends with " followed by either:
  // - a comma and a new key (e.g. , "key":)
  // - one or more closing braces and optionally commas/keys
  // - end of string
  const regex = /:\s*"([\s\S]*?)"\s*(?=,\s*"[a-zA-Z0-9_-]+"\s*:|\s*\}\s*,\s*"|\s*\}\s*\}|\s*\}$)/g;

  return jsonStr.replace(regex, (match, content) => {
    // Escape any double quotes in content that are not already escaped
    // Negative lookbehind (?<!\\) is supported in Node.js
    const escapedContent = content.replace(/(?<!\\)"/g, '\\"');
    return `: "${escapedContent}"`;
  });
}

const file4 = fs.readFileSync("debug-json-failures/step-4-attempt-1.txt", "utf8");

console.log("Original file 4 content:");
console.log(file4.slice(1150, 1400));

console.log("\nEscaping unescaped quotes...");
const escaped = escapeUnescapedQuotesInStringValues(file4);
console.log("Escaped string around same area:");
console.log(escaped.slice(1150, 1420));

try {
  const parsed = JSON.parse(escaped);
  console.log("\nSuccess! Parsed action:", parsed.action);
  console.log("Parsed answer snippet:", parsed.arguments.answer.slice(0, 150) + "...");
} catch (err: any) {
  console.error("\nFailed parsing escaped JSON:", err.message);
}
