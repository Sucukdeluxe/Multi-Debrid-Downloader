import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const applied = vi.hoisted(() => [] as Array<{ pid: number; ioPriority?: string; pagePriority?: number; affinityMask?: number }>);
vi.mock("../src/main/win-io-priority", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/main/win-io-priority")>();
  return {
    ...actual,
    applyProcessIoAndPagePriority: async (pid: number, options: { ioPriority?: string; pagePriority?: number; affinityMask?: number }) => {
      applied.push({ pid, ...options });
      return true;
    }
  };
});

const { PRIORITY_BELOW_NORMAL, PRIORITY_LOW, PRIORITY_NORMAL } = os.constants.priority;

describe("priority of extraction tools", () => {
  let tools: typeof import("../src/main/tool-priority");
  let budget: typeof import("../src/main/processing-budget");
  let winIo: typeof import("../src/main/win-io-priority");
  let osPriorities: Array<[number, number]>;
  let currentPidPriority: number;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    applied.length = 0;
    osPriorities = [];
    currentPidPriority = PRIORITY_NORMAL;
    vi.spyOn(os, "getPriority").mockImplementation(() => currentPidPriority);
    vi.spyOn(os, "setPriority").mockImplementation(((pid: number, priority: number) => {
      osPriorities.push([pid, priority]);
    }) as typeof os.setPriority);
    budget = await import("../src/main/processing-budget");
    winIo = await import("../src/main/win-io-priority");
    tools = await import("../src/main/tool-priority");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const reportNoDownloads = async (): Promise<void> => {
    budget.setDownloadsWriting(false);
    await vi.advanceTimersByTimeAsync(3_100);
  };

  it("uses the same share for the label and the code and treats unknown names as middle", () => {
    expect(["high", "middle", "low", "below_normal", undefined].map(priority => tools.toolCpuBudgetPercent(priority))).toEqual([80, 50, 25, 50, 50]);
  });

  it("keeps high at normal CPU priority even while downloads are written", async () => {
    expect(tools.toolOsPriority("high")).toBe(PRIORITY_NORMAL);
    budget.setDownloadsWriting(true);
    expect(["high", "middle", "low"].map(priority => tools.toolOsPriority(priority))).toEqual([PRIORITY_NORMAL, PRIORITY_BELOW_NORMAL, PRIORITY_LOW]);
    await reportNoDownloads();
    expect(["high", "middle", "low"].map(priority => tools.toolOsPriority(priority))).toEqual([PRIORITY_NORMAL, PRIORITY_BELOW_NORMAL, PRIORITY_LOW]);
  });

  it("explicitly applies normal I/O and page priority for high and middle, low for low, and preserves explicit overrides", async () => {
    budget.setDownloadsWriting(true);
    tools.trackRunningTool(11, {});
    tools.trackRunningTool(12, { cpuPriority: "high", affinityMask: 1 });
    tools.trackRunningTool(13, { cpuPriority: "middle" });
    tools.trackRunningTool(14, { cpuPriority: "low" });
    tools.trackRunningTool(15, { cpuPriority: "low", ioPriority: "very_low", pagePriority: 1 });
    expect(applied).toEqual([
      { pid: 12, ioPriority: "normal", pagePriority: 5, affinityMask: 1 },
      { pid: 13, ioPriority: "normal", pagePriority: 5, affinityMask: undefined },
      { pid: 14, ioPriority: "low", pagePriority: 2, affinityMask: undefined },
      { pid: 15, ioPriority: "very_low", pagePriority: 1, affinityMask: undefined }
    ]);
  });

  it("updates CPU and disk priority when tool priority changes and ignores released or untracked tools", async () => {
    tools.trackRunningTool(21, { cpuPriority: "high" });
    tools.trackRunningTool(22, { cpuPriority: "high" });
    tools.trackRunningTool(23, { ioPriority: "very_low", pagePriority: 1 });
    tools.trackRunningTool(24, {});
    tools.releaseRunningTool(22);
    expect(tools.runningToolCount()).toBe(2);
    osPriorities.length = 0;
    applied.length = 0;
    tools.changeRunningToolCpuPriority(21, "high");
    expect(applied).toEqual([]);
    tools.changeRunningToolCpuPriority(21, "low");
    tools.changeRunningToolCpuPriority(22, "low");
    tools.changeRunningToolCpuPriority(23, "high");
    if (process.platform === "win32") {
      expect(osPriorities).toEqual([[21, PRIORITY_LOW], [23, PRIORITY_NORMAL]]);
    }
    expect(applied).toEqual([{ pid: 21, ioPriority: "low", pagePriority: 2, affinityMask: undefined }]);
  });

  it("heals inherited below-normal CPU and low I/O/page priority back to normal on Windows", async () => {
    currentPidPriority = PRIORITY_BELOW_NORMAL;
    const healed = await tools.healProcessPriority(4242);
    if (process.platform === "win32") {
      expect(healed).toEqual({ cpuHealed: true, diskHealed: true });
      expect(osPriorities).toEqual([[4242, PRIORITY_NORMAL]]);
      expect(applied).toEqual([{ pid: 4242, ioPriority: "normal", pagePriority: 5 }]);
    } else {
      expect(healed).toEqual({ cpuHealed: false, diskHealed: false });
    }

    osPriorities.length = 0;
    applied.length = 0;
    currentPidPriority = PRIORITY_NORMAL;
    const alreadyNormal = await tools.healProcessPriority(4242);
    if (process.platform === "win32") {
      expect(alreadyNormal).toEqual({ cpuHealed: false, diskHealed: true });
      expect(osPriorities).toEqual([]);
      expect(applied).toEqual([{ pid: 4242, ioPriority: "normal", pagePriority: 5 }]);
    }
  });

  it("assigns deterministic physical-core affinity masks and reuses released slots", () => {
    expect(winIo.selectSingleCoreAffinityMask(0, 1)).toBeUndefined();
    expect([0, 1, 2].map(slot => winIo.selectSingleCoreAffinityMask(slot, 2))).toEqual([1, 2, 1]);
    expect([0, 1, 2, 3, 4].map(slot => winIo.selectSingleCoreAffinityMask(slot, 8))).toEqual([1, 4, 16, 64, 1]);
    expect([0, 1, 2].map(slot => winIo.selectSingleCoreAffinityMask(slot, 4))).toEqual([1, 4, 1]);

    const first = winIo.acquireAffinitySlot(8);
    const second = winIo.acquireAffinitySlot(8);
    expect(first.slot).toBe(0);
    expect(second.slot).toBe(1);
    if (process.platform === "win32") {
      expect(first.mask).toBe(1);
      expect(second.mask).toBe(4);
    }
    first.release();
    const third = winIo.acquireAffinitySlot(8);
    expect(third.slot).toBe(0);
    if (process.platform === "win32") expect(third.mask).toBe(1);
    second.release();
    third.release();
  });
});

