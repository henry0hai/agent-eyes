const BLOCKED_PATTERNS = [
  /window\./i,
  /document\./i,
  /eval\(/i,
  /Function\(/i,
  /localStorage/i,
  /sessionStorage/i,
  /location\./i,
  /fetch\(/i,
  /XMLHttpRequest/i,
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
