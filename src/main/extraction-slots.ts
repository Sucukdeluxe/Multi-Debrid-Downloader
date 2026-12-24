import { extractionLimiter } from "./extraction-limiter";
import { beginBackgroundDiskWork } from "./processing-budget";

let runningExtractors = 0;

export function runningExtractorCount(): number {
  return runningExtractors;
}

export class ExtractionSlot {
  private returnSlot: (() => void) | null = null;
  private toolRunning = false;

  constructor(private readonly run: ExtractionRunSlots) {}

  async acquire(): Promise<void> {
    if (this.returnSlot) return;
    this.returnSlot = await this.run.take();
    this.toolRunning = true;
    runningExtractors += 1;
  }

  toolFinished(): void {
    if (!this.toolRunning) return;
    this.toolRunning = false;
    runningExtractors -= 1;
  }

  release(): void {
    this.toolFinished();
    const returnSlot = this.returnSlot;
    this.returnSlot = null;
    returnSlot?.();
  }
}

export class ExtractionRunSlots {
  private heldSlots = 0;
  private closed = false;
  private endDiskWork: (() => void) | null = null;

  constructor(private readonly signal?: AbortSignal) {}

  createSlot(): ExtractionSlot {
    return new ExtractionSlot(this);
  }

  async take(): Promise<() => void> {
    const release = await extractionLimiter.acquire(undefined, this.signal);
    this.heldSlots += 1;
    this.finishDiskWork();
    return () => {
      this.heldSlots -= 1;
      if (this.heldSlots === 0 && !this.closed) this.endDiskWork ??= beginBackgroundDiskWork();
      release();
    };
  }

  rest(): void {
    this.finishDiskWork();
  }

  close(): void {
    this.closed = true;
    this.finishDiskWork();
  }

  private finishDiskWork(): void {
    const endDiskWork = this.endDiskWork;
    this.endDiskWork = null;
    endDiskWork?.();
  }
}
