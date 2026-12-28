import { EventEmitter } from "node:events";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { Worker } from "node:worker_threads";
import { releaseRunningTool, trackRunningTool, type ToolPriorityRequest } from "./tool-priority";
import type { WinIoPriority } from "./win-io-priority";

type SerializedError = { message: string; code?: string | number; errno?: number; syscall?: string; path?: string; killed?: boolean; signal?: string };
type HostMessage = { type: string; id: number; pid?: number; data?: string; code?: number | null; signal?: NodeJS.Signals | null; error?: SerializedError | null; stdout?: string; stderr?: string; bytes?: number; delivered?: number; head?: Uint8Array; tail?: Uint8Array; directPipe?: boolean };

export type HostedSpawnOptions = { windowsHide?: boolean; stdio?: "pipe" | "ignore" | Array<"pipe" | "ignore">; cwd?: string; env?: NodeJS.ProcessEnv; cpuPriority?: string; ioPriority?: WinIoPriority; pagePriority?: number; affinityMask?: number };
export type HostedExecOptions = { windowsHide?: boolean; timeout?: number; maxBuffer?: number; encoding?: BufferEncoding; cwd?: string; signal?: AbortSignal; cpuPriority?: string; ioPriority?: WinIoPriority; pagePriority?: number; affinityMask?: number };
export type HostedExecCallback = (error: (Error & { code?: string | number | null; killed?: boolean; signal?: string | null }) | null, stdout: string, stderr: string) => void;

export type HostedPipelineCommand = { command: string; args: string[]; cpuPriority?: string; ioPriority?: WinIoPriority; pagePriority?: number; affinityMask?: number };
export type HostedPipelineOptions = { headBytes?: number; tailBytes?: number; stopSourceWithTarget?: boolean; highWaterMark?: number; directPipe?: boolean };
export type HostedPipelineTransfer = { bytes: number; delivered: number; head: Buffer; tail: Buffer; directPipe?: boolean };
export type HostedPipeline = { source: HostedChildProcess; target: HostedChildProcess; transfer: Promise<HostedPipelineTransfer> };

export interface HostedChildProcess extends EventEmitter {
  pid: number | undefined;
  readonly stdout: EventEmitter;
  readonly stderr: EventEmitter;
  readonly stdin: { write(data: string): boolean; end(): void };
  kill(signal?: NodeJS.Signals): boolean;
}

class WorkerChild extends EventEmitter implements HostedChildProcess {
  pid: number | undefined;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly stdin: { write(data: string): boolean; end(): void };

  constructor(
    private readonly id: number,
    private readonly send: (message: object) => void,
    private readonly priority: ToolPriorityRequest
  ) {
    super();
    this.stdin = {
      write: data => { send({ type: "stdin", id, data: String(data) }); return true; },
      end: () => send({ type: "stdin-end", id })
    };
  }

  started(pid: number | undefined): void {
    this.pid = pid;
    trackRunningTool(pid, this.priority);
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.send({ type: "kill", id: this.id, signal });
    return true;
  }

  fail(error: Error): void {
    if (this.listenerCount("error")) this.emit("error", error);
  }
}

let worker: Worker | null = null;
let sequence = 0;
const children = new Map<number, WorkerChild>();
const execs = new Map<number, { callback: HostedExecCallback; priority: ToolPriorityRequest; pid?: number }>();
const transfers = new Map<number, (transfer: HostedPipelineTransfer) => void>();
const emptyTransfer = (): HostedPipelineTransfer => ({ bytes: 0, delivered: 0, head: Buffer.alloc(0), tail: Buffer.alloc(0), directPipe: false });

function restoreError(error: SerializedError): Error & { code?: string | number; killed?: boolean; signal?: string } {
  return Object.assign(new Error(error.message), { code: error.code, errno: error.errno, syscall: error.syscall, path: error.path, killed: error.killed, signal: error.signal });
}

function workerFile(): string {
  const runtime = process as NodeJS.Process & { resourcesPath?: string; defaultApp?: boolean };
  if (runtime.resourcesPath && !runtime.defaultApp) return path.join(runtime.resourcesPath, "process-host-worker.cjs");
  const source = path.basename(path.dirname(__dirname)) === "src";
  return path.resolve(__dirname, source ? "../.." : "../../..", "resources", "process-host-worker.cjs");
}

function failAll(error: Error): void {
  const pending = [...children.values()];
  const callbacks = [...execs.values()];
  const openTransfers = [...transfers.values()];
  children.clear();
  execs.clear();
  transfers.clear();
  for (const child of pending) {
    releaseRunningTool(child.pid);
    child.fail(error);
    child.emit("close", null, null);
  }
  for (const entry of callbacks) {
    releaseRunningTool(entry.pid);
    entry.callback(error, "", "");
  }
  for (const finish of openTransfers) finish(emptyTransfer());
}

