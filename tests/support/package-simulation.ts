import fs from "node:fs";
import path from "node:path";
import { getActiveDiskExtractionCount } from "../../src/main/processing-budget";
import { extractionLimiter } from "../../src/main/extraction-limiter";
import { rarRepairLane } from "../../src/main/rar-repair";
import { resolveItemStatus, resolvePackageActivity } from "../../src/shared/status-format";
import type { AppSettings, DownloadItem, PackageEntry } from "../../src/shared/types";
import { damagedRarBytes, fakeRar, rarBytes, type FakeArchive } from "./fake-rar-tool";
import { createManagerFixture, type ManagerFixture } from "./manager-fixture";

type Damage = "none" | "first-load" | "repairable" | "no-record" | "beyond-repair";
type Inner = "intact" | "repairable" | "no-record";

interface SimulatedLink {
  id: string;
  packageId: string;
  fileName: string;
  shownName: string;
  archive?: SimulatedArchive;
  leading: boolean;
  offline: boolean;
  loads: number;
}

interface SimulatedArchive {
  name: string;
  packageId: string;
  links: SimulatedLink[];
  damage: Damage;
  inner?: Inner;
  diskFullOnce: boolean;
  finishedVersions: string[];
}

export interface SimulationResult {
  violations: string[];
  history: string[];
  fixture: ManagerFixture;
}

const ACTION_COUNT = 14;
const SETTLE_TIMEOUT_MS = 60_000;
const PADDING_BYTES = 6_000;

function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const delay = (milliseconds: number, signal?: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const finish = (): void => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", finish);
    resolve();
  };
  const timer = setTimeout(finish, milliseconds);
  signal?.addEventListener("abort", finish, { once: true });
});

export class PackageSimulation {
  readonly history: string[] = [];
  private readonly random: () => number;
  private readonly links = new Map<string, SimulatedLink>();
  private readonly archives: SimulatedArchive[] = [];
  private readonly interrupted = new Set<string>();
  private readonly violations: string[] = [];
  private readonly startedAt = Date.now();
  private fixture!: ManagerFixture;

  constructor(private readonly seed: number, private readonly actionCount = ACTION_COUNT) {
    this.random = createRandom(seed * 7919 + 13);
  }

  async run(): Promise<SimulationResult> {
    this.createPackages();
    await this.fixture.manager.start();
    for (let step = 0; step < this.actionCount; step += 1) {
      await delay(this.between(5, 220));
      await this.act();
    }
    await this.finish();
    await this.checkEnd();
    return { violations: this.violations, history: this.history, fixture: this.fixture };
  }

  private note(text: string): void {
    this.history.push(`${String(Date.now() - this.startedAt).padStart(6)} ${text}`);
  }

  private between(low: number, high: number): number {
    return Math.floor(low + this.random() * (high - low + 1));
  }

  private chance(share: number): boolean {
    return this.random() < share;
  }

  private pick<T>(values: readonly T[]): T {
    return values[Math.floor(this.random() * values.length)];
  }

