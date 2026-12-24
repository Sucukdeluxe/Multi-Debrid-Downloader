import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { toWindowsLongPathIfNeeded } from "./fs-retry";
import { filesHaveEqualContent } from "./integrity";
import { beginBackgroundDiskWork } from "./processing-budget";

const TRANSFER_TEMP_RE = /^~mdd-move-[0-9a-f-]+\.tmp$/i;
const MAX_PREPARATIONS = 3;

export interface LibraryTransferTools {
  enqueue<T>(packageId: string, operation: () => Promise<T>): Promise<T>;
  volumeOf?(filePath: string): Promise<number>;
  copyFile?(sourcePath: string, targetPath: string): Promise<void>;
  compareFiles?(firstPath: string, secondPath: string, shouldAbort: () => boolean): Promise<boolean>;
}

export type LibraryCopy = { state: "direct" } | { state: "pending" } | { state: "ready"; path: string };

interface Preparation {
  key: string;
  kind: "copy" | "compare";
  sourcePath: string;
  otherPath: string;
  fingerprint: string;
  volumes: string;
  attempts: number;
  users: number;
  work?: Promise<void>;
  finished: boolean;
  copyPath?: string;
  equal?: boolean;
  error?: unknown;
}

const longPath = toWindowsLongPathIfNeeded;

async function fingerprintOf(...files: string[]): Promise<string> {
  const stats = await Promise.all(files.map((file) => fs.promises.stat(longPath(file))));
  return stats.map((stat) => `${stat.ino}:${stat.size}:${stat.mtimeMs}`).join("|");
}

export class LibraryTransfers {
  private readonly collectors = new Map<string, { requested: Set<Preparation>; used: Set<Preparation> }>();
  private readonly preparations = new Map<string, Preparation>();
  private readonly volumeQueues = new Map<string, Promise<void>>();
  private readonly checkedTargets = new Set<string>();

  constructor(private readonly tools: LibraryTransferTools) {}

  public async perform<T>(
    packageId: string,
    operation: () => Promise<T>,
    shouldAbort: () => boolean,
    repeat: () => Promise<T> = operation
  ): Promise<T> {
    const used = new Set<Preparation>();
    const attempt = (run: () => Promise<T>, requested: Set<Preparation>): Promise<T> => this.tools.enqueue(packageId, async () => {
      this.collectors.set(packageId, { requested, used });
      try {
        return await run();
      } finally {
        this.collectors.delete(packageId);
      }
    });
    try {
      for (let run = operation; ; run = repeat) {
        const requested = new Set<Preparation>();
        const result = await attempt(run, requested);
        const open = [...requested].filter((preparation) => !preparation.finished);
        if (open.length === 0 || shouldAbort()) return result;
        for (const preparation of open) {
          if (shouldAbort()) return result;
          await (preparation.work ??= this.prepare(preparation, shouldAbort));
        }
        if (shouldAbort()) return result;
      }
    } finally {
      for (const preparation of used) {
        preparation.users -= 1;
        if (preparation.users === 0) await this.discard(preparation);
      }
    }
  }

  public hasPending(packageId: string): boolean {
    return [...this.collectors.get(packageId)?.requested ?? []].some((preparation) => !preparation.finished);
  }

  public async compare(packageId: string, sourcePath: string, targetPath: string, shouldAbort?: () => boolean): Promise<boolean | undefined> {
    if (!this.collectors.has(packageId)) return this.compareFiles(sourcePath, targetPath, shouldAbort ?? (() => false));
    const preparation = await this.request(packageId, "compare", sourcePath, targetPath);
    if (!preparation) return this.compareFiles(sourcePath, targetPath, shouldAbort ?? (() => false));
    if (!preparation.finished) return undefined;
    if (preparation.error) throw preparation.error;
    return preparation.equal === true;
  }

  public async copyFor(packageId: string, sourcePath: string, targetPath: string): Promise<LibraryCopy> {
    if (!this.collectors.has(packageId)) return { state: "direct" };
    const targetDir = path.dirname(targetPath);
    const [sourceVolume, targetVolume] = await this.volumesOf(sourcePath, targetDir);
    if (sourceVolume === targetVolume) return { state: "direct" };
    const preparation = await this.request(packageId, "copy", sourcePath, targetDir);
    if (!preparation) return { state: "direct" };
    if (!preparation.finished) return { state: "pending" };
    this.forget(preparation);
    if (preparation.error) throw preparation.error;
    const copyPath = preparation.copyPath!;
    preparation.copyPath = undefined;
    return { state: "ready", path: copyPath };
  }

