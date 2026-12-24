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

export function toolOsPriority(priority?: string, downloads: DownloadsWritingState = getDownloadsWritingState()): number {
  const level = normalizeToolCpuPriority(priority);
  if (level === "low") return os.constants.priority.PRIORITY_LOW;
  if (level === "high" && downloads === "idle") return os.constants.priority.PRIORITY_NORMAL;
  return os.constants.priority.PRIORITY_BELOW_NORMAL;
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

function applyDiskPriority(pid: number, { ioPriority, pagePriority }: ToolPriorityRequest): void {
  if (ioPriority === undefined && pagePriority === undefined) return;
  void applyProcessIoAndPagePriority(pid, { ioPriority, pagePriority });
}

export function trackRunningTool(pid: number | undefined, request: ToolPriorityRequest): void {
  if (!pid || pid <= 0 || runningTools.has(pid)) return;
  if (request.cpuPriority === undefined && request.ioPriority === undefined && request.pagePriority === undefined) return;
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
  tool.request = { ...tool.request, cpuPriority };
  applyCpuPriority(pid, tool);
}

export function runningToolCount(): number {
  return runningTools.size;
}

onDownloadsWritingChange(() => {
  for (const [pid, tool] of runningTools) applyCpuPriority(pid, tool);
});
