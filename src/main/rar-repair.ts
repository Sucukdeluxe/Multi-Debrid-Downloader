import fs from "node:fs/promises";
import path from "node:path";
import { withRarVolumeAliases } from "./archive-volume-names";
import { ExtractionLimiter } from "./extraction-limiter";
import { warmFilePageCache } from "./file-cache-warmup";
import { logger } from "./logger";
import { spawnHosted } from "./process-host";
import { isDiskBusyBesides } from "./processing-budget";
import {
  excludeIntactVolumes,
  RAR_RECOVERY_NO_SPACE_MESSAGE,
  rarRecoveryAttemptTimeoutMs,
  rarRecoveryTotalTimeoutMs,
  recoverRarVolumes,
  repairRarWithPasswords,
  selectRarRepairPasswords,
  type RecoveredRar
} from "./rar-recovery";
import { describeRarSet, rememberFailedRepair, type RarSet } from "./rar-repair-memory";

const PROCESS_END_WAIT_MS = 10_000;
const TOOL_OUTPUT_LIMIT = 8 * 1024;
const TOOL_ENVIRONMENT_EXIT_CODES = new Set([5, 8, 9]);
const LAST_TOOL_EXIT_CODE = 255;
const TOOL_FAILURE_RE = /\bcrc\b|checksum|pr(?:ü|ue|\uFFFD)fsumme|wrong password|cannot open|cannot find volume|fatal error|unexpected end|error:/i;
export const RAR_VOLUME_NAME_RE = /\.(rar|r\d{2,3})$/i;

export const rarRepairLane = new ExtractionLimiter("aborted:extract", 1);

export type RarRepairState = "waiting" | "repairing" | "repaired" | "failed";
export type RepairLog = (level: "INFO" | "WARN" | "ERROR", message: string) => void;
export type ReserveRepairSpace = (bytes: number) => Promise<() => void>;

export interface RarRepairRequest {
  archivePath: string;
  nested: boolean;
  ownerPath?: string;
  volumes: string[];
  intactVolumes: string[];
  passwords: string[];
  command: string;
  failure: Error;
  log: RepairLog;
  terminate: (child: { pid?: number; kill: () => void }) => void;
}

export interface RarRepairScopeOptions {
  signal?: AbortSignal;
  reserveSpace?: ReserveRepairSpace;
}

class TemporaryRepairError extends Error {}

export function isSystemError(error: unknown): boolean {
  return error instanceof Error && typeof (error as NodeJS.ErrnoException).code === "string";
}

function archiveKey(archivePath: string): string {
  const resolved = path.resolve(archivePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function wholeSeconds(milliseconds: number): number {
  return Math.max(0, Math.round(milliseconds / 1000));
}

function megabytes(bytes: number): string {
  return `${(bytes / 1024 ** 2).toLocaleString("de-DE", { maximumFractionDigits: 0 })} MB`;
}

function describeRepairFailure(error: unknown): string {
  const text = String(error instanceof Error ? error.message : error).replace(/\s+/g, " ").trim();
  if (text === RAR_RECOVERY_NO_SPACE_MESSAGE) return "zu wenig freier Speicherplatz für die Arbeitskopie";
  if (text === "RAR recovery timed out") return "Zeitgrenze erreicht";
  if (text === "RAR recovery record unavailable") return "kein lesbarer Wiederherstellungsdatensatz";
  return text;
}

async function runRepairTool(
  request: Pick<RarRepairRequest, "command" | "terminate">,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) throw new Error("aborted:extract");
  const child = spawnHosted(request.command, args, { windowsHide: true, cpuPriority: "low", ioPriority: "very_low", pagePriority: 1 });
  let output = "";
  let stopReason = "";
  const collect = (chunk: unknown): void => { output = `${output}${String(chunk)}`.slice(-TOOL_OUTPUT_LIMIT); };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  let timeout: NodeJS.Timeout | undefined;
  let endWait: NodeJS.Timeout | undefined;
  let onAbort = (): void => {};
  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const stop = (reason: string): void => {
        if (stopReason) return;
        stopReason = reason;
        request.terminate(child);
        endWait = setTimeout(() => resolve(null), PROCESS_END_WAIT_MS);
      };
      onAbort = () => stop("aborted:extract");
      timeout = setTimeout(() => stop(`Zeitgrenze von ${wholeSeconds(timeoutMs)} s erreicht`), timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      child.on("error", (error: Error) => reject(new TemporaryRepairError(`Rar.exe konnte nicht gestartet werden: ${error.message}`)));
      child.on("close", (code: number | null) => resolve(code));
    });
    if (stopReason) throw new Error(stopReason);
    if (exitCode === null || exitCode > LAST_TOOL_EXIT_CODE) {
      throw new TemporaryRepairError(`Rar.exe wurde von außen beendet (Exit-Code ${exitCode ?? "unbekannt"})`);
    }
    if (TOOL_ENVIRONMENT_EXIT_CODES.has(exitCode)) {
      throw new TemporaryRepairError(`Rar.exe konnte die Arbeitskopie nicht schreiben (Exit-Code ${exitCode})`);
    }
    return exitCode === 0 || (exitCode === 1 && !TOOL_FAILURE_RE.test(output));
  } finally {
    clearTimeout(timeout);
    clearTimeout(endWait);
    signal?.removeEventListener("abort", onAbort);
  }
}

