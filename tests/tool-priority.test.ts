import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const applied = vi.hoisted(() => [] as Array<{ pid: number; ioPriority?: string; pagePriority?: number }>);
vi.mock("../src/main/win-io-priority", () => ({
  applyProcessIoAndPagePriority: async (pid: number, options: { ioPriority?: string; pagePriority?: number }) => {
    applied.push({ pid, ...options });
    return true;
  }
}));

const { PRIORITY_BELOW_NORMAL, PRIORITY_LOW, PRIORITY_NORMAL } = os.constants.priority;

describe("priority of extraction tools", () => {
  let tools: typeof import("../src/main/tool-priority");
  let budget: typeof import("../src/main/processing-budget");
  let osPriorities: Array<[number, number]>;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    applied.length = 0;
    osPriorities = [];
    vi.spyOn(os, "setPriority").mockImplementation(((pid: number, priority: number) => {
      osPriorities.push([pid, priority]);
    }) as typeof os.setPriority);
    budget = await import("../src/main/processing-budget");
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

  it("raises the class of high only while nothing is downloaded", async () => {
    expect(tools.toolOsPriority("high")).toBe(PRIORITY_BELOW_NORMAL);
    await reportNoDownloads();
    expect(["high", "middle", "low"].map(priority => tools.toolOsPriority(priority))).toEqual([PRIORITY_NORMAL, PRIORITY_BELOW_NORMAL, PRIORITY_LOW]);
    budget.setDownloadsWriting(true);
    expect(tools.toolOsPriority("high")).toBe(PRIORITY_BELOW_NORMAL);
  });

  it("gives repairs and extractions the same disk priority", () => {
    tools.trackRunningTool(11, "C:\\WinRAR\\Rar.exe", {});
    tools.trackRunningTool(12, "ffmpeg", { cpuPriority: "middle" });
    expect(applied).toEqual([
      { pid: 11, ioPriority: "low", pagePriority: 1 },
      { pid: 12, ioPriority: "low", pagePriority: 1 }
    ]);
  });

  it("changes running tools once per change and leaves finished, fixed and foreign processes alone", async () => {
    tools.trackRunningTool(21, "Rar.exe", { cpuPriority: "high" });
    tools.trackRunningTool(22, "Rar.exe", { cpuPriority: "high" });
    tools.trackRunningTool(23, "node.exe", { ioPriority: "very_low", pagePriority: 1 });
    tools.trackRunningTool(24, "taskkill", {});
    tools.releaseRunningTool(22);
    expect(tools.runningToolCount()).toBe(2);
    applied.length = 0;
    osPriorities.length = 0;
    await reportNoDownloads();
    expect(applied).toEqual([{ pid: 21, ioPriority: "normal", pagePriority: 5 }]);
    if (process.platform === "win32") expect(osPriorities).toEqual([[21, PRIORITY_NORMAL]]);
    budget.setDownloadsWriting(true);
    budget.setDownloadsWriting(true);
    expect(applied).toEqual([{ pid: 21, ioPriority: "normal", pagePriority: 5 }, { pid: 21, ioPriority: "low", pagePriority: 1 }]);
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
