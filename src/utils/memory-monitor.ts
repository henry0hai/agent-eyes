import v8 from "node:v8";

export interface MemoryStats {
  heapUsed: number;
  heapTotal: number;
  heapLimit: number;
  external: number;
  rss: number;
  percentage: number;
}

export interface MemoryAlert {
  level: "warning" | "critical";
  message: string;
  stats: MemoryStats;
}

const MEMORY_WARNING_THRESHOLD = 0.75;
// Note: browser automation (Playwright + Chromium) legitimately uses 80%+ heap.
// Set to 0.90 to avoid false positives. Run e2e tests with: npm run test:e2e
const MEMORY_CRITICAL_THRESHOLD = 0.90;

export function getMemoryStats(): MemoryStats {
  const mem = process.memoryUsage();
  const heapLimitBytes = v8.getHeapStatistics().heap_size_limit;
  const denominator = Math.max(mem.heapTotal, heapLimitBytes);
  const percentage = mem.heapUsed / denominator;

  return {
    heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
    heapTotal: Math.round(mem.heapTotal / 1024 / 1024),
    heapLimit: Math.round(heapLimitBytes / 1024 / 1024),
    external: Math.round(mem.external / 1024 / 1024),
    rss: Math.round(mem.rss / 1024 / 1024),
    percentage,
  };
}

export function checkMemoryHealth(): MemoryAlert | null {
  const stats = getMemoryStats();

  if (stats.percentage >= MEMORY_CRITICAL_THRESHOLD) {
    return {
      level: "critical",
      message: `Critical memory pressure: ${stats.heapUsed}MB / ${stats.heapLimit}MB heap limit (${(stats.percentage * 100).toFixed(1)}%)`,
      stats,
    };
  }

  if (stats.percentage >= MEMORY_WARNING_THRESHOLD) {
    return {
      level: "warning",
      message: `Memory warning: ${stats.heapUsed}MB / ${stats.heapLimit}MB heap limit (${(stats.percentage * 100).toFixed(1)}%)`,
      stats,
    };
  }

  return null;
}

export async function gracefulMemoryCleanup(
  onCleanup: () => Promise<void>,
): Promise<void> {
  const alert = checkMemoryHealth();
  if (alert && alert.level === "critical") {
    await onCleanup();
  }
}
