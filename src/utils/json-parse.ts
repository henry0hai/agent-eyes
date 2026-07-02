import { jsonrepair } from "jsonrepair";

function escapeUnescapedQuotesInStringValues(jsonStr: string): string {
  const regex = /:\s*"([\s\S]*?)"\s*(?=,\s*"[a-zA-Z0-9_-]+"\s*:|\s*\}\s*,\s*"|\s*\}\s*\}|\s*\}$)/g;
  return jsonStr.replace(regex, (match, content) => {
    const escapedContent = content.replace(/(?<!\\)"/g, '\\"');
    return ': "' + escapedContent + '"';
  });
}

export function cleanAndParseJson(raw: string): unknown {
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
  jsonSubStr = escapeUnescapedQuotesInStringValues(jsonSubStr);

  try {
    return JSON.parse(jsonSubStr);
  } catch {
    try {
      const repaired = jsonrepair(jsonSubStr);
      return JSON.parse(repaired);
    } catch {
      try {
        const escaped = jsonSubStr.replace(/"(?:\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"/g, (match) => {
          return match.replace(/[\x00-\x1f]/g, (ch) => {
            switch (ch) {
              case "\b":
                return "\\b";
              case "\t":
                return "\\t";
              case "\n":
                return "\\n";
              case "\f":
                return "\\f";
              case "\r":
                return "\\r";
              default:
                return "\\u" + ("0000" + ch.charCodeAt(0).toString(16)).slice(-4);
            }
          });
        });

        const repairedEscaped = jsonrepair(escaped);
        return JSON.parse(repairedEscaped);
      } catch (error: any) {
        throw new Error(`JSON repair failed. Raw error: ${error.message}`);
      }
    }
  }
}