  private createPackages(): void {
    const specs: Array<{ id: string; links: SimulatedLink[] }> = [];
    for (let packageNumber = 1; packageNumber <= 6; packageNumber += 1) {
      const packageId = `p${packageNumber}`;
      const links: SimulatedLink[] = [];
      const lateNames = this.chance(0.3);
      const archiveCount = this.between(1, 4);
      for (let archiveNumber = 1; archiveNumber <= archiveCount; archiveNumber += 1) {
        links.push(...this.createArchive(packageId, `Show.S0${packageNumber}E0${archiveNumber}`).links);
      }
      if (this.chance(0.3)) links.push(this.createLink(packageId, `Show.S0${packageNumber}.nfo`, true));
      if (lateNames) for (const link of links) link.shownName = `${this.hex(32)}`;
      specs.push({ id: packageId, links });
    }
    const settings: Partial<AppSettings> = {
      autoExtract: true,
      hybridExtract: this.chance(0.8),
      autoExtractWhenStopped: this.chance(0.5),
      maxParallelExtract: 2,
      maxParallel: this.between(2, 6),
      cleanupMode: this.pick(["delete", "delete", "none"] as const),
      completedCleanupPolicy: this.pick(["never", "never", "package_done", "immediate"] as const),
      spreadDownloadsAcrossPackages: this.chance(0.5),
      enableIntegrityCheck: false
    };
    this.fixture = createManagerFixture({
      packages: specs.map(({ id, links }) => ({ id, items: links.map((link) => ({ id: link.id, fileName: link.shownName, targetPath: "", totalBytes: null })) })),
      settings
    });
    this.note(`settings ${JSON.stringify(settings)}`);
    for (const { id, links } of specs) this.note(`package ${id}: ${links.map((link) => `${link.fileName}${link.offline ? "(offline)" : ""}${link.shownName !== link.fileName ? "(late)" : ""}`).join(" ")}`);
    for (const archive of this.archives) this.note(`archive ${archive.name}: damage=${archive.damage} inner=${archive.inner ?? "-"} diskFull=${archive.diskFullOnce}`);
    this.connectManager();
    this.connectTool();
  }

  private hex(length: number): string {
    return Array.from({ length }, () => Math.floor(this.random() * 16).toString(16)).join("");
  }

  private createLink(packageId: string, fileName: string, leading: boolean, archive?: SimulatedArchive): SimulatedLink {
    const link: SimulatedLink = { id: `${packageId}-${fileName}`, packageId, fileName, shownName: fileName, leading, offline: this.chance(0.04), loads: 0, archive };
    this.links.set(link.id, link);
    return link;
  }

  private createArchive(packageId: string, name: string): SimulatedArchive {
    const parts = this.pick([1, 1, 2, 3]);
    const damage: Damage = this.chance(0.6) ? "none" : this.pick(["first-load", "repairable", "no-record", "beyond-repair"] as const);
    const archive: SimulatedArchive = {
      name, packageId, links: [], damage, diskFullOnce: this.chance(0.08), finishedVersions: [],
      ...(damage === "none" && this.chance(0.3) ? { inner: this.pick(["intact", "repairable", "no-record"] as const) } : {})
    };
    for (let part = 1; part <= parts; part += 1) {
      archive.links.push(this.createLink(packageId, parts === 1 ? `${name}.rar` : `${name}.part${part}.rar`, part === 1, archive));
    }
    this.archives.push(archive);
    return archive;
  }

  private connectManager(): void {
    const { internal, manager } = this.fixture;
    manager.setFileStabilizeMinAgeMsForTests(0);
    internal.waitForCompletedArchiveFilesToSettle = async () => true;
    const sleepScheduler = internal.sleepScheduler.bind(internal);
    internal.sleepScheduler = (milliseconds: number) => sleepScheduler(Math.min(milliseconds, 40));
    internal.debridService.unrestrictLink = async (url: string, signal: AbortSignal) => {
      const link = this.links.get(decodeURIComponent(new URL(url).pathname.slice(1)))!;
      await delay(this.between(1, 25), signal);
      if (signal.aborted) throw new Error("aborted:unrestrict");
      if (link.offline) throw new Error("source_link_offline:hoster:Datei gelöscht");
      const bytes = this.contentOf(link);
      return { provider: "realdebrid", providerLabel: "Real-Debrid", fileName: link.fileName, fileSize: bytes.length, directUrl: `https://direct.example/${link.fileName}`, retriesUsed: 0, skipTlsVerify: false };
    };
    internal.downloadToFile = async (active: any, _url: string, targetPath: string) => {
      const link = this.links.get(active.itemId)!;
      const item: DownloadItem = internal.session.items[active.itemId];
      const bytes = this.contentOf(link);
      const signal: AbortSignal = active.abortController.signal;
      await delay(this.between(2, 90), signal);
      if (signal.aborted) throw new Error(`aborted:${active.abortReason}`);
      await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.promises.writeFile(targetPath, bytes.subarray(0, bytes.length >> 1));
      item.downloadedBytes = bytes.length >> 1;
      await delay(this.between(2, 60), signal);
      if (signal.aborted) throw new Error(`aborted:${active.abortReason}`);
      await fs.promises.writeFile(targetPath, bytes);
      item.downloadedBytes = bytes.length;
      item.totalBytes = bytes.length;
      link.loads += 1;
      this.note(`loaded ${link.fileName} #${link.loads}`);
      return { resumable: true };
    };
  }

