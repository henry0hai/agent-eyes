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

  const isInSet = config.domains.has(hostname);

  if (config.mode === "allowlist") {
    return isInSet;
  } else if (config.mode === "denylist") {
    return !isInSet;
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
