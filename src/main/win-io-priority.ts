import childProcess, { type ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";

export type WinIoPriority = "very_low" | "low" | "normal";

export interface WinIoPriorityOptions {
  ioPriority?: WinIoPriority;
  pagePriority?: number;
  affinityMask?: number;
}

interface PendingRequest {
  id: number;
  pid: number;
  ioValue: number;
  pageValue: number;
  affinityValue: number;
  retriesLeft: number;
  resolve: (ok: boolean) => void;
}

const HELPER_SCRIPT = [
  "$ProgressPreference = 'SilentlyContinue'",
  "$ErrorActionPreference = 'SilentlyContinue'",
  "Add-Type -Namespace Mdd -Name IoPrio -MemberDefinition @'",
  '[DllImport("kernel32.dll", SetLastError = true)]',
  "public static extern System.IntPtr OpenProcess(uint access, bool inherit, int pid);",
  '[DllImport("kernel32.dll", SetLastError = true)]',
  "public static extern bool CloseHandle(System.IntPtr h);",
  '[DllImport("ntdll.dll")]',
  "public static extern int NtSetInformationProcess(System.IntPtr h, int infoClass, ref int info, int length);",
  '[DllImport("kernel32.dll", SetLastError = true)]',
  "public static extern bool SetProcessInformation(System.IntPtr h, int infoClass, ref int info, int length);",
  '[DllImport("kernel32.dll", SetLastError = true)]',
  "public static extern bool SetProcessAffinityMask(System.IntPtr h, System.UIntPtr mask);",
  "'@",
  '[Console]::Out.WriteLine("READY")',
  "[Console]::Out.Flush()",
  "while ($true) {",
  "  $line = [Console]::In.ReadLine()",
  "  if ($null -eq $line) { break }",
  "  $parts = $line.Split(' ')",
  "  if ($parts.Length -lt 4) { continue }",
  "  $id = $parts[0]",
  "  $pidVal = 0",
  "  $ioVal = -1",
  "  $pageVal = -1",
  "  $affVal = [uint64]0",
  "  [void][int]::TryParse($parts[1], [ref]$pidVal)",
  "  [void][int]::TryParse($parts[2], [ref]$ioVal)",
  "  [void][int]::TryParse($parts[3], [ref]$pageVal)",
  "  if ($parts.Length -ge 5) { [void][uint64]::TryParse($parts[4], [ref]$affVal) }",
  "  $ok = $false",
  "  if ($pidVal -gt 0) {",
  "    $h = [Mdd.IoPrio]::OpenProcess(0x0200, $false, $pidVal)",
  "    if ($h -ne [System.IntPtr]::Zero) {",
  "      $ok = $true",
  "      if ($ioVal -ge 0) {",
  "        $ioRef = $ioVal",
  "        if ([Mdd.IoPrio]::NtSetInformationProcess($h, 33, [ref]$ioRef, 4) -ne 0) { $ok = $false }",
  "      }",
  "      if ($pageVal -ge 1) {",
  "        $pageRef = $pageVal",
  "        if (-not [Mdd.IoPrio]::SetProcessInformation($h, 0, [ref]$pageRef, 4)) { $ok = $false }",
  "      }",
  "      if ($affVal -gt 0) {",
  "        if (-not [Mdd.IoPrio]::SetProcessAffinityMask($h, [System.UIntPtr]::new($affVal))) { $ok = $false }",
  "      }",
  "      [void][Mdd.IoPrio]::CloseHandle($h)",
  "    }",
  "  }",
  '  [Console]::Out.WriteLine($id + " " + $(if ($ok) { "1" } else { "0" }))',
  "  [Console]::Out.Flush()",
  "}"
].join("\n");

const ENCODED_HELPER_SCRIPT = Buffer.from(HELPER_SCRIPT, "utf16le").toString("base64");
const HELPER_COOLDOWN_MS = 10_000;
const MAX_CONSECUTIVE_STARTUP_FAILURES = 3;

let helper: ChildProcess | null = null;
let helperReady = false;
let helperStdoutBuffer = "";
let nextRequestId = 0;
let shuttingDown = false;
let consecutiveStartupFailures = 0;
let helperCooldownUntil = 0;
let exitHookRegistered = false;

const queuedBeforeReady: PendingRequest[] = [];
const inflight = new Map<number, PendingRequest>();
const activeAffinitySlots = new Set<number>();

function powershellExecutable(): string {
  return path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function encodeIoPriority(value: WinIoPriority | undefined): number {
  if (value === "very_low") return 0;
  if (value === "low") return 1;
  if (value === "normal") return 2;
  return -1;
}

function encodePagePriority(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return -1;
  const rounded = Math.trunc(value);
  return rounded >= 1 && rounded <= 5 ? rounded : -1;
}

function encodeAffinityMask(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  const rounded = Math.trunc(value);
  return rounded >= 1 && rounded <= 0x7fffffff ? rounded : 0;
}

export function selectSingleCoreAffinityMask(slot: number, cpuCount = os.cpus().length): number | undefined {
  if (process.env.MDD_DISABLE_WIN_AFFINITY === "1") return undefined;
  const numericCpus = Number(cpuCount);
  if (!Number.isFinite(numericCpus) || numericCpus < 2) return undefined;
  const usable = Math.min(30, Math.floor(numericCpus));
  const step = usable >= 4 ? 2 : 1;
  const slots = Math.max(1, Math.ceil(usable / step));
  const normalized = ((Math.trunc(Number(slot) || 0) % slots) + slots) % slots;
  return 1 << (normalized * step);
}

export function acquireAffinitySlot(cpuCount = os.cpus().length): { slot: number; mask: number | undefined; release: () => void } {
  let slot = 0;
  while (activeAffinitySlots.has(slot)) slot += 1;
  activeAffinitySlots.add(slot);
  let released = false;
  const mask = process.platform === "win32" ? selectSingleCoreAffinityMask(slot, cpuCount) : undefined;
  return {
    slot,
    mask,
    release: () => {
      if (released) return;
      released = true;
      activeAffinitySlots.delete(slot);
    }
  };
}

type RefableHandle = { ref?: () => void; unref?: () => void };

function syncHelperRefState(): void {
  if (!helper) return;
  const active = queuedBeforeReady.length > 0 || inflight.size > 0;
  const stdin = helper.stdin as RefableHandle | null;
  const stdout = helper.stdout as RefableHandle | null;
  if (active) {
    helper.ref?.();
    stdin?.ref?.();
    stdout?.ref?.();
  } else {
    helper.unref?.();
    stdin?.unref?.();
    stdout?.unref?.();
  }
}

function sendRequestToHelper(request: PendingRequest): boolean {
  if (!helper || !helperReady || !helper.stdin || helper.stdin.destroyed) {
    return false;
  }
  inflight.set(request.id, request);
  syncHelperRefState();
  try {
    helper.stdin.write(`${request.id} ${request.pid} ${request.ioValue} ${request.pageValue} ${request.affinityValue}\n`);
    return true;
  } catch {
    inflight.delete(request.id);
    syncHelperRefState();
    return false;
  }
}

function flushQueuedRequests(): void {
  while (queuedBeforeReady.length > 0 && helper && helperReady) {
    const request = queuedBeforeReady.shift()!;
    if (!sendRequestToHelper(request)) {
      request.resolve(false);
    }
  }
}

function failPendingRequests(requests: PendingRequest[]): void {
  for (const request of requests) {
    request.resolve(false);
  }
}

function handleHelperStdoutLine(rawLine: string): void {
  const line = rawLine.trim();
  if (!line) return;
  if (line === "READY") {
    helperReady = true;
    consecutiveStartupFailures = 0;
    helperCooldownUntil = 0;
    flushQueuedRequests();
    syncHelperRefState();
    return;
  }
  const spaceIndex = line.indexOf(" ");
  if (spaceIndex <= 0) return;
  const id = Number(line.slice(0, spaceIndex));
  const ok = line.slice(spaceIndex + 1).trim() === "1";
  const request = inflight.get(id);
  if (!request) return;
  inflight.delete(id);
  syncHelperRefState();
  request.resolve(ok);
}

function ensureExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    shutdownWinIoPriorityHelper();
  });
}

