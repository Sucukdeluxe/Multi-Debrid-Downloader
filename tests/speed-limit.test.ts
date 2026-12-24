import { applyAuthoritativeAccountUpdate, mergeSnapshotWireState } from "../src/renderer/App";
import { createVisualFixture } from "./visual/fixtures";
import { describe, expect, it } from "vitest";
import {
  SPEED_LIMIT_DEFAULT_KBPS,
  describeSpeedLimit,
  findActiveSpeedRule,
  formatSpeedLimitInput,
  parseSpeedLimitInput,
  speedLimitTogglePatch,
  stepSpeedLimitKbps,
  type SpeedLimitSettings
} from "../src/renderer/speed-limit";
import type { BandwidthScheduleEntry } from "../src/shared/types";

const rule = (startHour: number, endHour: number, speedLimitKbps: number, enabled = true): BandwidthScheduleEntry => ({ id: `${startHour}-${endHour}`, startHour, endHour, speedLimitKbps, enabled });
const settings = (change: Partial<SpeedLimitSettings> = {}): SpeedLimitSettings => ({ bandwidthSchedules: [], speedLimitEnabled: true, speedLimitKbps: 5000, speedLimitMode: "global", ...change });

describe("speed limit input", () => {
  it.each([["5", 5000], ["5,5", 5500], ["0.25", 250], ["", 0], ["  ", 0], ["0", 0], ["9000", 500_000], ["-1", null], ["abc", null]])("reads %j as %j kB/s", (text, kbps) => {
    expect(parseSpeedLimitInput(text)).toBe(kbps);
  });

  it("never turns a tiny typed value into unlimited and shows what it saved", () => {
    const kbps = parseSpeedLimitInput("0.0004")!;
    expect(kbps).toBeGreaterThan(0);
    expect(formatSpeedLimitInput(kbps)).toBe("0.01");
  });

  it("uses 1 MB/s = 1000 kB/s in both directions", () => {
    expect(formatSpeedLimitInput(5000)).toBe("5");
    expect(formatSpeedLimitInput(12_288)).toBe("12.29");
    expect(parseSpeedLimitInput(formatSpeedLimitInput(12_000))).toBe(12_000);
  });
});

describe("speed limit steps", () => {
  it("moves by exactly 1 MB/s above 1 MB/s", () => {
    expect(stepSpeedLimitKbps(5000, 1)).toBe(6000);
    expect(stepSpeedLimitKbps(5000, -1)).toBe(4000);
    expect(stepSpeedLimitKbps(5500, -1)).toBe(4500);
    expect(stepSpeedLimitKbps(500_000, 1)).toBe(500_000);
  });

  it("gets finer below 1 MB/s and never steps down to unlimited", () => {
    expect(stepSpeedLimitKbps(1500, -1)).toBe(1000);
    let kbps = 1000;
    const seen: number[] = [];
    for (let step = 0; step < 12; step += 1) seen.push(kbps = stepSpeedLimitKbps(kbps, -1));
    expect(seen).toEqual([900, 800, 700, 600, 500, 400, 300, 200, 100, 100, 100, 100]);
    expect(stepSpeedLimitKbps(50, -1)).toBe(50);
    expect(stepSpeedLimitKbps(950, 1)).toBe(1000);
  });

  it("starts at 1 MB/s from an empty limit and leaves it empty when stepping down", () => {
    expect(stepSpeedLimitKbps(0, 1)).toBe(1000);
    expect(stepSpeedLimitKbps(0, -1)).toBe(0);
  });
});

describe("switching the limit on", () => {
  it("adds a usable value only when none is set", () => {
    expect(speedLimitTogglePatch(true, 0)).toEqual({ speedLimitEnabled: true, speedLimitKbps: SPEED_LIMIT_DEFAULT_KBPS });
    expect(speedLimitTogglePatch(true, 3000)).toEqual({ speedLimitEnabled: true });
    expect(speedLimitTogglePatch(false, 0)).toEqual({ speedLimitEnabled: false });
  });
});