  private contentOf(link: SimulatedLink): Buffer {
    const padding = `${link.fileName}:`.padEnd(PADDING_BYTES, ".");
    if (!link.archive) return Buffer.from(padding);
    const damage = link.leading ? link.archive?.damage ?? "none" : "none";
    if (damage === "none" || (damage === "first-load" && link.loads > 0)) return rarBytes({ content: `${padding}original` });
    return damagedRarBytes({ content: padding, recoveryRecord: damage === "repairable" || damage === "beyond-repair" });
  }

  private connectTool(): void {
    for (const archive of this.archives) {
      const outerName = archive.links[0].fileName;
      const innerName = `inner.${archive.name}.rar`;
      const files: Record<string, Buffer | string> = { [`${archive.name}.mkv`]: "film" };
      if (archive.inner) {
        files[innerName] = archive.inner === "intact"
          ? rarBytes({ content: `${"i".repeat(PADDING_BYTES)}original` })
          : damagedRarBytes({ content: "i".repeat(PADDING_BYTES), recoveryRecord: archive.inner === "repairable" });
        fakeRar.archives.set(innerName, this.withDelays({ files: { [`inner.${archive.name}.mkv`]: "film" } }));
      }
      const normal = this.failsWithoutAllParts(this.withDelays({ files, repair: archive.damage === "beyond-repair" ? { result: "still-damaged" } : {} }), archive);
      fakeRar.archives.set(outerName, archive.diskFullOnce
        ? this.withDelays({ exitCode: 9, output: "There is not enough space on the disk" })
        : normal);
      archive.links[0].archive = Object.assign(archive, { normal });
    }
    fakeRar.onStart = (fileName) => {
      const archive = this.archives.find(({ links }) => links[0].fileName === fileName);
      this.note(`unpack ${fileName}`);
      if (!archive) return;
      const missing = this.missingParts(archive);
      const stillLoading = missing.filter(({ id }) => {
        const item = this.fixture.session.items[id];
        return item && !["completed", "failed", "cancelled"].includes(item.status);
      });
      if (missing.length > 0) this.note(`incomplete ${fileName}: ${missing.map((link) => link.fileName).join(", ")}`);
      if (stillLoading.length > 0) this.violations.push(`${fileName} wurde ohne ${stillLoading.map((link) => link.fileName).join(", ")} entpackt`);
      if (archive.diskFullOnce) {
        archive.diskFullOnce = false;
        fakeRar.archives.set(fileName, (archive as SimulatedArchive & { normal: FakeArchive }).normal);
        return;
      }
      archive.finishedVersions.push(archive.links.map((link) => link.loads).join("."));
    };
    fakeRar.onRepairStart = (fileName) => this.note(`repair ${fileName}`);
  }

  private missingParts(archive: SimulatedArchive): SimulatedLink[] {
    return archive.links.filter((link) => {
      const target = path.join(this.fixture.outputDir, archive.packageId, link.fileName);
      return !fs.existsSync(target) || fs.statSync(target).size < PADDING_BYTES;
    });
  }

  private failsWithoutAllParts(plan: FakeArchive, archive: SimulatedArchive): FakeArchive {
    const gate = Object.getOwnPropertyDescriptor(plan, "gate")!.get!;
    const { output, exitCode } = plan;
    let incomplete = false;
    return Object.defineProperties(plan, {
      gate: { get: () => { incomplete = this.missingParts(archive).length > 0; return gate(); } },
      output: { get: () => incomplete ? "Cannot find volume" : output },
      exitCode: { get: () => incomplete ? 10 : exitCode }
    });
  }

