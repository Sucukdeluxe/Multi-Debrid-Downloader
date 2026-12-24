import type { ExtractActivity } from "./extractor";

const MAX_PENDING_SEGMENT = 512;
const KEPT_SEGMENT_TAIL = 16;
const SEGMENT_SEPARATOR_RE = /([\r\n\b])/;
const LEADING_PERCENT_RE = /^ *(?:\d{1,3}%)*(\d{1,3})%(?=\s|$)/;
const TRAILING_PERCENT_RE = /\s\s(\d{1,3})%$/;
const TRAILING_PERCENT_LENGTH = 6;

function validPercent(match: RegExpMatchArray | null): number | null {
  const value = match ? Number(match[1]) : Number.NaN;
  return value >= 0 && value <= 100 ? value : null;
}

function readSegmentPercent(segment: string, opener: string, terminator: string | undefined): number | null {
  if (opener !== "\n") {
    const leading = validPercent(segment.match(LEADING_PERCENT_RE));
    if (leading !== null) return leading;
  }
  if (terminator !== "\r" && terminator !== "\n") return null;
  return validPercent(segment.slice(-TRAILING_PERCENT_LENGTH).match(TRAILING_PERCENT_RE));
}

export function createProgressParser(): (chunk: string) => number | null {
  let pending = "";
  let pendingOpener = "";
  return (chunk) => {
    const parts = `${pending}${chunk}`.split(SEGMENT_SEPARATOR_RE);
    let latest: number | null = null;
    for (let index = 0; index < parts.length; index += 2) {
      const opener = index === 0 ? pendingOpener : parts[index - 1];
      latest = readSegmentPercent(parts[index], opener, parts[index + 1]) ?? latest;
    }
    if (parts.length > 1) pendingOpener = parts[parts.length - 2];
    pending = parts[parts.length - 1];
    if (pending.length > MAX_PENDING_SEGMENT) {
      pending = pending.slice(-KEPT_SEGMENT_TAIL);
      pendingOpener = "\n";
    }
    return latest;
  };
}

export interface ArchiveProgressState {
  readonly activity: ExtractActivity;
  readonly percent: number;
  readonly percentKnown: boolean;
  readonly passwordAttempt?: number;
  readonly passwordTotal?: number;
}

const END_ACTIVITIES: ReadonlySet<ExtractActivity> = new Set(["verify_output", "publish_wait", "publishing", "cleaning", "scanning"]);
const REPEAT_ACTIVITIES: ReadonlySet<ExtractActivity> = new Set(["checking", "retrying"]);

function wholePercent(value: number): number {
  const percent = Math.floor(Number(value) || 0);
  return Math.max(0, Math.min(100, percent));
}

export class ArchiveProgress {
  private current: ArchiveProgressState = { activity: "opening", percent: 0, percentKnown: false };
  private base = 0;
  private published = "";

  constructor(private readonly onChange: (state: ArchiveProgressState) => void) {}

  public get state(): ArchiveProgressState {
    return this.current;
  }

  public enter(activity: ExtractActivity): void {
    if (END_ACTIVITIES.has(activity)) {
      const { percent, percentKnown } = this.current;
      this.current = { activity, percent, percentKnown };
    } else {
      this.current = { activity, percent: this.base, percentKnown: this.base > 0 };
    }
    this.publish();
  }

  public startAttempt(attempt: number, total: number): void {
    if (total > 1) {
      this.current = { activity: "password", percent: this.base, percentKnown: this.base > 0, passwordAttempt: attempt, passwordTotal: total };
      this.publish();
      return;
    }
    this.enter(REPEAT_ACTIVITIES.has(this.current.activity) ? this.current.activity : "opening");
  }

  public report(value: number): void {
    const reported = wholePercent(value);
    if (reported <= 0) return;
    const percent = Math.max(this.current.percent, reported);
    const activity = END_ACTIVITIES.has(this.current.activity) ? this.current.activity : "extracting";
    this.current = { activity, percent, percentKnown: true };
    this.publish();
  }

  public setBase(value: number): void {
    this.base = wholePercent(value);
    if (this.base > this.current.percent) this.current = { ...this.current, percent: this.base, percentKnown: true };
  }

  public complete(): void {
    this.current = { ...this.current, percent: 100, percentKnown: true };
  }

