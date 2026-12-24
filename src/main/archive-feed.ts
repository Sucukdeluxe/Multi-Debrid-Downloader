import type { ArchiveSource } from "./extractor";

export interface ArchiveFeedOptions {
  findArchives(): Promise<string[]>;
  prepareArchive(archiveKey: string): Promise<string | null>;
  othersWait(): boolean;
  fairShare(): number;
}

export class ArchiveFeed implements ArchiveSource {
  private readonly listeners = new Set<() => void>();
  private waiting: string[] = [];
  private takenWhileOthersWait = 0;
  private closed = false;
  private interrupted = false;

  constructor(private readonly options: ArchiveFeedOptions) {}

  public async take(): Promise<string | null> {
    try {
      return await this.takeNext();
    } catch (error) {
      this.interrupted = true;
      throw error;
    }
  }

  private async takeNext(): Promise<string | null> {
    while (!this.closed) {
      for (const archiveKey of await this.options.findArchives()) {
        if (!this.waiting.includes(archiveKey)) this.waiting.push(archiveKey);
      }
      if (this.waiting.length === 0 || this.closed) return null;
      const othersWait = this.options.othersWait();
      if (!othersWait) this.takenWhileOthersWait = 0;
      else if (this.takenWhileOthersWait >= Math.max(1, this.options.fairShare())) return null;
      const archivePath = await this.options.prepareArchive(this.waiting.shift()!);
      if (archivePath) {
        if (othersWait) this.takenWhileOthersWait += 1;
        return archivePath;
      }
    }
    return null;
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public notify(): void {
    for (const listener of [...this.listeners]) listener();
  }

  public close(): boolean {
    this.closed = true;
    this.listeners.clear();
    return this.interrupted || this.waiting.length > 0;
  }
}