  private withDelays(archive: FakeArchive): FakeArchive {
    const pause = (low: number, high: number): Promise<void> => delay(this.between(low, high));
    Object.defineProperty(archive, "gate", { configurable: true, get: () => pause(1, 90) });
    const repair = archive.repair ?? {};
    Object.defineProperty(repair, "gate", { get: () => pause(20, 250) });
    return Object.assign(archive, { repair });
  }

  private async act(): Promise<void> {
    const { manager, session, internal } = this.fixture;
    const packages = Object.values(session.packages);
    const items = Object.values(session.items);
    if (packages.length === 0 || items.length === 0) return;
    const pkg = this.pick(packages);
    const item = this.pick(items);
    const choice = this.random();
    const interrupt = (packageId: string): void => { this.interrupted.add(packageId); };
    if (choice < 0.1) {
      const queued = items.filter((entry) => entry.status === "queued");
      if (queued.length === 0) return;
      const skipped = this.pick(queued);
      this.note(`skip ${skipped.id}`);
      manager.skipItems([skipped.id]);
    } else if (choice < 0.18) {
      this.note(`remove ${item.id}`);
      interrupt(item.packageId);
      manager.removeItem(item.id);
    } else if (choice < 0.3) {
      this.note(`reset item ${item.id}`);
      interrupt(item.packageId);
      void manager.resetItems([item.id]);
    } else if (choice < 0.36) {
      this.note(`reset package ${pkg.id}`);
      interrupt(pkg.id);
      void manager.resetPackage(pkg.id);
    } else if (choice < 0.6) {
      this.note(`toggle ${pkg.id} ${pkg.enabled ? "off" : "on"}`);
      interrupt(pkg.id);
      manager.togglePackage(pkg.id);
    } else if (choice < 0.75) {
      if (session.running) {
        this.note("stop");
        packages.forEach(({ id }) => interrupt(id));
        manager.stop();
      } else {
        this.note("start");
        void manager.start();
      }
    } else if (choice < 0.87) {
      this.note(`extract now ${pkg.id}`);
      interrupt(pkg.id);
      void manager.extractNow(pkg.id).then((result) => this.note(`extract now ${pkg.id}: ${JSON.stringify(result)}`));
    } else if (choice < 0.92) {
      this.note(`pause ${manager.togglePause()}`);
    } else if (choice < 0.97) {
      const priority = this.pick(["high", "normal", "low"] as const);
      this.note(`priority ${pkg.id} ${priority}`);
      manager.setPackagePriority(pkg.id, priority);
    } else {
      this.note("space is free again");
      internal.retryDiskWaitingPackages(Date.now(), true);
    }
  }

  private busy(): string[] {
    const { internal, session } = this.fixture;
    const reasons: string[] = [];
    if (session.running) reasons.push("running");
    if (internal.activeTasks.size > 0) reasons.push(`downloads=${[...internal.activeTasks.keys()].join(",")}`);
    if (internal.packagePostProcessTasks.size > 0) reasons.push(`tasks=${[...internal.packagePostProcessTasks.keys()].join(",")}`);
    if (internal.hasAnyDeferredPostProcessPending()) reasons.push("deferred");
    if (internal.packageHybridPostProcessTasks.size > 0) reasons.push("hybrid follow-up");
    if (internal.packageDiskRetryAfterByPackage.size > 0) reasons.push(`disk wait=${[...internal.packageDiskRetryAfterByPackage.keys()].join(",")}`);
    if (fakeRar.running.size > 0) reasons.push(`tool=${[...fakeRar.running].join(",")}`);
    return reasons;
  }

