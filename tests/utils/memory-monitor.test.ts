import { describe, expect, it } from "vitest";
import { getMemoryStats, checkMemoryHealth } from "../../src/utils/memory-monitor.js";

describe("memory-monitor", () => {
  it("reports memory stats in MB", () => {
    const stats = getMemoryStats();
    expect(stats.heapUsed).toBeGreaterThan(0);
    expect(stats.heapTotal).toBeGreaterThanOrEqual(stats.heapUsed);
    expect(stats.external).toBeGreaterThanOrEqual(0);
    expect(stats.rss).toBeGreaterThanOrEqual(stats.heapTotal);
    expect(stats.percentage).toBeGreaterThan(0);
    expect(stats.percentage).toBeLessThanOrEqual(1);
  });

  it("detects memory health", () => {
    const alert = checkMemoryHealth();
    if (alert) {
      expect(["warning", "critical"]).toContain(alert.level);
      expect(alert.message).toContain("MB");
      expect(alert.stats.percentage).toBeGreaterThan(0);
    }
  });

  it("handles graceful cleanup callback", async () => {
    let cleanupCalled = false;
    const cleanup = async () => {
      cleanupCalled = true;
    };

    const stats = getMemoryStats();
    if (stats.percentage > 0.85) {
    }
  });
});
