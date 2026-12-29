import { describe, expect, it } from "vitest";
import {
  isSameSpeedLimit,
  resolveEffectiveSpeedLimit,
  TransferSpeedAllocation,
  type DirectTransfer,
  type ProxyTransferLimits
} from "../src/main/transfer-speed-allocation";
import type { BandwidthScheduleEntry } from "../src/shared/types";

function rule(id: string, startHour: number, endHour: number, speedLimitKbps: number, enabled = true): BandwidthScheduleEntry {
  return { id, startHour, endHour, speedLimitKbps, enabled };
}

function resolve(hour: number, bandwidthSchedules: BandwidthScheduleEntry[], manualKbps = 0) {
  return resolveEffectiveSpeedLimit({ speedLimitEnabled: manualKbps > 0, speedLimitKbps: manualKbps, bandwidthSchedules }, hour);
}

describe("effective speed limit", () => {
  it("uses the manual limit only while it is switched on", () => {
    expect(resolve(12, [], 5_000)).toEqual({ kbps: 5_000, source: "manual" });
    expect(resolveEffectiveSpeedLimit({ speedLimitEnabled: false, speedLimitKbps: 5_000, bandwidthSchedules: [] }, 12)).toEqual({ kbps: 0, source: "off" });
    expect(resolveEffectiveSpeedLimit({ speedLimitEnabled: true, speedLimitKbps: 0, bandwidthSchedules: [] }, 12)).toEqual({ kbps: 0, source: "off" });
  });

  it.each([[21, "manual"], [22, "schedule"], [0, "schedule"], [5, "schedule"], [6, "manual"]])("lets a rule over midnight win at %i o'clock", (hour, source) => {
    expect(resolve(hour, [rule("nacht", 22, 6, 800)], 5_000).source).toBe(source);
  });

  it("lets an active rule win while the manual limit is switched off, also as unlimited", () => {
    expect(resolve(9, [rule("tag", 8, 18, 1_000)])).toEqual({ kbps: 1_000, source: "schedule", ruleId: "tag" });
    expect(resolve(9, [rule("frei", 8, 18, 0)], 5_000)).toEqual({ kbps: 0, source: "schedule", ruleId: "frei" });
  });

  it("takes the first matching rule and an all day rule only as a fallback", () => {
    const rules = [rule("aus", 0, 0, 100, false), rule("immer", 3, 3, 300), rule("spaeter", 5, 5, 500), rule("tag", 8, 18, 1_000), rule("mittag", 12, 13, 50)];
    expect(resolve(12, rules).ruleId).toBe("tag");
    expect(resolve(20, rules)).toEqual({ kbps: 300, source: "schedule", ruleId: "immer" });
  });

  it("compares limits by value", () => {
    expect(isSameSpeedLimit({ kbps: 1, source: "schedule", ruleId: "a" }, { kbps: 1, source: "schedule", ruleId: "a" })).toBe(true);
    expect(isSameSpeedLimit({ kbps: 1, source: "schedule", ruleId: "a" }, { kbps: 1, source: "schedule", ruleId: "b" })).toBe(false);
    expect(isSameSpeedLimit({ kbps: 1, source: "schedule", ruleId: "a" }, { kbps: 1, source: "manual" })).toBe(false);
  });
});

describe("distribution over running transfers", () => {
  function setup() {
    const proxyLimits: ProxyTransferLimits[] = [];
    const allocation = new TransferSpeedAllocation((limits) => { proxyLimits.push(limits); });
    const transfer = (): DirectTransfer & { sent: number[] } => {
      const sent: number[] = [];
      return { sent, setSpeedLimit: (bytesPerSecond) => { sent.push(bytesPerSecond); } };
    };
    return { allocation, transfer, proxyLimits, lastProxy: () => proxyLimits[proxyLimits.length - 1] };
  }

  it("divides a global limit by the streaming transfers and rebalances at start and end", () => {
    const { allocation, transfer } = setup();
    allocation.setLimit(900, false);
    const [first, second, third] = [transfer(), transfer(), transfer()];
    expect(allocation.beginDirect(first)).toBe(900);
    expect(allocation.beginDirect(second)).toBe(450);
    expect(allocation.beginDirect(third)).toBe(300);
    expect([first.sent, second.sent, third.sent]).toEqual([[450, 300], [300], []]);
    allocation.endDirect(second);
    allocation.endDirect(second);
    expect([first.sent, second.sent, third.sent]).toEqual([[450, 300, 450], [300], [450]]);
    allocation.setLimit(0, false);
    expect(first.sent.at(-1)).toBe(0);
    expect(second.sent).toEqual([300]);
  });

  it("sends nothing while neither the limit nor the mode changes", () => {
    const { allocation, transfer } = setup();
    allocation.setLimit(500, false);
    const only = transfer();
    allocation.beginDirect(only);
    allocation.setLimit(500, false);
    allocation.setLimit(500, true);
    expect(only.sent).toEqual([]);
  });

  it("gives every transfer the full limit per download and switches both proxy limits in one call", () => {
    const { allocation, transfer, proxyLimits, lastProxy } = setup();
    allocation.setLimit(600, false);
    expect(lastProxy()).toEqual({ globalBps: 600, perDownloadBps: 0 });
    const [first, second] = [transfer(), transfer()];
    allocation.beginDirect(first);
    allocation.beginDirect(second);
    const calls = proxyLimits.length;
    allocation.setLimit(600, true);
    expect(proxyLimits.length).toBe(calls + 1);
    expect(lastProxy()).toEqual({ globalBps: 0, perDownloadBps: 600 });
    expect([first.sent.at(-1), second.sent.at(-1)]).toEqual([600, 600]);
  });

  it("never lets direct and proxy transfers exceed the global limit together", () => {
    const { allocation, transfer, lastProxy } = setup();
    allocation.setLimit(1_000, false);
    const direct = transfer();
    const directShare = allocation.beginDirect(direct);
    expect(directShare).toBe(1_000);
    const endFirst = allocation.beginProxy();
    const endSecond = allocation.beginProxy();
    expect(direct.sent.at(-1)).toBe(333);
    expect(lastProxy()).toEqual({ globalBps: 666, perDownloadBps: 0 });
    endFirst();
    endFirst();
    expect(lastProxy()).toEqual({ globalBps: 500, perDownloadBps: 0 });
    endSecond();
    expect(direct.sent.at(-1)).toBe(1_000);
  });

  it("keeps a tiny limit limited and reports how long one chunk may take", () => {
    const { allocation, transfer } = setup();
    expect(allocation.getLongestProgressGapMs()).toBe(0);
    allocation.setLimit(1, false);
    expect(allocation.beginDirect(transfer())).toBe(1);
    expect(allocation.beginDirect(transfer())).toBe(1);
    allocation.setLimit(2_000, false);
    expect(allocation.getLongestProgressGapMs()).toBe(131_072);
  });
});
