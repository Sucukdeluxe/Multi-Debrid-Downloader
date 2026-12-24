export interface ArchiveFollowUpSteps {
  prepareFiles(): Promise<{ needsAudioSlot: boolean }>;
  moveFiles(): Promise<void>;
  cleanAudio(slotAcquired: () => void, fileCleaned: () => void): Promise<void>;
  onError(error: unknown): void;
}

class CoalescedStep {
  private requested = false;
  private running = false;

  constructor(
    private readonly work: () => Promise<void>,
    private readonly track: (run: () => Promise<void>) => void,
    private readonly onError: (error: unknown) => void
  ) {}

  request(): void {
    this.requested = true;
    if (this.running) return;
    this.running = true;
    this.track(async () => {
      while (this.requested) {
        this.requested = false;
        try {
          await this.work();
        } catch (error) {
          this.onError(error);
        }
      }
      this.running = false;
    });
  }
}

export class ArchiveFollowUp {
  public readonly finished: Promise<void>;
  private finish: () => void = () => {};
  private activeRuns = 0;
  private audioWaits = false;
  private ended = false;
  private readonly files: CoalescedStep;
  private readonly move: CoalescedStep;

  constructor(private readonly steps: ArchiveFollowUpSteps) {
    this.finished = new Promise((resolve) => { this.finish = resolve; });
    const track = (run: () => Promise<void>): void => this.track(run);
    const onError = (error: unknown): void => steps.onError(error);
    this.move = new CoalescedStep(() => steps.moveFiles(), track, onError);
    this.files = new CoalescedStep(async () => {
      const { needsAudioSlot } = await steps.prepareFiles();
      if (needsAudioSlot) this.startAudio();
      this.move.request();
    }, track, onError);
  }

  public request(): boolean {
    if (this.ended) return false;
    this.files.request();
    return true;
  }

  private startAudio(): void {
    if (this.audioWaits) return;
    this.audioWaits = true;
    this.track(async () => {
      try {
        await this.steps.cleanAudio(() => { this.audioWaits = false; }, () => this.move.request());
      } finally {
        this.audioWaits = false;
        this.move.request();
      }
    });
  }

  private track(run: () => Promise<void>): void {
    this.activeRuns += 1;
    void run().catch((error) => this.steps.onError(error)).finally(() => {
      this.activeRuns -= 1;
      if (this.activeRuns > 0) return;
      this.ended = true;
      this.finish();
    });
  }
}