function ensureHelper(): boolean {
  if (helper) return true;
  if (Date.now() < helperCooldownUntil) return false;
  shuttingDown = false;
  ensureExitHook();
  let child: ChildProcess;
  try {
    child = childProcess.spawn(
      powershellExecutable(),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", ENCODED_HELPER_SCRIPT],
      { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] }
    );
  } catch {
    consecutiveStartupFailures += 1;
    if (consecutiveStartupFailures >= MAX_CONSECUTIVE_STARTUP_FAILURES) {
      helperCooldownUntil = Date.now() + HELPER_COOLDOWN_MS;
    }
    return false;
  }
  helper = child;
  helperReady = false;
  helperStdoutBuffer = "";
  child.stdin?.on("error", () => {});
  child.stdout?.on("data", (chunk: Buffer | string) => {
    if (helper !== child) return;
    helperStdoutBuffer += String(chunk || "");
    const lines = helperStdoutBuffer.split(/\r?\n/);
    helperStdoutBuffer = lines.pop() || "";
    for (const line of lines) {
      handleHelperStdoutLine(line);
    }
  });
  const onHelperExit = (): void => {
    if (helper !== child) return;
    const wasReady = helperReady;
    helper = null;
    helperReady = false;
    helperStdoutBuffer = "";
    const lost = [...inflight.values(), ...queuedBeforeReady.splice(0)];
    inflight.clear();
    if (shuttingDown) {
      failPendingRequests(lost);
      return;
    }
    if (!wasReady) {
      consecutiveStartupFailures += 1;
      if (consecutiveStartupFailures >= MAX_CONSECUTIVE_STARTUP_FAILURES) {
        helperCooldownUntil = Date.now() + HELPER_COOLDOWN_MS;
      }
      failPendingRequests(lost);
      return;
    }
    const retryable: PendingRequest[] = [];
    const terminal: PendingRequest[] = [];
    for (const request of lost) {
      if (request.retriesLeft > 0) {
        request.retriesLeft -= 1;
        retryable.push(request);
      } else {
        terminal.push(request);
      }
    }
    failPendingRequests(terminal);
    if (retryable.length > 0) {
      if (ensureHelper()) {
        queuedBeforeReady.push(...retryable);
        syncHelperRefState();
      } else {
        failPendingRequests(retryable);
      }
    }
  };
  child.once("error", onHelperExit);
  child.once("exit", onHelperExit);
  child.once("close", onHelperExit);
  syncHelperRefState();
  return true;
}

