import os from "node:os";
import path from "node:path";
import type { ExtractCpuPriority } from "../shared/types";
import { getDownloadsWritingState, onDownloadsWritingChange, type DownloadsWritingState } from "./processing-budget";
import { applyProcessIoAndPagePriority, type WinIoPriorityOptions } from "./win-io-priority";

export interface ToolPriorityRequest extends WinIoPriorityOptions {
  cpuPriority?: string;
}

interface RunningTool {
  request: ToolPriorityRequest;
  followsDownloads: boolean;
  osPriority: number | null;
}

const CPU_BUDGET_PERCENT: Record<ExtractCpuPriority, number> = { high: 80, middle: 50, low: 25 };
const DOWNLOAD_AWARE_TOOL_NAMES = new Set(["rar", "unrar", "winrar", "7z", "7za", "ffmpeg", "ffprobe", "java", "javaw"]);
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

export function toolDiskPriority(downloads: DownloadsWritingState = getDownloadsWritingState()): Required<WinIoPriorityOptions> {
  return downloads === "idle"
    ? { ioPriority: "normal", pagePriority: 5 }
    : { ioPriority: "low", pagePriority: 1 };
}

export function isDownloadAwareTool(command: string): boolean {
  return DOWNLOAD_AWARE_TOOL_NAMES.has(path.basename(String(command || "")).toLowerCase().replace(/\.exe$/, ""));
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

function applyDiskPriority(pid: number, tool: RunningTool): void {
  const defaults: WinIoPriorityOptions = tool.followsDownloads ? toolDiskPriority() : {};
  const ioPriority = tool.request.ioPriority ?? defaults.ioPriority;
  const pagePriority = tool.request.pagePriority ?? defaults.pagePriority;
  if (ioPriority === undefined && pagePriority === undefined) return;
  void applyProcessIoAndPagePriority(pid, { ioPriority, pagePriority });
}

export function trackRunningTool(pid: number | undefined, command: string, request: ToolPriorityRequest): void {
  if (!pid || pid <= 0 || runningTools.has(pid)) return;
  const followsDownloads = request.cpuPriority !== undefined || isDownloadAwareTool(command);
  if (!followsDownloads && request.ioPriority === undefined && request.pagePriority === undefined) return;
  const tool: RunningTool = { request, followsDownloads, osPriority: null };
  runningTools.set(pid, tool);
  applyCpuPriority(pid, tool);
  applyDiskPriority(pid, tool);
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
  for (const [pid, tool] of runningTools) {
    if (!tool.followsDownloads) continue;
    applyCpuPriority(pid, tool);
    if (tool.request.ioPriority === undefined || tool.request.pagePriority === undefined) applyDiskPriority(pid, tool);
  }
});
