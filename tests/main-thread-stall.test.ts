import { describe, expect, it } from "vitest";
import { formatMainThreadStall } from "../src/main/main-thread-stall";

const sample = { at: 10_000, elapsedMs: 5_000, timerDelayMs: 3_100, maxDelayMs: 3_200, cpuPercent: 80 };

describe("the log line about a blocked main thread", () => {
  it("names the blocking operations of the window with duration, count and place", () => {
    const line = formatMainThreadStall(sample, [
      { operation: "io.fs.readdirSync", startedAt: 6_000, durationMs: 900, callSite: ["scan (main.js:10:2)", "tick (main.js:20:4)", "run (main.js:30:1)"] },
      { operation: "io.fs.readdirSync", startedAt: 7_000, durationMs: 600, callSite: ["other (main.js:1:1)"] },
      { operation: "gc.major", startedAt: 8_000, durationMs: 200 }
    ]);

    expect(line).toBe("Hauptthread verzögert: maxDelayMs=3200, timerDelayMs=3100, cpuPercent=80, "
      + "blockierend=io.fs.readdirSync 1500 ms (2x, scan (main.js:10:2) < tick (main.js:20:4)); gc.major 200 ms (1x), nichtZugeordnetMs=1500");
  });

  it("ignores operations outside the window and counts nested ones once", () => {
    const line = formatMainThreadStall(sample, [
      { operation: "io.fs.statSync", startedAt: 1_000, durationMs: 500 },
      { operation: "settings.write", startedAt: 6_000, durationMs: 2_000 },
      { operation: "io.fs.writeFileSync", startedAt: 6_100, durationMs: 1_500 }
    ]);

    expect(line).not.toContain("statSync");
    expect(line).toContain("blockierend=settings.write 2000 ms (1x); io.fs.writeFileSync 1500 ms (1x), nichtZugeordnetMs=1200");
  });

  it("says so when nothing was recorded", () => {
    expect(formatMainThreadStall(sample, [])).toContain("blockierend=keine erfasste Operation, nichtZugeordnetMs=3200");
  });
});
