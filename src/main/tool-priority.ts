import os from "node:os";
import type { ExtractCpuPriority } from "../shared/types";
import { getDownloadsWritingState, onDownloadsWritingChange, type DownloadsWritingState } from "./processing-budget";
import { applyProcessIoAndPagePriority, type WinIoPriorityOptions } from "./win-io-priority";

export interface ToolPriorityRequest extends WinIoPriorityOptions {
  cpuPriority?: string;
}

interface RunningTool {
  request: ToolPriorityRequest;
  osPriority: number | null;
}

const CPU_BUDGET_PERCENT: Record<ExtractCpuPriority, number> = { high: 80, middle: 50, low: 25 };
const runningTools = new Map<number, RunningTool>();

export function normalizeToolCpuPriority(priority?: string): ExtractCpuPriority {
  return priority === "high" || priority === "low" ? priority : "middle";
}

export function toolCpuBudgetPercent(priority?: string): number {
  return CPU_BUDGET_PERCENT[normalizeToolCpuPriority(priority)];
}

export function toolOsPriority(priority?: string, _downloads: DownloadsWritingState = getDownloadsWritingState()): number {
  const level = normalizeToolCpuPriority(priority);
  if (level === "low") return os.constants.priority.PRIORITY_LOW;
  if (level === "high") return os.constants.priority.PRIORITY_NORMAL;
  return os.constants.priority.PRIORITY_BELOW_NORMAL;
}

export function resolveToolDiskPriority(request: ToolPriorityRequest): WinIoPriorityOptions {
  if (request.ioPriority !== undefined || request.pagePriority !== undefined) {
    return {
      ioPriority: request.ioPriority,
      pagePriority: request.pagePriority,
      affinityMask: request.affinityMask
    };
  }
  if (request.cpuPriority !== undefined) {
    const level = normalizeToolCpuPriority(request.cpuPriority);
    return level === "low"
      ? { ioPriority: "low", pagePriority: 2, affinityMask: request.affinityMask }
      : { ioPriority: "normal", pagePriority: 5, affinityMask: request.affinityMask };
  }
  return request.affinityMask !== undefined ? { affinityMask: request.affinityMask } : {};
}

function applyCpuPriority(pid: number, tool: RunningTool): void {
  if (process.platform !== "win32" || tool.request.cpuPriority === undefined) return;
  const next = toolOsPriority(tool.request.cpuPriority);
  if (next === tool.osPriority) return;
  try {
    os.setPriority(pid, next);
    tool.osPriority = next;
  } catch {
  }
}

function applyDiskPriority(pid: number, request: ToolPriorityRequest): void {
  const resolved = resolveToolDiskPriority(request);
  if (resolved.ioPriority === undefined && resolved.pagePriority === undefined && resolved.affinityMask === undefined) return;
  void applyProcessIoAndPagePriority(pid, resolved);
}

export function trackRunningTool(pid: number | undefined, request: ToolPriorityRequest): void {
  if (!pid || pid <= 0 || runningTools.has(pid)) return;
  if (request.cpuPriority === undefined && request.ioPriority === undefined && request.pagePriority === undefined && request.affinityMask === undefined) return;
  const tool: RunningTool = { request, osPriority: null };
  runningTools.set(pid, tool);
  applyCpuPriority(pid, tool);
  applyDiskPriority(pid, request);
}

export function releaseRunningTool(pid: number | undefined): void {
  if (pid) runningTools.delete(pid);
}

export function changeRunningToolCpuPriority(pid: number | undefined, cpuPriority: string): void {
  const tool = pid ? runningTools.get(pid) : undefined;
  if (!pid || !tool) return;
  const prevDisk = resolveToolDiskPriority(tool.request);
  tool.request = { ...tool.request, cpuPriority };
  applyCpuPriority(pid, tool);
  if (tool.request.ioPriority === undefined && tool.request.pagePriority === undefined) {
    const nextDisk = resolveToolDiskPriority(tool.request);
    if (prevDisk.ioPriority !== nextDisk.ioPriority || prevDisk.pagePriority !== nextDisk.pagePriority) {
      applyDiskPriority(pid, tool.request);
    }
  }
}

export async function healProcessPriority(pid: number = process.pid): Promise<{ cpuHealed: boolean; diskHealed: boolean }> {
  if (process.platform !== "win32" || !Number.isInteger(pid) || pid <= 0) {
    return { cpuHealed: false, diskHealed: false };
  }
  let cpuHealed = false;
  try {
    if (os.getPriority(pid) > os.constants.priority.PRIORITY_NORMAL) {
      os.setPriority(pid, os.constants.priority.PRIORITY_NORMAL);
      cpuHealed = true;
    }
  } catch {
  }
  const diskHealed = await applyProcessIoAndPagePriority(pid, { ioPriority: "normal", pagePriority: 5 });
  return { cpuHealed, diskHealed };
}

export function runningToolCount(): number {
  return runningTools.size;
}

onDownloadsWritingChange(() => {
  for (const [pid, tool] of runningTools) applyCpuPriority(pid, tool);
});
