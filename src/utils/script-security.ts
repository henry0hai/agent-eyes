const BLOCKED_PATTERNS = [
  /document\.cookie/i,
  /eval\(/i,
  // Function constructor — case-sensitive on purpose: the global Function is
  // always capitalized (`new Function(...)` or `Function(...)`), while the
  // `function` keyword is always lowercase. Using /i here caused legitimate
  // IIFE wrappers like `(function(){...})()` to be falsely blocked.
  /\bFunction\s*\(/,
  /WebSocket/i,
  /location\.replace/i,
  /location\.href\s*=/i,
  /navigator\.credentials/i,
];

export function isRestrictedScript(script: string): boolean {
  for (const pattern of BLOCKED_PATTERNS) {
    if (pattern.test(script)) {
      return true;
    }
  }

  return false;
}

export function getRestrictedScriptWarnings(script: string): string[] {
  const warnings: string[] = [];

  for (const pattern of BLOCKED_PATTERNS) {
    const match = script.match(pattern);
    if (match) {
      warnings.push(`Blocked API: ${match[0]}`);
    }
  }

  return warnings;
}