  private async finish(): Promise<void> {
    const { manager, session, internal } = this.fixture;
    if (session.paused) this.note(`pause ${manager.togglePause()}`);
    for (const pkg of Object.values(session.packages)) {
      if (pkg.enabled) continue;
      this.note(`toggle ${pkg.id} on (end)`);
      manager.togglePackage(pkg.id);
    }
    const deadline = Date.now() + SETTLE_TIMEOUT_MS;
    let quietRounds = 0;
    let starts = 0;
    while (quietRounds < 6) {
      const reasons = this.busy();
      if (Date.now() > deadline) {
        this.violations.push(`Kommt nicht zur Ruhe: ${reasons.join(" ")}`);
        return;
      }
      if (reasons.length === 0) {
        const open = Object.values(session.items).some((item) => !["completed", "failed"].includes(item.status) && !(item.status === "cancelled" && resolveItemStatus(item).phase !== "stopped"));
        if (starts === 0 || (open && starts < 4)) {
          starts += 1;
          this.note(`start (end ${starts})`);
          await manager.start();
          quietRounds = 0;
          continue;
        }
        quietRounds += 1;
      } else {
        quietRounds = 0;
      }
      if (internal.packageDiskRetryAfterByPackage.size > 0) internal.retryDiskWaitingPackages(Date.now(), true);
      await delay(40);
    }
  }

  private describe(pkg: PackageEntry): string {
    return `${pkg.id} status=${pkg.status} activity=${resolvePackageActivity(pkg)?.phase ?? "-"} items=[${pkg.itemIds.map((id) => {
      const item = this.fixture.session.items[id];
      return item ? `${item.fileName}:${item.status}/${resolveItemStatus(item).phase}` : `${id}:fehlt`;
    }).join(" ")}] operations=[${(pkg.archiveOperations ?? []).map((operation) => `${operation.name}:${operation.status}`).join(" ")}] errors=${pkg.postProcessErrorCategory ?? "-"}/${pkg.cleanupErrorCategory ?? "-"}`;
  }

  private async checkEnd(): Promise<void> {
    const { internal, session, manager } = this.fixture;
    const startedBefore = fakeRar.started.length;
    await delay(300);
    if (fakeRar.started.length !== startedBefore) this.violations.push("Nach dem Ende wurde weiter entpackt");
    await internal.cleanupQueue;
    const expectZero = (name: string, value: number): void => { if (value !== 0) this.violations.push(`${name}=${value}`); };
    expectZero("packagePostProcessActive", internal.packagePostProcessActive);
    expectZero("packagePostProcessWaiters", internal.packagePostProcessWaiters.length);
    for (const name of ["packagePostProcessTasks", "packagePostProcessAbortControllers", "packageDeferredPostProcessTasks", "packageDeferredPostProcessAbortControllers",
      "packageHybridPostProcessTasks", "packageHybridPostProcessControllers", "packageHybridPostProcessActivities", "packageRepairs", "extractionStartHolds", "archiveFeeds",
      "archiveFollowUps", "packageDiskRetryAfterByPackage", "diskLeasesByOwner", "activeTasks", "runContexts", "packagesYieldingSlot", "hybridExtractRequeue",
      "forcedExtractionPackages", "interruptedDeferredPackages", "postponedMetadataRenames", "packageFileOpChain", "activeRemuxCountByPackage"]) {
      expectZero(name, internal[name].size);
    }
    for (const context of internal.runContexts.values()) {
      this.violations.push(`Laufkontext: fertig=${context.downloadsFinished} aktiv=${internal.activeRunContextId === context.id} ${[...context.packageGenerations].map(([id, generation]) =>
        `${id}:${generation}/${session.packages[id]?.resultGeneration ?? "entfernt"}/${internal.finalizedPackageResults.has(`${id}:${generation}`) ? "fertig" : "OFFEN"}`).join(" ")}`);
    }
    for (const id of internal.interruptedDeferredPackages) this.violations.push(`Unterbrochen: ${session.packages[id] ? this.describe(session.packages[id]) : `${id} entfernt`}`);
    expectZero("Reparaturen", rarRepairLane.snapshot().active + rarRepairLane.snapshot().waiting);
    expectZero("Entpacker", extractionLimiter.snapshot().active + extractionLimiter.snapshot().waiting);
    expectZero("Entpacken auf der Festplatte", getActiveDiskExtractionCount());
    expectZero("Speicherreservierung", [...internal.diskReservations.getReservedBytesByVolume().values()].reduce((total: number, bytes: number) => total + bytes, 0));
    expectZero("Tonspur-Plätze", internal.deferredAudioStripLimiter.snapshot().active + internal.deferredAudioStripLimiter.snapshot().waiting);
    if (internal.isPostProcessBackpressureActive()) this.violations.push("Downloads werden noch zurückgehalten");
    if (session.running) this.violations.push("Der Lauf ist nicht beendet");
    for (const pkg of Object.values(session.packages)) this.checkPackage(pkg);
    manager.getSnapshot();
  }