function dispatch(message: HostMessage): void {
  if (message.type === "exec-pid") {
    const entry = execs.get(message.id);
    if (entry) {
      entry.pid = message.pid;
      trackRunningTool(message.pid, entry.priority);
    }
    return;
  }
  if (message.type === "exec") {
    const entry = execs.get(message.id);
    execs.delete(message.id);
    releaseRunningTool(entry?.pid);
    entry?.callback(message.error ? restoreError(message.error) : null, message.stdout || "", message.stderr || "");
    return;
  }
  if (message.type === "pipeline") {
    const finish = transfers.get(message.id);
    transfers.delete(message.id);
    finish?.({
      bytes: message.bytes || 0,
      delivered: message.delivered || 0,
      head: Buffer.from(message.head || []),
      tail: Buffer.from(message.tail || []),
      directPipe: message.directPipe === true
    });
    return;
  }
  const child = children.get(message.id);
  if (!child) return;
  if (message.type === "pid") {
    child.started(message.pid);
  } else if (message.type === "spawn") {
    child.started(message.pid);
    child.emit("spawn");
  } else if (message.type === "stdout") child.stdout.emit("data", message.data);
  else if (message.type === "stderr") child.stderr.emit("data", message.data);
  else if (message.type === "error" && message.error) child.fail(restoreError(message.error));
  else if (message.type === "close") {
    children.delete(message.id);
    releaseRunningTool(child.pid);
    child.emit("exit", message.code ?? null, message.signal ?? null);
    child.emit("close", message.code ?? null, message.signal ?? null);
  }
}

function hostWorker(): Worker {
  if (worker) return worker;
  const created = new Worker(workerFile());
  created.on("message", dispatch);
  const lost = (): void => {
    if (worker !== created) return;
    worker = null;
    failAll(Object.assign(new Error("Prozesshost wurde beendet."), { code: "EPROCESSHOST" }));
  };
  created.on("error", lost);
  created.on("exit", lost);
  created.unref();
  worker = created;
  return created;
}

export function processHostEnabled(): boolean {
  if (process.env.MDD_PROCESS_HOST === "inline") return false;
  return Boolean(process.versions.electron) || process.env.MDD_PROCESS_HOST === "worker";
}

export function spawnHosted(command: string, args: string[], options: HostedSpawnOptions = {}): HostedChildProcess {
  const { cpuPriority, ioPriority, pagePriority, affinityMask, ...spawnOptions } = options;
  const priority: ToolPriorityRequest = { cpuPriority, ioPriority, pagePriority, affinityMask };
  if (!processHostEnabled()) {
    const child = spawn(command, args, spawnOptions);
    trackRunningTool(child.pid, priority);
    child.once("spawn", () => trackRunningTool(child.pid, priority));
    child.once("close", () => releaseRunningTool(child.pid));
    return child as unknown as HostedChildProcess;
  }
  const host = hostWorker();
  const id = ++sequence;
  const child = new WorkerChild(id, message => { if (worker === host) host.postMessage(message); }, priority);
  children.set(id, child);
  host.postMessage({ type: "spawn", id, command, args, options: spawnOptions });
  return child;
}

export function spawnHostedPipeline(source: HostedPipelineCommand, target: HostedPipelineCommand, options: HostedPipelineOptions = {}): HostedPipeline {
  const host = hostWorker();
  const send = (message: object): void => { if (worker === host) host.postMessage(message); };
  const id = ++sequence;
  const sourceId = ++sequence;
  const targetId = ++sequence;
  const hostedChild = (childId: number, { cpuPriority, ioPriority, pagePriority, affinityMask }: HostedPipelineCommand): WorkerChild =>
    new WorkerChild(childId, send, { cpuPriority, ioPriority, pagePriority, affinityMask });
  const sourceChild = hostedChild(sourceId, source);
  const targetChild = hostedChild(targetId, target);
  children.set(sourceId, sourceChild);
  children.set(targetId, targetChild);
  const transfer = new Promise<HostedPipelineTransfer>(resolve => transfers.set(id, resolve));
  host.postMessage({
    type: "pipeline",
    id,
    sourceId,
    targetId,
    source: { command: source.command, args: source.args },
    target: { command: target.command, args: target.args },
    headBytes: options.headBytes ?? 0,
    tailBytes: options.tailBytes ?? 0,
    stopSourceWithTarget: options.stopSourceWithTarget === true,
    highWaterMark: options.highWaterMark,
    directPipe: options.directPipe === true && process.env.MDD_DISABLE_DIRECT_PIPE !== "1"
  });
  return { source: sourceChild, target: targetChild, transfer };
}

export function execFileHosted(file: string, args: string[], options: HostedExecOptions, callback: HostedExecCallback): void {
  const { signal, cpuPriority, ioPriority, pagePriority, affinityMask, ...execOptions } = options;
  const priority: ToolPriorityRequest = { cpuPriority, ioPriority, pagePriority, affinityMask };
  if (signal?.aborted) {
    queueMicrotask(() => callback(Object.assign(new Error("aborted"), { code: "ABORT_ERR", killed: true }), "", ""));
    return;
  }
  let stop = (): void => {};
  const onAbort = (): void => stop();
  const finish: HostedExecCallback = (error, stdout, stderr) => {
    signal?.removeEventListener("abort", onAbort);
    callback(error, stdout, stderr);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  if (!processHostEnabled()) {
    let pid: number | undefined;
    const child = execFile(file, args, execOptions, (error, stdout, stderr) => {
      releaseRunningTool(pid);
      finish(error, String(stdout ?? ""), String(stderr ?? ""));
    });
    pid = child?.pid;
    stop = () => { child?.kill(); };
    trackRunningTool(pid, priority);
    return;
  }
  const host = hostWorker();
  const id = ++sequence;
  stop = () => { if (worker === host) host.postMessage({ type: "kill", id }); };
  execs.set(id, { callback: finish, priority });
  host.postMessage({ type: "exec", id, file, args, options: execOptions });
}