describe("the limit that applies right now", () => {
  it("picks the same rule as the download manager", () => {
    const rules = [rule(0, 0, 9000), rule(8, 17, 1000, false), rule(22, 6, 2000), rule(5, 9, 3000)];
    expect(findActiveSpeedRule(rules, 23)?.index).toBe(2);
    expect(findActiveSpeedRule(rules, 5)?.index).toBe(2);
    expect(findActiveSpeedRule(rules, 6)?.index).toBe(3);
    expect(findActiveSpeedRule(rules, 9)?.index).toBe(0);
    expect(findActiveSpeedRule(rules.slice(1), 9)).toBeNull();
  });

  it("names the manual limit, also per download", () => {
    expect(describeSpeedLimit(settings(), 12, "de")).toBe("Aktuell höchstens 5 MB/s.");
    expect(describeSpeedLimit(settings({ speedLimitKbps: 2500, speedLimitMode: "per_download" }), 12, "de")).toBe("Aktuell höchstens 2,5 MB/s pro Download.");
    expect(describeSpeedLimit(settings({ speedLimitKbps: 2500, speedLimitMode: "per_download" }), 12, "en")).toBe("Currently at most 2.5 MB/s per download.");
  });

  it("says that an empty limit means unlimited", () => {
    expect(describeSpeedLimit(settings({ speedLimitKbps: 0 }), 12, "de")).toBe("Aktuell kein Limit: 0 oder ein leeres Feld bedeutet unbegrenzt.");
    expect(describeSpeedLimit(settings({ speedLimitKbps: 0 }), 12, "en")).toBe("Currently no limit: 0 or an empty field means unlimited.");
    expect(describeSpeedLimit(settings({ speedLimitEnabled: false }), 12, "de")).toBe("Aktuell kein Limit.");
  });

  it("names the active rule, its value and its priority even when the manual limit is off", () => {
    const night = settings({ speedLimitEnabled: false, bandwidthSchedules: [rule(22, 6, 2000)] });
    expect(describeSpeedLimit(night, 23, "de")).toBe("Zeitregel 1 (22 bis 6 Uhr) gilt gerade: höchstens 2 MB/s. Sie hat Vorrang vor dem Limit hier.");
    expect(describeSpeedLimit(night, 23, "en")).toBe("Schedule rule 1 (22:00 to 6:00) applies now: at most 2 MB/s. It overrides the limit set here.");
    expect(describeSpeedLimit(night, 12, "de")).toBe("Aktuell kein Limit.");
    expect(describeSpeedLimit(settings({ bandwidthSchedules: [rule(3, 3, 0)] }), 12, "de")).toBe("Zeitregel 1 (ganztägig) gilt gerade: kein Limit. Sie hat Vorrang vor dem Limit hier.");
  });
});

describe("speed limit reported by the download process", () => {
  const night = settings({ bandwidthSchedules: [rule(8, 10, 9000, false), rule(22, 6, 2000)] });

  it("is shown instead of the own calculation", () => {
    expect(describeSpeedLimit(settings(), 12, "de", { kbps: 3000, source: "manual" })).toBe("Aktuell höchstens 3 MB/s.");
    expect(describeSpeedLimit(settings(), 12, "de", { kbps: 0, source: "off" })).toBe("Aktuell kein Limit.");
    expect(describeSpeedLimit(night, 12, "de", { kbps: 2000, source: "schedule", ruleId: "22-6" })).toBe("Zeitregel 2 (22 bis 6 Uhr) gilt gerade: höchstens 2 MB/s. Sie hat Vorrang vor dem Limit hier.");
    expect(describeSpeedLimit(night, 23, "de", { kbps: 5000, source: "manual" })).toBe("Aktuell höchstens 5 MB/s.");
    expect(describeSpeedLimit(settings({ speedLimitKbps: 0 }), 12, "de", { kbps: 0, source: "off" })).toBe("Aktuell kein Limit: 0 oder ein leeres Feld bedeutet unbegrenzt.");
  });

  it("names a rule that the settings no longer contain without inventing a number", () => {
    expect(describeSpeedLimit(settings(), 12, "de", { kbps: 2000, source: "schedule", ruleId: "gone" })).toBe("Eine Zeitregel gilt gerade: höchstens 2 MB/s. Sie hat Vorrang vor dem Limit hier.");
    expect(describeSpeedLimit(settings(), 12, "en", { kbps: 0, source: "schedule" })).toBe("A schedule rule applies now: no limit. It overrides the limit set here.");
  });

  it.each([12, 23])("reads the same as the own calculation at %i o'clock", (hour) => {
    for (const language of ["de", "en"] as const) {
      const active = hour === 23;
      expect(describeSpeedLimit(night, hour, language, active ? { kbps: 2000, source: "schedule", ruleId: "22-6" } : { kbps: 5000, source: "manual" })).toBe(describeSpeedLimit(night, hour, language));
    }
  });

  it("is dropped as soon as newer settings arrive without it", () => {
    const { snapshot } = createVisualFixture("dense");
    const reported = { ...snapshot, settingsVersion: 1, effectiveSpeedLimit: { kbps: 5000, source: "manual" as const } };
    const saved = applyAuthoritativeAccountUpdate(reported, { settings: { ...snapshot.settings, speedLimitKbps: 2000 }, settingsVersion: 2 });
    expect(saved.effectiveSpeedLimit).toBeUndefined();
    expect(mergeSnapshotWireState(saved, reported).effectiveSpeedLimit).toBeUndefined();
    expect(mergeSnapshotWireState(saved, { ...reported, settingsVersion: 2 }).effectiveSpeedLimit).toEqual({ kbps: 5000, source: "manual" });
  });
});