  private publish(): void {
    const { activity, percent, percentKnown, passwordAttempt, passwordTotal } = this.current;
    const signature = `${activity}|${percent}|${percentKnown}|${passwordAttempt ?? ""}|${passwordTotal ?? ""}`;
    if (signature === this.published) return;
    this.published = signature;
    this.onChange(this.current);
  }
}

export interface ArchiveBatch {
  completedBytes: number;
  batchBytes: number;
  totalBytes: number;
  completedGroups: number;
  batchGroups: number;
  totalGroups: number;
}

export function mapBatchPercent(toolPercent: number, batch: ArchiveBatch): number {
  if (batch.totalBytes > 0) {
    const start = (batch.completedBytes / batch.totalBytes) * 100;
    const end = ((batch.completedBytes + batch.batchBytes) / batch.totalBytes) * 100;
    return wholePercent(Math.max(start, Math.min(end, toolPercent)));
  }
  return wholePercent(((batch.completedGroups + (toolPercent / 100) * batch.batchGroups) / Math.max(1, batch.totalGroups)) * 100);
}

export interface NestedArchive {
  readonly name: string;
  readonly archivePath: string;
  readonly startedAt: number;
  readonly counted: boolean;
  readonly progress: ArchiveProgress;
}

export interface NestedProgressReport extends ArchiveProgressState {
  readonly name: string;
  readonly archivePath: string;
  readonly startedAt: number;
  readonly parentArchiveName?: string;
  readonly current: number;
  readonly total: number;
  readonly itemPercent?: number;
}

export class NestedProgressGroup {
  public completed = 0;
  private readonly active = new Set<NestedArchive>();
  private readonly published = new Map<NestedArchive | "leading", string>();

  constructor(
    private readonly total: number,
    private readonly parentArchiveName: string | undefined,
    private readonly onReport: (report: NestedProgressReport) => void
  ) {}

  public begin(name: string, archivePath: string, counted: boolean): NestedArchive {
    const archive: NestedArchive = {
      name,
      archivePath,
      startedAt: Date.now(),
      counted,
      progress: new ArchiveProgress(() => this.publish(archive))
    };
    this.active.add(archive);
    return archive;
  }

  public end(archive: NestedArchive): void {
    if (!this.active.delete(archive)) return;
    this.published.delete(archive);
    if (archive.counted) this.completed += 1;
  }

  public skip(): void {
    this.completed += 1;
  }

  public get finished(): boolean {
    return this.completed >= this.total;
  }

  private leading(): NestedArchive {
    const archives = [...this.active];
    const running = archives.filter((archive) => archive.progress.state.activity === "extracting");
    return running.find((archive) => archive.progress.state.percentKnown)
      ?? running[0]
      ?? archives.find((archive) => !END_ACTIVITIES.has(archive.progress.state.activity))
      ?? archives[0];
  }

  private publish(source: NestedArchive): void {
    if (!this.active.has(source)) return;
    const subject = this.parentArchiveName ? this.leading() : source;
    const state = subject.progress.state;
    let runningShare = 0;
    let percentKnown = this.completed > 0;
    for (const archive of this.active) {
      if (!archive.counted) continue;
      runningShare += archive.progress.state.percent / 100;
      percentKnown ||= archive.progress.state.percentKnown;
    }
    const percent = Math.min(99, wholePercent(((this.completed + runningShare) / Math.max(1, this.total)) * 100));
    const current = Math.min(this.total, this.completed + 1);
    const itemPercent = state.percentKnown ? Math.min(99, state.percent) : undefined;
    const slot = this.parentArchiveName ? "leading" : subject;
    const signature = [subject.archivePath, state.activity, state.passwordAttempt, state.passwordTotal, percent, percentKnown, itemPercent, current].join("|");
    if (this.published.get(slot) === signature) return;
    this.published.set(slot, signature);
    this.onReport({
      ...state,
      name: subject.name,
      archivePath: subject.archivePath,
      startedAt: subject.startedAt,
      ...(this.parentArchiveName ? { parentArchiveName: this.parentArchiveName } : {}),
      current,
      total: this.total,
      percent,
      percentKnown,
      ...(itemPercent !== undefined ? { itemPercent } : {})
    });
  }
}