export class RarRepair {
  state: RarRepairState = "waiting";
  since = Date.now();
  final = false;
  repairedPath = "";
  private startedAt = 0;
  private files: RarSet | null = null;
  private copy: RecoveredRar | null = null;
  private releaseLane: (() => void) | null = null;
  private releaseSpace: (() => void) | null = null;
  private running: Promise<void> | null = null;

  constructor(
    readonly request: RarRepairRequest,
    private readonly options: { signal: AbortSignal; reserveSpace?: ReserveRepairSpace; onChange: (repair: RarRepair) => void }
  ) {}

  get archivePath(): string {
    return this.request.archivePath;
  }

  get outerPath(): string {
    return this.request.ownerPath ?? this.request.archivePath;
  }

  get filesKey(): string {
    return this.files?.key ?? "";
  }

  assignOwner(ownerPath: string | undefined): void {
    if (this.request.nested) this.request.ownerPath ??= ownerPath;
  }

  get settled(): boolean {
    return this.state === "repaired" || this.state === "failed";
  }

  start(): void {
    this.running ??= this.run();
  }

  confirm(): void {
    this.log("INFO", "RAR-Wiederherstellung erfolgreich geprüft", `Dauer=${this.durationSeconds()} s`);
  }

  async reject(error: unknown): Promise<void> {
    this.final = await rememberFailedRepair(this.request.volumes, this.files);
    this.log("WARN", "RAR-Wiederherstellung nicht erfolgreich", `Dauer=${this.durationSeconds()} s, Grund=Arbeitskopie ließ sich nicht entpacken: ${describeRepairFailure(error)}`);
  }

  discard(error: unknown): void {
    this.log("WARN", "RAR-Wiederherstellung nicht übernommen", `Dauer=${this.durationSeconds()} s, Grund=${describeRepairFailure(error)}`);
  }

  async dispose(): Promise<void> {
    await this.running;
    const copy = this.copy;
    this.copy = null;
    this.repairedPath = "";
    try {
      await copy?.remove();
    } catch (error) {
      this.log("WARN", "Arbeitskopie der RAR-Wiederherstellung konnte nicht gelöscht werden", `Grund=${describeRepairFailure(error)}`);
    } finally {
      this.release();
    }
  }

  private release(): void {
    this.releaseSpace?.();
    this.releaseSpace = null;
    this.releaseLane?.();
    this.releaseLane = null;
  }

  private durationSeconds(): number {
    return wholeSeconds(Date.now() - (this.startedAt || Date.now()));
  }

  private log(level: "INFO" | "WARN", text: string, details: string): void {
    this.request.log(level, `${text}: archive=${path.basename(this.archivePath)}, ${details}`);
  }

  private change(state: RarRepairState): void {
    this.state = state;
    this.since = Date.now();
    this.options.onChange(this);
  }

  private async run(): Promise<void> {
    const { signal } = this.options;
    try {
      this.releaseLane = await rarRepairLane.acquire(undefined, signal);
      const waitedSeconds = wholeSeconds(Date.now() - this.since);
      this.startedAt = Date.now();
      this.change("repairing");
      this.files = await describeRarSet(this.request.volumes);
      this.copy = await this.repairCopy(waitedSeconds);
      this.repairedPath = this.copy.archivePath;
      this.releaseSpace?.();
      this.releaseSpace = null;
      this.log("INFO", "RAR-Wiederherstellung fertig", `Dauer=${this.durationSeconds()} s, Ergebnis=Arbeitskopie wird entpackt und geprüft`);
      this.change("repaired");
    } catch (error) {
      if (signal.aborted) {
        if (this.startedAt > 0) this.log("INFO", "RAR-Wiederherstellung abgebrochen", `Dauer=${this.durationSeconds()} s`);
      } else {
        this.final = !this.isTemporaryFailure(error) && await rememberFailedRepair(this.request.volumes, this.files);
        this.log("WARN", "RAR-Wiederherstellung nicht erfolgreich", `Dauer=${this.durationSeconds()} s, Grund=${describeRepairFailure(error)}`);
      }
      this.release();
      this.change("failed");
    }
  }

  private isTemporaryFailure(error: unknown): boolean {
    return error instanceof TemporaryRepairError
      || isSystemError(error)
      || (error instanceof Error && error.message === RAR_RECOVERY_NO_SPACE_MESSAGE);
  }

