export type DomainPolicy = "allow" | "block";

export interface DomainSecurityConfig {
  mode: "allowlist" | "denylist" | "off";
  domains: Set<string>;
}

export function createDomainSecurityConfig(
  mode: "allowlist" | "denylist" | "off" = "off",
  domains: string[] = [],
): DomainSecurityConfig {
  return {
    mode,
    domains: new Set(domains.map((d) => d.toLowerCase().trim())),
  };
}

export function isDomainAllowed(url: string, config: DomainSecurityConfig): boolean {
  if (config.mode === "off") {
    return true;
  }

  let hostname: string;
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }

  let isMatch = false;
  for (const pattern of config.domains) {
    if (pattern === "*" || matchesDomainPattern(hostname, pattern)) {
      isMatch = true;
      break;
    }
  }

  if (config.mode === "allowlist") {
    return isMatch;
  } else if (config.mode === "denylist") {
    return !isMatch;
  }

  return true;
}

export function matchesDomainPattern(hostname: string, pattern: string): boolean {
  const regexPattern = pattern
    .toLowerCase()
    .replace(/\*/g, "[a-z0-9-]*")
    .replace(/\./g, "\\.");

  try {
    const regex = new RegExp(`^${regexPattern}$`);
    return regex.test(hostname.toLowerCase());
  } catch {
    return false;
  }
}