export function applyProcessIoAndPagePriority(pid: number, opts: WinIoPriorityOptions = {}): Promise<boolean> {
  if (process.platform !== "win32") {
    return Promise.resolve(false);
  }
  if (process.env.MDD_DISABLE_WIN_IO_PRIORITY === "1") {
    return Promise.resolve(false);
  }
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) {
    return Promise.resolve(false);
  }
  const ioValue = encodeIoPriority(opts.ioPriority);
  const pageValue = encodePagePriority(opts.pagePriority);
  const affinityValue = encodeAffinityMask(opts.affinityMask);
  if (ioValue < 0 && pageValue < 1 && affinityValue <= 0) {
    return Promise.resolve(false);
  }
  if (!ensureHelper()) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const request: PendingRequest = {
      id: ++nextRequestId,
      pid: numericPid,
      ioValue,
      pageValue,
      affinityValue,
      retriesLeft: 1,
      resolve
    };
    if (helperReady) {
      if (!sendRequestToHelper(request)) {
        resolve(false);
      }
      return;
    }
    queuedBeforeReady.push(request);
    syncHelperRefState();
  });
}

export function shutdownWinIoPriorityHelper(): void {
  shuttingDown = true;
  const activeHelper = helper;
  helper = null;
  helperReady = false;
  helperStdoutBuffer = "";
  const pending = [...inflight.values(), ...queuedBeforeReady.splice(0)];
  inflight.clear();
  failPendingRequests(pending);
  if (!activeHelper) return;
  try {
    activeHelper.stdin?.end();
  } catch {
  }
  try {
    activeHelper.kill();
  } catch {
  }
}