  private checkPackage(pkg: PackageEntry): void {
    const { session, outputDir, internal } = this.fixture;
    const items = pkg.itemIds.map((id) => session.items[id]).filter(Boolean) as DownloadItem[];
    const report = (text: string): void => { this.violations.push(`${text} | ${this.describe(pkg)}`); };
    const phaseOf = (item: DownloadItem): string => resolveItemStatus(item).phase;
    if (resolvePackageActivity(pkg)) report("Paketaktivität ist übrig");
    if (items.some((item) => !["completed", "failed", "cancelled"].includes(item.status))) report("Datei ohne Endzustand");
    const failed = items.some((item) => item.status === "failed" || ["extract_error", "extract_part_missing"].includes(phaseOf(item)));
    const expected = failed ? "failed" : items.some((item) => item.status === "completed") ? "completed" : "cancelled";
    const hasSkippedLink = items.some((item) => item.status === "cancelled");
    const leftTheList = (pkg.cleanedCompletedItemCount ?? 0) > 0;
    const removedArchiveFailed = (pkg.archiveOperations ?? []).some(({ status, itemIds }) => status === "failed" && !itemIds.some((id) => session.items[id]));
    if (items.length > 0 && pkg.status !== expected && !((hasSkippedLink || removedArchiveFailed) && pkg.status === "failed") && !(leftTheList && pkg.status === "completed")) report(`Paketstatus ${pkg.status} statt ${expected}`);
    if (!internal.settings.hybridExtract && items.some((item) => item.status === "failed")) return;
    for (const archive of this.archives) {
      if (archive.packageId !== pkg.id) continue;
      const members = archive.links.map((link) => session.items[link.id]);
      if (members.some((item) => !item) || members.some((item) => item!.status !== "completed")) continue;
      const phases = members.map((item) => phaseOf(item!));
      if (this.missingParts(archive).length > 0 && phases.some((phase) => phase !== "extracted")) continue;
      const canBeUnpacked = !["no-record", "beyond-repair"].includes(archive.damage) && archive.inner !== "no-record";
      if (canBeUnpacked && phases.some((phase) => phase !== "extracted")) report(`${archive.name} (${archive.damage}, ${archive.inner ?? "-"}) ist nicht entpackt`);
      if (!canBeUnpacked && phases.some((phase) => phase !== "extract_error")) report(`${archive.name} (${archive.damage}, ${archive.inner ?? "-"}) zeigt keinen Fehler`);
      const films = [`${archive.name}.mkv`, ...(archive.inner ? [`inner.${archive.name}.mkv`] : [])];
      if (canBeUnpacked) for (const film of films) if (!this.containsFile(pkg.extractDir, film)) report(`${film} fehlt`);
      if (!canBeUnpacked) {
        for (const link of archive.links) {
          if (!fs.existsSync(path.join(outputDir, pkg.id, link.fileName))) report(`${link.fileName} wurde trotz Fehler gelöscht`);
        }
      }
      if (archive.damage === "none" && !archive.inner && !this.interrupted.has(pkg.id)) {
        const counts = new Map<string, number>();
        for (const version of archive.finishedVersions) counts.set(version, (counts.get(version) ?? 0) + 1);
        if ([...counts.values()].some((count) => count !== 1)) report(`${archive.name} wurde mehrfach entpackt: ${archive.finishedVersions.join(" ")}`);
      }
    }
  }

  private containsFile(directory: string, name: string): boolean {
    if (!fs.existsSync(directory)) return false;
    return fs.readdirSync(directory, { recursive: true }).some((entry) => path.basename(String(entry)) === name);
  }
}
