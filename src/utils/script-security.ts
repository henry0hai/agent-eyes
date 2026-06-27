const BLOCKED_PATTERNS = [
  /document\.cookie/i,
  /eval\(/i,
  /Function\(/i,
  /fetch\(/i,
  /XMLHttpRequest/i,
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
