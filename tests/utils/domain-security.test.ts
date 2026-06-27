import { describe, expect, it } from "vitest";
import {
  createDomainSecurityConfig,
  isDomainAllowed,
  matchesDomainPattern,
} from "../../src/utils/domain-security.js";

describe("domain-security", () => {
  it("allows all domains in off mode", () => {
    const config = createDomainSecurityConfig("off", []);
    expect(isDomainAllowed("https://example.com", config)).toBe(true);
    expect(isDomainAllowed("https://blocked.com", config)).toBe(true);
  });

  it("enforces allowlist mode", () => {
    const config = createDomainSecurityConfig("allowlist", ["example.com", "github.com"]);
    expect(isDomainAllowed("https://example.com", config)).toBe(true);
    expect(isDomainAllowed("https://github.com/path", config)).toBe(true);
    expect(isDomainAllowed("https://blocked.com", config)).toBe(false);
    expect(isDomainAllowed("https://EXAMPLE.COM", config)).toBe(true);
  });

  it("enforces denylist mode", () => {
    const config = createDomainSecurityConfig("denylist", ["malicious.com", "spam.net"]);
    expect(isDomainAllowed("https://example.com", config)).toBe(true);
    expect(isDomainAllowed("https://malicious.com", config)).toBe(false);
    expect(isDomainAllowed("https://spam.net/ad", config)).toBe(false);
  });

  it("handles invalid URLs gracefully", () => {
    const config = createDomainSecurityConfig("allowlist", ["example.com"]);
    expect(isDomainAllowed("not-a-url", config)).toBe(false);
    expect(isDomainAllowed("", config)).toBe(false);
  });

  it("matches domain patterns with wildcards", () => {
    expect(matchesDomainPattern("api.example.com", "api.example.com")).toBe(true);
    expect(matchesDomainPattern("sub.example.com", "*.example.com")).toBe(true);
    expect(matchesDomainPattern("example.com", "*.example.com")).toBe(false);
    expect(matchesDomainPattern("EXAMPLE.COM", "example.com")).toBe(true);
  });

  it("is case-insensitive", () => {
    const config = createDomainSecurityConfig("allowlist", ["Example.COM"]);
    expect(isDomainAllowed("https://example.com", config)).toBe(true);
    expect(isDomainAllowed("https://EXAMPLE.COM", config)).toBe(true);
  });
});
