import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { packageActivityText, resolveItemStatus } from "../src/shared/status-format";
import type { ItemStatusPhase, PackageExtractProgress } from "../src/shared/status-model";
import type { AppSettings } from "../src/shared/types";
import { createArchive, rarCommand } from "./support/dual-audio-archive";
import { createManagerFixture, createTempRoot, disposeFixtures, waitUntil, type ManagerFixture } from "./support/manager-fixture";

const PHASE_ORDER: ItemStatusPhase[][] = [
  ["queued"],
  ["finished", "extract_parts"],
  ["extract_queued"],
  ["extract_preparing", "extract_password", "extract_password_ok", "extracting", "extract_switch", "extract_check"],
  ["extract_publish", "extract_finalize"],
  ["extracted"]
];

let isolatedTemp = "";
let stopWatching: () => void = () => {};

beforeAll(() => {
  isolatedTemp = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-coordination-"));
  for (const name of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(name, isolatedTemp);
});

afterEach(async () => {
  stopWatching();
  await disposeFixtures();
});

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(isolatedTemp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

interface RealPackage extends ManagerFixture {
  arrive: (fileName: string, options?: { fresh?: boolean }) => void;
  library: () => string[];
  settled: () => Promise<void>;
  phase: (id: string) => ItemStatusPhase;
}

function createPackage(root: string, source: string, name: string, settings: Partial<AppSettings> = {}): RealPackage {
  const files = fs.readdirSync(source).sort();
  const sizes = new Map(files.map((file) => [file, fs.statSync(path.join(source, file)).size]));
  const libraryDir = path.join(root, "library");
  const fixture = createManagerFixture({
    root,
    packages: [{ id: "show", name, status: "downloading", items: files.map((fileName) => ({ id: fileName, fileName, totalBytes: sizes.get(fileName) })) }],
    settings: { cleanupMode: "delete", collectMkvToLibrary: true, mkvLibraryDir: libraryDir, autoRename4sf4sj: true, maxParallelExtract: 2, ...settings }
  });
  Object.assign(fixture.internal.settings, { autoExtract: true, hybridExtract: true });
  fixture.internal.session.running = true;
  fixture.internal.ensureScheduler = async () => undefined;
  fixture.internal.waitForCompletedArchiveFilesToSettle = async () => true;
  return Object.assign(fixture, {
    arrive: (fileName: string, options: { fresh?: boolean } = {}) => {
      const item = fixture.item(fileName);
      const targetPath = path.join(fixture.pkg("show").outputDir, fileName);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.copyFileSync(path.join(source, fileName), targetPath);
      const writtenAt = options.fresh ? new Date() : new Date(Date.now() - 60_000);
      fs.utimesSync(targetPath, writtenAt, writtenAt);
      const bytes = sizes.get(fileName)!;
      Object.assign(item, { status: "completed", targetPath, downloadedBytes: bytes, totalBytes: bytes, progressPercent: 100 });
      fixture.internal.noteItemDownloadCompleted(item, fixture.pkg("show"));
      void fixture.internal.runPackagePostProcessing("show");
    },
    library: () => fs.existsSync(libraryDir) ? fs.readdirSync(libraryDir).filter((file) => file.endsWith(".mkv")).sort() : [],
    settled: () => waitUntil(() => fixture.internal.packagePostProcessTasks.size === 0
      && fixture.internal.packageDeferredPostProcessTasks.size === 0 && fixture.internal.packageHybridPostProcessTasks.size === 0
      && !fixture.internal.packageFileOpChain.has("show"), 30_000),
    phase: (id: string) => resolveItemStatus(fixture.item(id)).phase
  });
}

interface Course {
  phases: Map<string, ItemStatusPhase[]>;
  progress: PackageExtractProgress[];
  labels: string[];
  extractedOrder: string[];
  gaps: number;
}

function watch(fixture: RealPackage): Course {
  const course: Course = { phases: new Map(), progress: [], labels: [], extractedOrder: [], gaps: 0 };
  let active = true;
  stopWatching = () => { active = false; };
  const observe = (): void => {
    if (!active) return;
    const pkg = fixture.pkg("show");
    for (const id of pkg.itemIds) {
      const phase = fixture.phase(id);
      const known = course.phases.get(id) ?? [];
      if (known.at(-1) !== phase) {
        course.phases.set(id, [...known, phase]);
        const archive = id.replace(/\.part\d+\.rar$/, "");
        if (phase === "extracted" && !course.extractedOrder.includes(archive)) course.extractedOrder.push(archive);
      }
    }
    if (pkg.extractProgress && JSON.stringify(pkg.extractProgress) !== JSON.stringify(course.progress.at(-1))) course.progress.push({ ...pkg.extractProgress });
    const label = pkg.postProcess ? packageActivityText(pkg.postProcess) : "";
    if (label !== course.labels.at(-1)) {
      course.labels.push(label);
      if (label === "" && course.labels.length > 1 && pkg.itemIds.every((id) => fixture.item(id).status === "completed")) course.gaps += 1;
    }
    setImmediate(observe);
  };
  observe();
  return course;
}

function expectPhasesInOrder(phases: ItemStatusPhase[]): void {
  const ranks = phases.map((phase) => PHASE_ORDER.findIndex((group) => group.includes(phase)));
  expect(ranks.every((rank) => rank >= 0), `unbekannt: ${phases.join(" > ")}`).toBe(true);
  expect(ranks.every((rank, index) => index === 0 || rank >= ranks[index - 1]), `falsche Folge: ${phases.join(" > ")}`).toBe(true);
}

describe.skipIf(!rarCommand)("unpacking real archives while a package is loading", () => {
  it("unpacks six episodes of three parts each one after the other as they become complete", async () => {
    const root = createTempRoot("mdd-episodes-");
    const source = path.join(root, "source");
    const videos = path.join(root, "videos");
    fs.mkdirSync(source);
    fs.mkdirSync(videos);
    const episode = (number: number): string => `Show.S01E0${number}.German.720p.WEB.x264-GRP`;
    const part = (number: number, index: number): string => `${episode(number)}.part${index}.rar`;
    const hashes = new Map<string, string>();
    for (let number = 1; number <= 6; number += 1) {
      const content = crypto.randomBytes(2_600_000);
      const video = `${episode(number)}.mkv`;
      fs.writeFileSync(path.join(videos, video), content);
      hashes.set(video, crypto.createHash("sha256").update(content).digest("hex"));
      createArchive(path.join(source, `${episode(number)}.rar`), videos, [video], ["-m0", "-v1000000b"]);
    }
    expect(fs.readdirSync(source).sort()).toEqual([1, 2, 3, 4, 5, 6].flatMap((number) => [1, 2, 3].map((index) => part(number, index))));

    const fixture = createPackage(root, source, "Show.S01.German.720p.WEB.x264-GRP");
    const course = watch(fixture);
    const done = (number: number): boolean => fixture.phase(part(number, 1)) === "extracted";
    const inLibrary = (number: number): boolean => fixture.library().includes(`${episode(number)}.mkv`);

    fixture.arrive(part(3, 1));
    fixture.arrive(part(1, 2));
    fixture.arrive(part(3, 3));
    fixture.arrive(part(2, 1));
    await waitUntil(() => fixture.phase(part(1, 2)) === "extract_parts");
    expect(fixture.pkg("show").extractProgress).toMatchObject({ percent: 0, completed: 0, total: 6 });
    fixture.arrive(part(3, 2));
    await waitUntil(() => done(3) && inLibrary(3), 20_000);
    expect(fixture.pkg("show").extractProgress).toMatchObject({ completed: 1, total: 6 });
    expect(fixture.item(part(6, 1)).status).toBe("queued");

    fixture.arrive(part(1, 1));
    fixture.arrive(part(5, 1));
    fixture.arrive(part(1, 3), { fresh: true });
    await waitUntil(() => done(1) && inLibrary(1), 20_000);

    fixture.arrive(part(5, 3));
    fixture.arrive(part(5, 2));
    await waitUntil(() => ["extract_preparing", "extracting", "extracted"].includes(fixture.phase(part(5, 1))), 20_000);
    fixture.arrive(part(2, 3));
    fixture.arrive(part(2, 2));
    await waitUntil(() => done(5) && done(2) && inLibrary(5) && inLibrary(2), 20_000);
    expect(fixture.pkg("show").extractProgress).toMatchObject({ completed: 4, total: 6 });
    expect(fixture.library()).toHaveLength(4);

    for (const index of [2, 1, 3]) fixture.arrive(part(6, index));
    await waitUntil(() => done(6), 20_000);
    for (const index of [3, 2, 1]) fixture.arrive(part(4, index));
    await waitUntil(() => done(4) && fixture.library().length === 6, 20_000);
    await fixture.settled();
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(course.extractedOrder.slice(0, 2)).toEqual([episode(3), episode(1)]);
    expect(course.extractedOrder.slice(2, 4).sort()).toEqual([episode(2), episode(5)]);
    expect(course.extractedOrder.slice(4)).toEqual([episode(6), episode(4)]);
    for (const phases of course.phases.values()) {
      expectPhasesInOrder(phases);
      expect(phases[0]).toBe("queued");
      expect(phases.at(-1)).toBe("extracted");
      expect(phases).toContain("extracting");
    }
    expect(course.phases.get(part(1, 2))).toContain("extract_parts");
    expect(new Set(course.progress.map((progress) => progress.total))).toEqual(new Set([6]));
    const counters = course.progress.map((progress) => progress.completed);
    expect([...new Set(counters)]).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(counters).toEqual([...counters].sort((left, right) => left - right));
    const percents = course.progress.map((progress) => progress.percent);
    expect(percents).toEqual([...percents].sort((left, right) => left - right));
    expect(percents.at(-1)).toBe(100);
    expect(course.gaps).toBeLessThanOrEqual(1);
    expect(course.labels.at(-1)).toBe("");
    expect(fixture.pkg("show").status).toBe("completed");
    for (const [video, hash] of hashes) {
      const content = fs.readFileSync(path.join(root, "library", video));
      expect(crypto.createHash("sha256").update(content).digest("hex")).toBe(hash);
    }
    await waitUntil(() => !fs.existsSync(fixture.pkg("show").outputDir) || fs.readdirSync(fixture.pkg("show").outputDir).filter((file) => file.endsWith(".rar")).length === 0);
  }, 120_000);

  it("unpacks an episode that arrives late next to a large one that is still being unpacked", async () => {
    const root = createTempRoot("mdd-parallel-");
    const source = path.join(root, "source");
    fs.mkdirSync(source);
    const names = ["Show.S01E01.German.720p.x264-GRP", "Show.S01E02.German.720p.x264-GRP"];
    fs.writeFileSync(path.join(root, `${names[0]}.mkv`), crypto.randomBytes(40_000_000).toString("hex"));
    fs.writeFileSync(path.join(root, `${names[1]}.mkv`), crypto.randomBytes(400_000));
    createArchive(path.join(source, `${names[0]}.rar`), root, [`${names[0]}.mkv`], ["-m1"]);
    createArchive(path.join(source, `${names[1]}.rar`), root, [`${names[1]}.mkv`], ["-m0"]);
    const fixture = createPackage(root, source, "Show.S01.German.720p.x264-GRP");
    const course = watch(fixture);
    const rounds = vi.spyOn(fixture.internal, "runHybridExtraction");
    fixture.arrive(`${names[0]}.rar`);
    await waitUntil(() => fixture.phase(`${names[0]}.rar`) === "extracting", 20_000);
    expect(rounds).toHaveBeenCalledTimes(1);
    fixture.arrive(`${names[1]}.rar`);
    await waitUntil(() => fixture.phase(`${names[1]}.rar`) === "extracted", 20_000);
    expect(rounds).toHaveBeenCalledTimes(1);
    expect(["extracting", "extract_publish"]).toContain(fixture.phase(`${names[0]}.rar`));
    await waitUntil(() => fixture.library().length === 2, 20_000);
    await fixture.settled();
    expect(course.extractedOrder).toEqual([`${names[1]}.rar`, `${names[0]}.rar`]);
    expect(course.progress.some((progress) => progress.active === 2)).toBe(true);
    expect(course.progress.at(-1)).toMatchObject({ percent: 100, completed: 2, total: 2 });
    expect(fixture.pkg("show").status).toBe("completed");
  }, 90_000);

  it("keeps an archive with archives inside until they are unpacked too", async () => {
    const root = createTempRoot("mdd-nested-");
    const source = path.join(root, "source");
    const inner = path.join(root, "inner");
    fs.mkdirSync(source);
    fs.mkdirSync(inner);
    for (const name of ["Show.S01E01.German.720p.x264-GRP", "Show.S01E02.German.720p.x264-GRP"]) {
      fs.writeFileSync(path.join(root, `${name}.mkv`), crypto.randomBytes(400_000));
      createArchive(path.join(inner, `${name}.rar`), root, [`${name}.mkv`], ["-m0"]);
    }
    createArchive(path.join(source, "Show.S01.rar"), root, ["inner"], ["-m0", "-r", "-v500000b"]);
    const parts = fs.readdirSync(source).sort();
    expect(parts.length).toBeGreaterThan(1);
    const fixture = createPackage(root, source, "Show.S01.German.720p.x264-GRP");
    const course = watch(fixture);
    let outerFilesAtFirstVideo: string[] | undefined;
    for (const file of parts) fixture.arrive(file);
    await waitUntil(() => {
      if (fixture.library().length > 0) outerFilesAtFirstVideo ??= parts.filter((file) => fs.existsSync(path.join(fixture.pkg("show").outputDir, file)));
      return fixture.library().length === 2;
    }, 20_000);
    await fixture.settled();
    expect(outerFilesAtFirstVideo).toEqual(parts);
    expect(fixture.phase(parts[0])).toBe("extracted");
    expect(fixture.pkg("show").status).toBe("completed");
    expect(course.progress.at(-1)).toMatchObject({ percent: 100, completed: 1, total: 1 });
    await waitUntil(() => parts.every((file) => !fs.existsSync(path.join(fixture.pkg("show").outputDir, file))));
  }, 60_000);

  it("never shows a package as unpacked or deletes it when an archive inside is damaged", async () => {
    const root = createTempRoot("mdd-nested-broken-");
    const source = path.join(root, "source");
    const inner = path.join(root, "inner");
    fs.mkdirSync(source);
    fs.mkdirSync(inner);
    for (const name of ["Show.S01E01.German.720p.x264-GRP", "Show.S01E02.German.720p.x264-GRP"]) {
      fs.writeFileSync(path.join(root, `${name}.mkv`), crypto.randomBytes(400_000));
      execFileSync(rarCommand, ["a", "-idq", "-m0", path.join(inner, `${name}.rar`), `${name}.mkv`], { cwd: root, windowsHide: true });
    }
    const damaged = fs.openSync(path.join(inner, "Show.S01E02.German.720p.x264-GRP.rar"), "r+");
    fs.writeSync(damaged, Buffer.alloc(20_000, 0x5a), 0, 20_000, 100_000);
    fs.closeSync(damaged);
    createArchive(path.join(source, "Show.S01.rar"), root, ["inner"], ["-m0", "-r"]);
    const fixture = createPackage(root, source, "Show.S01.German.720p.x264-GRP");
    const course = watch(fixture);
    fixture.arrive("Show.S01.rar");
    await waitUntil(() => fixture.library().length === 1, 30_000);
    await fixture.settled();
    expect(resolveItemStatus(fixture.item("Show.S01.rar"))).toMatchObject({ phase: "extract_error", reason: "nested_archive" });
    expect(course.phases.get("Show.S01.rar")).not.toContain("extracted");
    expect(fixture.pkg("show").status).toBe("failed");
    expect(fs.existsSync(path.join(fixture.pkg("show").outputDir, "Show.S01.rar"))).toBe(true);
    expect(course.progress.at(-1)!.completed).toBe(0);
  }, 90_000);
});