  private async request(packageId: string, kind: Preparation["kind"], sourcePath: string, otherPath: string): Promise<Preparation | null> {
    const key = [kind, path.resolve(sourcePath).toLowerCase(), path.resolve(otherPath).toLowerCase()].join("|");
    const fingerprint = await fingerprintOf(...(kind === "copy" ? [sourcePath] : [sourcePath, otherPath]));
    const known = this.preparations.get(key);
    let preparation = known;
    if (known && known.finished && known.fingerprint !== fingerprint) {
      this.forget(known);
      await this.removeCopy(known);
      if (known.attempts >= MAX_PREPARATIONS) return null;
      preparation = undefined;
    }
    if (!preparation) {
      preparation = {
        key,
        kind,
        sourcePath,
        otherPath,
        fingerprint,
        volumes: (await this.volumesOf(sourcePath, otherPath)).join(":"),
        attempts: (known?.attempts ?? 0) + 1,
        users: 0,
        finished: false
      };
      this.preparations.set(key, preparation);
    }
    const collector = this.collectors.get(packageId);
    collector?.requested.add(preparation);
    if (collector && !collector.used.has(preparation)) {
      collector.used.add(preparation);
      preparation.users += 1;
    }
    return preparation;
  }

  private prepare(preparation: Preparation, shouldAbort: () => boolean): Promise<void> {
    const previous = this.volumeQueues.get(preparation.volumes) ?? Promise.resolve();
    const work = previous.then(async () => {
      const aborted = (): boolean => preparation.users <= 1 && shouldAbort();
      if (aborted()) {
        this.forget(preparation);
        return;
      }
      const endDiskWork = beginBackgroundDiskWork();
      try {
        if (preparation.kind === "compare") {
          preparation.equal = await this.compareFiles(preparation.sourcePath, preparation.otherPath, aborted);
        } else {
          await this.removeOldCopies(preparation.otherPath);
          preparation.copyPath = path.join(preparation.otherPath, `~mdd-move-${randomUUID()}.tmp`);
          await (this.tools.copyFile ?? fs.promises.copyFile)(longPath(preparation.sourcePath), longPath(preparation.copyPath));
        }
      } catch (error) {
        await this.removeCopy(preparation);
        preparation.error = error;
      } finally {
        endDiskWork();
        preparation.finished = true;
      }
    });
    this.volumeQueues.set(preparation.volumes, work);
    return work.finally(() => {
      if (this.volumeQueues.get(preparation.volumes) === work) this.volumeQueues.delete(preparation.volumes);
    });
  }

  private compareFiles(firstPath: string, secondPath: string, shouldAbort: () => boolean): Promise<boolean> {
    return (this.tools.compareFiles ?? filesHaveEqualContent)(firstPath, secondPath, shouldAbort);
  }

  private volumesOf(...files: string[]): Promise<number[]> {
    const volumeOf = this.tools.volumeOf ?? (async (file: string) => (await fs.promises.stat(longPath(file))).dev);
    return Promise.all(files.map((file) => volumeOf(file)));
  }

  private forget(preparation: Preparation): void {
    if (this.preparations.get(preparation.key) === preparation) this.preparations.delete(preparation.key);
  }

  private async discard(preparation: Preparation): Promise<void> {
    this.forget(preparation);
    await preparation.work?.catch(() => undefined);
    await this.removeCopy(preparation);
  }

  private async removeCopy(preparation: Preparation): Promise<void> {
    const copyPath = preparation.copyPath;
    preparation.copyPath = undefined;
    if (copyPath) await fs.promises.rm(longPath(copyPath), { force: true }).catch(() => undefined);
  }

  private async removeOldCopies(targetDir: string): Promise<void> {
    const key = path.resolve(targetDir).toLowerCase();
    if (this.checkedTargets.has(key)) return;
    this.checkedTargets.add(key);
    for (const name of await fs.promises.readdir(longPath(targetDir)).catch(() => [] as string[])) {
      if (TRANSFER_TEMP_RE.test(name)) await fs.promises.rm(longPath(path.join(targetDir, name)), { force: true }).catch(() => undefined);
    }
  }
}