describe("threads of an extraction tool", () => {
  it("never falls to a single thread on machines with four or more cores", async () => {
    const { computeExtractorThreadCount } = await import("../src/main/extractor");
    expect([4, 6, 8, 12].map(cores => computeExtractorThreadCount(cores, true, "high", 3))).toEqual([2, 2, 2, 2]);
    expect(computeExtractorThreadCount(2, true, "high", 2)).toBe(1);
  });

  it("uses the full share without downloads", async () => {
    const { computeExtractorThreadCount } = await import("../src/main/extractor");
    expect(computeExtractorThreadCount(8, false, "high", 1)).toBe(6);
    expect(computeExtractorThreadCount(10, false, "high", 1)).toBe(8);
    expect(computeExtractorThreadCount(8, true, "high", 1)).toBe(4);
  });

  it("follows the download signal instead of the kind of extraction once it is known", async () => {
    vi.useFakeTimers();
    vi.resetModules();
    try {
      vi.spyOn(os, "cpus").mockReturnValue(Array.from({ length: 32 }, () => ({}) as os.CpuInfo));
      const budget = await import("../src/main/processing-budget");
      const { buildExternalExtractArgs } = await import("../src/main/extractor");
      const threads = (hybrid: boolean): string | undefined =>
        buildExternalExtractArgs("Rar.exe", "a.rar", "C:\\ziel", "overwrite", "", true, hybrid).find(arg => arg.startsWith("-mt"));
      const beforeReport = [threads(true), threads(false)];
      budget.setDownloadsWriting(false);
      await vi.advanceTimersByTimeAsync(3_100);
      const idle = [threads(true), threads(false)];
      budget.setDownloadsWriting(true);
      expect({ beforeReport, idle, writing: [threads(true), threads(false)] }).toEqual({
        beforeReport: ["-mt12", "-mt16"], idle: ["-mt16", "-mt16"], writing: ["-mt12", "-mt12"]
      });
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});