  private async repairCopy(waitedSeconds: number): Promise<RecoveredRar> {
    const { archivePath, volumes, intactVolumes, passwords } = this.request;
    const { signal, reserveSpace } = this.options;
    return withRarVolumeAliases(archivePath, async (readablePath) => {
      const readableVolumes = readablePath === archivePath ? volumes : await listVolumes(path.dirname(readablePath));
      const sizes = await Promise.all(readableVolumes.map((volume) => fs.stat(volume).then((stat) => stat.size, () => 0)));
      const archiveBytes = sizes.reduce((total, size) => total + size, 0);
      const totalTimeoutMs = rarRecoveryTotalTimeoutMs(archiveBytes);
      try {
        this.releaseSpace = await reserveSpace?.(archiveBytes * 2) ?? null;
      } catch {
        throw new Error(RAR_RECOVERY_NO_SPACE_MESSAGE);
      }
      const damagedCount = excludeIntactVolumes(readableVolumes, intactVolumes).length;
      this.log("INFO", "RAR-Wiederherstellung auf Arbeitskopie gestartet",
        `volumes=${readableVolumes.length}, zu reparieren=${damagedCount}, Größe=${megabytes(archiveBytes)}, Wartezeit=${waitedSeconds} s, Zeitgrenze=${Math.round(totalTimeoutMs / 60_000)} min`);
      return recoverRarVolumes(readablePath, readableVolumes, (source, destination, recoverySignal) =>
        this.repairVolume(source, destination, recoverySignal), signal, passwords, totalTimeoutMs, intactVolumes);
    }, signal);
  }

  private async repairVolume(source: string, destination: string, signal?: AbortSignal): Promise<void> {
    const passwords = await selectRarRepairPasswords(source, this.request.passwords, signal);
    if (passwords.length === 0) throw new Error("kein gültiger Header-Schlüssel");
    const { size } = await fs.stat(source);
    await repairRarWithPasswords(source, destination, passwords, async (file, attempt, password) => {
      if (!isDiskBusyBesides(0)) await warmFilePageCache(file, size, { signal });
      return runRepairTool(
        this.request,
        ["r", "-y", password ? `-p${password}` : "-p-", "-idq", file, `${attempt}${path.sep}`],
        rarRecoveryAttemptTimeoutMs(size),
        signal
      );
    }, signal, true);
  }
}

async function listVolumes(folder: string): Promise<string[]> {
  return (await fs.readdir(folder)).filter((name) => RAR_VOLUME_NAME_RE.test(name)).map((name) => path.join(folder, name));
}

export class RarRepairScope {
  readonly nestedOrigins = new Map<string, string>();
  readonly nestedFailures = new Map<string, string>();
  private readonly repairs = new Map<string, RarRepair>();
  private readonly abort = new AbortController();
  private readonly listeners = new Set<(repair: RarRepair) => void>();
  private readonly onParentAbort = (): void => {
    this.abort.abort();
    this.wake();
  };
  private wakeWaiting: Array<() => void> = [];
  private closing: Promise<void> | null = null;

  constructor(private readonly options: RarRepairScopeOptions = {}) {
    if (options.signal?.aborted) this.abort.abort();
    else options.signal?.addEventListener("abort", this.onParentAbort, { once: true });
  }

  get all(): RarRepair[] {
    return [...this.repairs.values()];
  }

  get unfinished(): RarRepair[] {
    return this.all.filter((repair) => !repair.settled);
  }

  get settled(): RarRepair[] {
    return this.all.filter((repair) => repair.settled);
  }

  subscribe(listener: (repair: RarRepair) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  open(request: RarRepairRequest): RarRepair {
    const repair = new RarRepair(request, {
      signal: this.abort.signal,
      reserveSpace: this.options.reserveSpace,
      onChange: (changed) => this.notify(changed)
    });
    this.repairs.set(archiveKey(request.archivePath), repair);
    return repair;
  }

  find(archivePath: string): RarRepair | undefined {
    return this.repairs.get(archiveKey(archivePath));
  }

  ofOuterArchive(outerPath: string): RarRepair[] {
    const key = archiveKey(outerPath);
    return this.all.filter((repair) => archiveKey(repair.outerPath) === key);
  }

  startWaiting(): void {
    for (const repair of this.repairs.values()) repair.start();
  }

  wake(): void {
    const waiting = this.wakeWaiting;
    this.wakeWaiting = [];
    for (const wake of waiting) wake();
  }

  async nextSettled(): Promise<void> {
    if (this.abort.signal.aborted || this.unfinished.length === 0 || this.settled.length > 0) return;
    await new Promise<void>((resolve) => this.wakeWaiting.push(resolve));
  }

  async finish(repair: RarRepair): Promise<void> {
    const key = archiveKey(repair.archivePath);
    if (this.repairs.get(key) !== repair) return;
    this.repairs.delete(key);
    await repair.dispose();
  }

  close(): Promise<void> {
    return this.closing ??= this.end();
  }

  private async end(): Promise<void> {
    this.options.signal?.removeEventListener("abort", this.onParentAbort);
    this.abort.abort();
    this.listeners.clear();
    const repairs = this.all;
    this.repairs.clear();
    await Promise.all(repairs.map((repair) => repair.dispose()));
    this.wake();
  }

  private notify(repair: RarRepair): void {
    if (repair.settled) this.wake();
    if (this.abort.signal.aborted) return;
    for (const listener of [...this.listeners]) {
      try {
        listener(repair);
      } catch (error) {
        logger.warn(`Anzeige der RAR-Wiederherstellung fehlgeschlagen: ${String(error)}`);
      }
    }
  }
}
