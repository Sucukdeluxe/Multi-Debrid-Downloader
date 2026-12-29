import path from "node:path";
import type { ExtractOptions } from "../../src/main/extractor";
import { finishArchive } from "./archive-package";

export interface ScheduledExtractor {
  extract: (options: ExtractOptions) => Promise<{ extracted: number; failed: number; lastError: string }>;
  events: string[];
  release: (archiveName: string, succeeds?: boolean) => void;
}

export interface ScheduledExtractorSettings {
  automatic?: boolean;
  publish?: (options: ExtractOptions, archivePath: string) => Promise<void>;
}

export function createScheduledExtractor(settings: ScheduledExtractorSettings = {}): ScheduledExtractor {
  const events: string[] = [];
  const waiting = new Map<string, (succeeds: boolean) => void>();
  const extract = async (options: ExtractOptions) => {
    const pending = [...options.onlyArchives ?? []];
    const running = new Set<Promise<void>>();
    let extracted = 0;
    let failed = 0;
    let total = pending.length;
    let changed = false;
    let wake = (): void => {};
    const stopListening = options.archiveSource?.subscribe(() => {
      changed = true;
      wake();
    });
    events.push(`call:${pending.map((entry) => path.basename(entry)).join("+")}`);
    const start = (archivePath: string): void => {
      const archiveName = path.basename(archivePath).toLowerCase();
      events.push(`start:${archiveName}${options.overwriteArchives?.has(path.resolve(archivePath).toLowerCase()) ? ":overwrite" : ""}`);
      options.onProgress?.({ current: 0, total: 1, percent: 0, archiveName: path.basename(archivePath), archivePath, archivePercent: 10, percentKnown: true, activity: "extracting", phase: "extracting" });
      const task = (async () => {
        const succeeds = settings.automatic ? true : await new Promise<boolean>((resolve) => waiting.set(archiveName, resolve));
        waiting.delete(archiveName);
        if (succeeds) {
          await (options.publishOutput ?? ((commit) => commit()))(async () => settings.publish?.(options, archivePath));
          extracted += 1;
        } else {
          failed += 1;
          await options.onArchiveFailure?.({ archiveName: path.basename(archivePath), category: "crc_error", errorText: "CRC", suggestRedownload: true } as never);
        }
        events.push(`${succeeds ? "done" : "failed"}:${archiveName}`);
        finishArchive(options, archivePath, succeeds, extracted + failed, total);
      })();
      running.add(task);
      void task.finally(() => {
        running.delete(task);
        changed = true;
        wake();
      });
    };
    for (;;) {
      changed = false;
      while (running.size < (options.maxParallel ?? 2)) {
        const listed = pending.shift();
        const next = listed ?? await options.archiveSource?.take();
        if (!next) break;
        if (!listed) total += 1;
        start(next);
      }
      if (running.size === 0 && !changed) break;
      if (!changed) await new Promise<void>((resolve) => { wake = resolve; });
    }
    stopListening?.();
    events.push("end");
    return { extracted, failed, lastError: failed > 0 ? "CRC" : "" };
  };
  return {
    extract,
    events,
    release: (archiveName, succeeds = true) => {
      const resolve = waiting.get(archiveName);
      if (!resolve) throw new Error(`${archiveName} läuft nicht`);
      resolve(succeeds);
    }
  };
}
