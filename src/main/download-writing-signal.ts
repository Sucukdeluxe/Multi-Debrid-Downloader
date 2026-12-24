import { setDownloadsWriting } from "./processing-budget";

export class DownloadWritingSignal {
  private readonly writingItems = new Set<string>();

  public constructor(private readonly report: (active: boolean) => void = setDownloadsWriting) {
    this.report(false);
  }

  public has(itemId: string): boolean {
    return this.writingItems.has(itemId);
  }

  public start(itemId: string): void {
    if (this.writingItems.has(itemId)) return;
    this.writingItems.add(itemId);
    if (this.writingItems.size === 1) this.report(true);
  }

  public end(itemId: string): void {
    if (this.writingItems.delete(itemId) && this.writingItems.size === 0) this.report(false);
  }

  public endAll(): void {
    if (this.writingItems.size === 0) return;
    this.writingItems.clear();
    this.report(false);
  }
}
