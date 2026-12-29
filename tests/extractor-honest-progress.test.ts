import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import AdmZip from "adm-zip";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtractArchiveFailureInfo, ExtractOptions, ExtractProgressUpdate } from "../src/main/extractor";
import { createArchive, createMovie, mediaToolsAvailable, rarCommand } from "./support/dual-audio-archive";

type Step = { out?: string; err?: string; allocate?: [string, number]; write?: string; wait?: number; exit?: number };
type FakeTool = (args: string[], command: string) => Step[] | undefined;

const fixture = vi.hoisted(() => ({
  tool: undefined as undefined | ((args: string[], command: string) => unknown),
  realProcess: false,
  playInProcess: undefined as undefined | ((steps: unknown, args: string[]) => unknown),
  script: ""
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (...args: any[]) => fixture.tool
      ? args.at(-1)(new Error("test subprocess unavailable"), "", "")
      : (actual.execFile as any)(...args),
    spawnSync: (...args: any[]) => fixture.tool
      ? { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
      : (actual.spawnSync as any)(...args),
    spawn: (command: string, args: string[], options: any) => {
      if (!fixture.tool) return actual.spawn(command, args, options);
      const steps = fixture.tool(args, command);
      if (fixture.realProcess && steps) {
        return actual.spawn(process.execPath, [fixture.script, JSON.stringify(steps), args.at(-1) || ""], { windowsHide: true });
      }
      return fixture.playInProcess!(steps, args);
    }
  };
});

const RAR_STUB = Buffer.from("526172211a070100", "hex");
const sevenZip = ["C:\\Program Files\\7-Zip\\7z.exe", "C:\\Program Files (x86)\\7-Zip\\7z.exe"].find(file => fs.existsSync(file)) || "";
const originalBackend = process.env.RD_EXTRACT_BACKEND;
const roots: string[] = [];
let extractor: typeof import("../src/main/extractor") | undefined;

const REAL_TOOL = `
const fs = require("node:fs");
const path = require("node:path");
const [steps, target] = [JSON.parse(process.argv[2]), process.argv[3]];
(async () => {
  for (const step of steps) {
    if (step.wait) await new Promise(resolve => setTimeout(resolve, step.wait));
    if (step.allocate) {
      fs.mkdirSync(target, { recursive: true });
      const file = fs.openSync(path.join(target, step.allocate[0]), "w");
      fs.ftruncateSync(file, step.allocate[1]);
      fs.closeSync(file);
    }
    if (step.out) fs.writeSync(1, step.out);
    if (step.exit !== undefined) process.exitCode = step.exit;
  }
})();
`;

function outputDirectory(args: string[]): string {
  return args.find(arg => /^-o.{3,}/.test(arg))?.slice(2) || args[args.length - 1];
}

fixture.playInProcess = (planned, args) => {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true
  });
  void (async () => {
    await Promise.resolve();
    const steps = (planned as Step[] | undefined) ?? [{ exit: 0 }];
    for (const step of steps) {
      if (step.wait) await new Promise(resolve => setTimeout(resolve, step.wait));
      const target = outputDirectory(args);
      if (step.allocate) {
        fs.mkdirSync(target, { recursive: true });
        fs.writeFileSync(path.join(target, step.allocate[0]), "");
        fs.truncateSync(path.join(target, step.allocate[0]), step.allocate[1]);
      }
      if (step.write) {
        fs.mkdirSync(target, { recursive: true });
        fs.writeFileSync(path.join(target, step.write), "verified");
      }
      if (step.out) child.stdout.emit("data", step.out);
      if (step.err) child.stderr.emit("data", step.err);
      if (step.exit !== undefined) child.emit("close", step.exit);
    }
  })();
  return child;
};

function workspace(files: Record<string, Buffer | string> = {}): { root: string; packageDir: string; targetDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-honest-"));
  roots.push(root);
  const packageDir = path.join(root, "pkg");
  fs.mkdirSync(packageDir);
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(packageDir, name), content);
  return { root, packageDir, targetDir: path.join(root, "out") };
}

async function run(dirs: { packageDir: string; targetDir: string }, options: Partial<ExtractOptions> = {}, backend = "legacy") {
  vi.resetModules();
  process.env.RD_EXTRACT_BACKEND = backend;
  extractor = await import("../src/main/extractor");
  const updates: ExtractProgressUpdate[] = [];
  const failures: ExtractArchiveFailureInfo[] = [];
  const result = await extractor.extractPackageArchives({
    packageDir: dirs.packageDir,
    targetDir: dirs.targetDir,
    cleanupMode: "none",
    conflictMode: "overwrite",
    removeLinks: false,
    removeSamples: false,
    maxParallel: 1,
    onProgress: update => updates.push(update),
    onArchiveFailure: failure => { failures.push(failure); },
    ...options
  });
  return { result, updates, failures };
}

function useTool(tool: FakeTool, realProcess = false): void {
  fixture.tool = (args, command) => tool(args, command);
  fixture.realProcess = realProcess;
}

function isUnpacking(args: string[]): boolean {
  return args[0] === "x" || args[0] === "e";
}

function running(updates: ExtractProgressUpdate[], archiveName: string): ExtractProgressUpdate[] {
  return updates.filter(update => update.archiveName === archiveName && update.phase === "extracting" && !update.archiveDone);
}

function timeline(updates: ExtractProgressUpdate[]): string[] {
  return updates.map(update => `${update.activity} ${update.percentKnown ? update.archivePercent : "?"}`);
}

function shownPercents(updates: ExtractProgressUpdate[]): number[] {
  return updates.filter(update => update.activity === "extracting" && update.percentKnown).map(update => Number(update.archivePercent));
}

function damageAt(filePath: string, position: number): void {
  const handle = fs.openSync(filePath, "r+");
  fs.writeSync(handle, Buffer.from("beschaedigt"), 0, 11, position);
  fs.closeSync(handle);
}

afterEach(async () => {
  extractor?.shutdownDaemon();
  await new Promise(resolve => setImmediate(resolve));
  fixture.tool = undefined;
  fixture.realProcess = false;
  vi.restoreAllMocks();
  if (originalBackend === undefined) delete process.env.RD_EXTRACT_BACKEND;
  else process.env.RD_EXTRACT_BACKEND = originalBackend;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("percent of a running extraction", () => {
  it("never exceeds what the tool printed although the full output file exists at once", async () => {
    const dirs = workspace({ "film.rar": Buffer.concat([RAR_STUB, Buffer.alloc(1_000_000)]) });
    fixture.script = path.join(dirs.root, "tool.cjs");
    fs.writeFileSync(fixture.script, REAL_TOOL);
    useTool(args => isUnpacking(args)
      ? [
        { out: "\r\nExtracting  film.mkv      " }, { allocate: ["film.mkv", 1_000_000] },
        { out: "\b\b\b\b  1%" }, { wait: 300 }, { out: "\b\b\b\b  2%" }, { wait: 7_200 },
        { out: "\b\b\b\b  3%" }, { wait: 200 }, { out: "\b\b\b\b 50%" }, { wait: 200 }, { exit: 0 }
      ]
      : [{ exit: 0 }], true);
    const seenAt: number[] = [];
    const updates: ExtractProgressUpdate[] = [];
    const { result } = await run(dirs, { onProgress: update => { updates.push(update); seenAt.push(Date.now()); } });
    expect(result).toMatchObject({ extracted: 1, failed: 0 });
    const active = running(updates, "film.rar");
    expect(shownPercents(active)).toEqual([1, 2, 3, 50]);
    const silentFrom = seenAt[updates.findIndex(update => update.archivePercent === 2)];
    const silentUntil = seenAt[updates.findIndex(update => update.archivePercent === 3)];
    expect(silentUntil - silentFrom).toBeGreaterThan(6_500);
    expect(updates.filter((_, index) => seenAt[index] > silentFrom && seenAt[index] < silentUntil)).toEqual([]);
  }, 30_000);

  it("reports no percent and no repeated updates for a tool that prints nothing", async () => {
    const dirs = workspace({ "film.rar": Buffer.concat([RAR_STUB, Buffer.alloc(500_000)]) });
    useTool(args => isUnpacking(args) ? [{ allocate: ["film.mkv", 500_000] }, { wait: 3_600 }, { exit: 0 }] : undefined);
    const { updates } = await run(dirs);
    const beforeEnd = running(updates, "film.rar").filter(update => !["publish_wait", "publishing"].includes(String(update.activity)));
    expect(timeline(beforeEnd)).toEqual(["opening ?", "password ?"]);
    expect(beforeEnd.every(update => update.archivePercent === 0 && update.percentKnown === false)).toBe(true);
  }, 15_000);

  it("keeps percent signs of file names out of the progress", async () => {
    const dirs = workspace({ "film.rar": RAR_STUB });
    useTool(args => isUnpacking(args)
      ? [{ out: "\r\nExtracting  100% Wolf.mkv      " }, { out: "\b\b\b\b  4%" }, { out: "\b\b\b\b 20%" }, { write: "100% Wolf.mkv" }, { exit: 0 }]
      : undefined);
    const { updates } = await run(dirs);
    expect(shownPercents(running(updates, "film.rar"))).toEqual([4, 20]);
  });

  it("starts again at the percent of the second run after a path error", async () => {
    const dirs = workspace({ "film.rar": RAR_STUB });
    useTool(args => {
      if (args[0] === "x") return [{ out: "\b\b\b\b 10%" }, { out: "\b\b\b\b 60%" }, { err: "Cannot create film.mkv\r\nTotal errors: 1" }, { exit: 9 }];
      if (args[0] === "e") return [{ out: "\b\b\b\b  5%" }, { out: "\b\b\b\b 20%" }, { out: "\b\b\b\b 70%" }, { write: "film.mkv" }, { exit: 0 }];
      return undefined;
    });
    const { result, updates } = await run(dirs);
    expect(result).toMatchObject({ extracted: 1, failed: 0 });
    const active = running(updates, "film.rar");
    expect(shownPercents(active)).toEqual([10, 60, 5, 20, 70]);
    const restart = active.findIndex(update => update.archivePercent === 60) + 1;
    expect(active[restart]).toMatchObject({ activity: "password", archivePercent: 0, percentKnown: false, passwordAttempt: 1 });
  });

  it("extracts when a wrong password fails only at the end of the archive", async () => {
    const dirs = workspace({ "film.rar": RAR_STUB });
    const tried: string[] = [];
    useTool(args => {
      if (!isUnpacking(args)) return undefined;
      tried.push(args.find(arg => arg.startsWith("-p")) || "");
      return args.includes("-prichtig")
        ? [{ out: "\b\b\b\b 30%" }, { write: "film.mkv" }, { exit: 0 }]
        : [{ out: "\b\b\b\b100%" }, { err: "film.mkv - checksum error in the encrypted file. Corrupt file or wrong password." }, { exit: 3 }];
    });
    const { result, updates } = await run(dirs, { passwordList: "falsch\nrichtig" });
    expect(result).toMatchObject({ extracted: 1, failed: 0 });
    expect(tried.at(-1)).toBe("-prichtig");
    expect(new Set(tried).size).toBe(tried.length);
    expect(shownPercents(running(updates, "film.rar")).at(-1)).toBe(30);
  });

  it("reports nothing any more once the extraction was stopped", async () => {
    const dirs = workspace({ "film.rar": RAR_STUB });
    useTool(args => isUnpacking(args)
      ? [{ out: "\b\b\b\b 10%" }, { wait: 80 }, { out: "\b\b\b\b 60%" }, { wait: 40 }, { exit: 255 }]
      : undefined);
    const stop = new AbortController();
    const updates: ExtractProgressUpdate[] = [];
    await expect(run(dirs, {
      signal: stop.signal,
      onProgress: update => {
        updates.push(update);
        if (update.archivePercent === 10) stop.abort();
      }
    })).rejects.toThrow("aborted:extract");
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(shownPercents(running(updates, "film.rar"))).toEqual([10]);
  });
});

describe("percent of nested archives", () => {
  it("uses only the printed percent, forwards the password attempts and reports failed ones at the end", async () => {
    const dirs = workspace();
    const outer = new AdmZip();
    outer.addFile("a-good.rar", Buffer.concat([RAR_STUB, Buffer.alloc(300_000)]));
    outer.addFile("b-broken.rar", RAR_STUB);
    fs.mkdirSync(dirs.targetDir);
    outer.extractAllTo(dirs.targetDir, true);
    useTool(args => {
      if (!isUnpacking(args)) return undefined;
      if (args.some(arg => arg.includes("b-broken"))) return [{ err: "b-broken.mkv - checksum error" }, { exit: 3 }];
      if (args.includes("-p-")) return [{ err: "Wrong password" }, { exit: 11 }];
      return [
        { allocate: ["a-good.mkv", 300_000] }, { out: "\b\b\b\b  5%" }, { wait: 1_300 }, { out: "\b\b\b\b 15%" },
        { wait: 1_300 }, { out: "\b\b\b\b 25%" }, { wait: 1_300 }, { exit: 0 }
      ];
    });
    const { updates } = await run(dirs, { drainNestedOnly: true, skipPostCleanup: true });
    const good = running(updates, "nested: a-good.rar");
    const attempts = good.filter(update => update.activity === "password").map(update => update.passwordAttempt);
    expect(attempts).toEqual([1, 2]);
    const unpacking = good.filter(update => update.activity === "extracting");
    expect(unpacking.map(update => update.nestedItemPercent)).toEqual([5, 15, 25]);
    expect(unpacking.map(update => update.archivePercent)).toEqual([2, 7, 12]);
    expect(good.slice(0, good.indexOf(unpacking[0])).every(update => update.percentKnown === false && update.archivePercent === 0)).toBe(true);
    const finished = updates.find(update => update.nestedPassDone);
    expect(finished).toMatchObject({ nestedPassDone: true, nestedFailed: 1, nestedFailedNames: ["b-broken.rar"] });
  }, 30_000);

  it("tells the outer archive which of its nested archives failed", async () => {
    const outer = new AdmZip();
    outer.addFile("inner.rar", RAR_STUB);
    const dirs = workspace({ "outer.zip": outer.toBuffer() });
    useTool(args => isUnpacking(args) ? [{ err: "inner.mkv - checksum error" }, { exit: 3 }] : undefined);
    const { result, updates } = await run(dirs);
    expect(result.nestedFailedNames).toEqual(["inner.rar"]);
    expect(updates.find(update => update.archiveName === "outer.zip" && update.archiveDone)).toMatchObject({
      archiveSuccess: true, nestedFailed: 1, nestedFailedNames: ["inner.rar"]
    });
  }, 15_000);

  it("forgets a failed nested archive once a later archive delivers its missing part", async () => {
    const first = new AdmZip();
    first.addFile("set.part1.rar", RAR_STUB);
    const second = new AdmZip();
    second.addFile("set.part2.rar", RAR_STUB);
    const dirs = workspace({ "a.zip": first.toBuffer(), "b.zip": second.toBuffer() });
    useTool(args => {
      if (!isUnpacking(args)) return undefined;
      return fs.existsSync(path.join(dirs.targetDir, "set.part2.rar"))
        ? [{ write: "film.mkv" }, { exit: 0 }]
        : [{ err: "Cannot find volume set.part2.rar" }, { exit: 3 }];
    });
    const { result, updates } = await run(dirs);
    expect(updates.find(update => update.archiveName === "a.zip" && update.archiveDone)).toMatchObject({ nestedFailed: 1, nestedFailedNames: ["set.part1.rar"] });
    expect(updates.find(update => update.archiveName === "b.zip" && update.archiveDone)).not.toHaveProperty("nestedFailed");
    expect(result.extracted).toBe(3);
    expect(result).not.toHaveProperty("nestedFailedNames");
  }, 15_000);
});

describe("7-Zip progress", () => {
  const isSevenZip = (command: string): boolean => /7z/i.test(command);

  it("asks for progress and falls back for an old version without touching the Rar switches", async () => {
    const dirs = workspace({ "a.7z": "stub", "b.7z": "stub", "c.rar": RAR_STUB });
    const calls: Array<{ command: string; args: string[] }> = [];
    useTool((args, command) => {
      if (!isUnpacking(args)) return undefined;
      calls.push({ command, args });
      if (args.includes("-bsp1")) return [{ err: "Command Line Error:\r\nToo long switch:\r\n-bsp1" }, { exit: 7 }];
      if (isSevenZip(command) && args.some(arg => arg.endsWith("c.rar"))) return [{ err: "Wrong password" }, { exit: 2 }];
      return [{ write: `${path.parse(args.find(arg => /\.(7z|rar)$/.test(arg))!).name}.mkv` }, { exit: 0 }];
    });
    const { result } = await run(dirs);
    expect(result).toMatchObject({ extracted: 3, failed: 0 });
    const zipCalls = calls.filter(call => isSevenZip(call.command) && call.args.some(arg => arg.endsWith(".7z"))).map(call => call.args);
    expect(zipCalls).toHaveLength(3);
    expect(zipCalls[0]).toEqual(expect.arrayContaining(["-bso0", "-bsp1", "-p"]));
    expect(zipCalls[1].filter(arg => arg.startsWith("-p"))).toEqual(["-p"]);
    for (const args of zipCalls.slice(1)) expect(args.filter(arg => arg.startsWith("-bs"))).toEqual([]);
    const rarCall = calls.find(call => !isSevenZip(call.command));
    expect(rarCall?.args).toEqual(expect.arrayContaining(["-idc", "-c-"]));
  });

  it("falls back for an old version in the flat mode too", async () => {
    const dirs = workspace({ "a.7z": "stub" });
    const flatCalls: string[][] = [];
    useTool(args => {
      if (args[0] === "x") return [{ err: "Cannot create a.mkv" }, { exit: 2 }];
      if (args[0] !== "e") return undefined;
      flatCalls.push(args);
      return args.includes("-bsp1") ? [{ out: "Incorrect command line" }, { exit: 7 }] : [{ write: "a.mkv" }, { exit: 0 }];
    });
    const { result } = await run(dirs);
    expect(result).toMatchObject({ extracted: 1, failed: 0 });
    expect(flatCalls.map(args => args.includes("-bsp1"))).toEqual([true, false]);
  });

  it("holds the last percent back until the tool has finished", async () => {
    const dirs = workspace({ "a.7z": "stub" });
    useTool(args => isUnpacking(args)
      ? [{ out: "  0M Scan" }, { out: "\r         \r" }, { out: "  0%" }, { out: "\r    \r 40% - a 90%.mkv" }, { out: "\r                 \r100% 1 - a.mkv" }, { write: "a.mkv" }, { exit: 0 }]
      : undefined);
    const { updates } = await run(dirs);
    expect(shownPercents(running(updates, "a.7z"))).toEqual([40, 98]);
  });

  it.skipIf(!sevenZip)("finds the password of an encrypted archive although wrong ones run to the end", async () => {
    const dirs = workspace();
    const source = path.join(dirs.root, "film.mkv");
    fs.writeFileSync(source, randomBytes(3_000_000));
    execFileSync(sevenZip, ["a", "-mx0", "-pgeheim", path.join(dirs.packageDir, "film.7z"), source], { windowsHide: true, stdio: "ignore" });
    const { result, updates } = await run(dirs, { passwordList: "falsch\ngeheim" });
    expect(result).toMatchObject({ extracted: 1, failed: 0 });
    expect(fs.readFileSync(path.join(dirs.targetDir, "film.mkv")).equals(fs.readFileSync(source))).toBe(true);
    expect(Math.max(0, ...shownPercents(running(updates, "film.7z")))).toBeLessThanOrEqual(98);
  }, 30_000);

  it.skipIf(!sevenZip)("still asks for a new download when an encrypted archive is damaged", async () => {
    const dirs = workspace();
    const source = path.join(dirs.root, "film.mkv");
    const archive = path.join(dirs.packageDir, "film.7z");
    fs.writeFileSync(source, randomBytes(3_000_000));
    execFileSync(sevenZip, ["a", "-mx0", "-pgeheim", archive, source], { windowsHide: true, stdio: "ignore" });
    damageAt(archive, 1_000_000);
    const { result, failures } = await run(dirs, { passwordList: "geheim" });
    expect(result).toMatchObject({ extracted: 0, failed: 1 });
    expect(failures[0]).toMatchObject({ category: "crc_error", suggestRedownload: true });
  }, 30_000);

  it.skipIf(!sevenZip)("keeps the reason for a missing part", async () => {
    const dirs = workspace();
    const source = path.join(dirs.root, "film.mkv");
    fs.writeFileSync(source, randomBytes(300_000));
    execFileSync(sevenZip, ["a", "-mx0", "-v100k", path.join(dirs.packageDir, "film.7z"), source], { windowsHide: true, stdio: "ignore" });
    fs.rmSync(path.join(dirs.packageDir, "film.7z.002"));
    const { failures } = await run(dirs);
    expect(failures[0].errorText).toMatch(/Unexpected end of archive|Cannot open the file/i);
  }, 30_000);
});

describe("Rar archive comments", () => {
  it.skipIf(!rarCommand)("does not read a percent from the comment of the archive", async () => {
    const dirs = workspace();
    const source = path.join(dirs.root, "film.mkv");
    const comment = path.join(dirs.root, "comment.txt");
    fs.writeFileSync(source, randomBytes(24_000_000));
    fs.writeFileSync(comment, "100% complete\r\n 75% faster\r\n");
    execFileSync(rarCommand, ["a", "-m0", "-ep", "-idq", `-z${comment}`, path.join(dirs.packageDir, "film.rar"), source], { windowsHide: true });
    const { result, updates } = await run(dirs);
    expect(result).toMatchObject({ extracted: 1, failed: 0 });
    const percents = shownPercents(running(updates, "film.rar"));
    expect(percents[0]).toBeLessThan(75);
    expect(percents).toEqual([...percents].sort((left, right) => left - right));
  }, 30_000);
});

describe("percent of an archive unpacked in batches", () => {
  it.skipIf(!rarCommand)("counts only over the whole archive and names the phases of every batch", async () => {
    const dirs = workspace();
    const season = path.join(dirs.root, "Season");
    const episodes = ["E01.mkv", "E02.mkv", "E03.mkv", "E04.mkv"];
    fs.mkdirSync(season);
    for (const name of episodes) fs.writeFileSync(path.join(season, name), randomBytes(12_000_000));
    createArchive(path.join(dirs.packageDir, "Season.rar"), dirs.root, ["Season"], ["-m0", "-r", "-v20m"]);
    const freeBytes = 20_000_000;
    vi.spyOn(fs.promises, "statfs").mockResolvedValue({
      type: 0, bsize: 1, blocks: 400_000_000, bfree: freeBytes, bavail: freeBytes, files: 1000, ffree: 1000
    } as fs.StatsFs);
    const { result, updates } = await run(dirs, { cleanupMode: "delete", skipPostCleanup: true });
    expect(result).toMatchObject({ extracted: 1, failed: 0 });
    expect(fs.readdirSync(path.join(dirs.targetDir, "Season")).sort()).toEqual(episodes);

    const active = running(updates, "Season.part1.rar");
    const batches: ExtractProgressUpdate[][] = [];
    for (const update of active) {
      if (update.activity === "opening" && batches.at(-1)?.at(-1)?.activity !== "opening") batches.push([]);
      batches.at(-1)?.push(update);
    }
    expect(batches).toHaveLength(4);
    batches.forEach((batch, index) => {
      expect(batch[0]).toMatchObject({ archivePercent: index * 25, percentKnown: index > 0 });
      for (const percent of shownPercents(batch)) {
        expect(percent).toBeGreaterThanOrEqual(index * 25);
        expect(percent).toBeLessThanOrEqual((index + 1) * 25);
      }
      const activities = batch.map(update => update.activity);
      expect(activities.indexOf("publish_wait")).toBeGreaterThan(0);
      expect(activities.indexOf("publishing")).toBe(activities.indexOf("publish_wait") + 1);
    });
    const shown = shownPercents(active);
    expect(shown).toEqual([...shown].sort((left, right) => left - right));
  }, 60_000);
});

describe("JVM progress", () => {
  const jvmAvailable = fs.existsSync(path.join(process.cwd(), "resources", "extractor-jvm", "classes"));

  it.skipIf(!jvmAvailable)("shows the attempt and the percent of the attempt that is running", async () => {
    const dirs = workspace({ "film.7z": "stub" });
    fixture.tool = (args) => {
      if (!args.includes("--archive")) return [{ exit: 0 }];
      return [
        { out: "RD_BACKEND 7zjbinding\n" },
        { out: "RD_ATTEMPT_START 1 3\nRD_PROGRESS 100%\nRD_ATTEMPT_END 1 wrong_password 5\n" },
        { out: "RD_ATTEMPT_START 2 3\nRD_PROGRESS 100%\nRD_ATTEMPT_END 2 wrong_password 5\n" },
        { out: "RD_ATTEMPT_START 3 3\nRD_PROGRESS 7%\n" }, { out: "RD_PROGRESS 40%\n" },
        { exit: 1 }
      ];
    };
    const play = fixture.playInProcess!;
    fixture.playInProcess = (steps, args) => {
      if (args.includes("--archive")) {
        const target = args[args.indexOf("--target") + 1];
        fs.mkdirSync(target, { recursive: true });
        fs.writeFileSync(path.join(target, "film.mkv"), "verified");
        (steps as Step[]).at(-1)!.exit = 0;
      }
      return play(steps, args);
    };
    try {
      const { result, updates } = await run(dirs, {}, "jvm");
      expect(result).toMatchObject({ extracted: 1, failed: 0 });
      const active = running(updates, "film.7z").filter(update => !["publish_wait", "publishing"].includes(String(update.activity)));
      expect(active.map(update => [update.activity, update.passwordAttempt, update.archivePercent])).toEqual([
        ["opening", undefined, 0],
        ["password", 1, 0], ["extracting", undefined, 99],
        ["password", 2, 0], ["extracting", undefined, 99],
        ["password", 3, 0], ["extracting", undefined, 7], ["extracting", undefined, 40]
      ]);
    } finally {
      fixture.playInProcess = play;
    }
  }, 30_000);
});

describe("phases at the end of an archive", () => {
  it("names waiting, moving, deleting and searching until the archive is done", async () => {
    const outer = new AdmZip();
    outer.addFile("inner.rar", RAR_STUB);
    const dirs = workspace({ "outer.zip": outer.toBuffer() });
    useTool(args => isUnpacking(args) ? [{ out: "\b\b\b\b 50%" }, { write: "film.mkv" }, { exit: 0 }] : undefined);
    const events: string[] = [];
    const { result, updates } = await run(dirs, {
      cleanupMode: "delete",
      skipPostCleanup: true,
      onProgress: update => {
        const event = `${update.archiveName} ${update.archiveDone ? "done" : update.activity}`;
        if (event !== events.at(-1)) events.push(event);
      },
      publishOutput: async (commit) => {
        events.push("queue");
        await new Promise(resolve => setTimeout(resolve, 20));
        await commit();
        events.push("committed");
      },
      onOuterArchiveExtracted: () => { events.push("delete outer"); }
    });
    expect(updates).toEqual([]);
    expect(result.failed).toBe(0);
    expect(events.filter(event => !/^(?:Archive scannen| undefined)/.test(event))).toEqual([
      "outer.zip opening", "outer.zip extracting", "outer.zip publish_wait", "queue", "outer.zip publishing", "committed",
      "outer.zip cleaning", "delete outer", "outer.zip scanning",
      "nested: inner.rar opening", "nested: inner.rar password", "nested: inner.rar extracting",
      "nested: inner.rar publish_wait", "queue", "nested: inner.rar publishing", "committed",
      "nested: inner.rar cleaning",
      "outer.zip done"
    ]);
  });

  it("skips the search for further archives when none was unpacked", async () => {
    const dirs = workspace({ "film.rar": RAR_STUB });
    useTool(args => isUnpacking(args) ? [{ write: "film.mkv" }, { exit: 0 }] : undefined);
    const { updates } = await run(dirs);
    const activities = updates.filter(update => update.archiveName === "film.rar").map(update => update.archiveDone ? "done" : update.activity);
    expect(activities).not.toContain("scanning");
    expect(activities.slice(-3)).toEqual(["publish_wait", "publishing", "done"]);
  });

  it("still unpacks a nested set whose parts come from two archives", async () => {
    const first = new AdmZip();
    first.addFile("set.part2.rar", RAR_STUB);
    const second = new AdmZip();
    second.addFile("set.part1.rar", RAR_STUB);
    const dirs = workspace({ "a.zip": first.toBuffer(), "b.zip": second.toBuffer() });
    useTool(args => isUnpacking(args) ? [{ write: "film.mkv" }, { exit: 0 }] : undefined);
    const { result } = await run(dirs);
    expect(result).toMatchObject({ extracted: 3, failed: 0 });
    expect(fs.existsSync(path.join(dirs.targetDir, "film.mkv"))).toBe(true);
  });
});

describe("internal ZIP extraction", () => {
  it("reports the unpacked share after every entry and lets other work run in between", async () => {
    const zip = new AdmZip();
    for (const name of ["a.bin", "b.bin", "c.bin", "d.bin"]) zip.addFile(name, randomBytes(200_000));
    const dirs = workspace({ "film.zip": zip.toBuffer() });
    let turns = 0;
    let counting = true;
    const turnsAtUpdate: number[] = [];
    const count = (): void => { turns += 1; if (counting) setImmediate(count); };
    setImmediate(count);
    const updates: ExtractProgressUpdate[] = [];
    try {
      const { result } = await run(dirs, { onProgress: update => { updates.push(update); turnsAtUpdate.push(turns); } });
      expect(result).toMatchObject({ extracted: 1, failed: 0 });
    } finally {
      counting = false;
    }
    const active = running(updates, "film.zip");
    expect(shownPercents(active)).toEqual([25, 50, 75, 99]);
    const entryTurns = active.filter(update => update.percentKnown && update.activity === "extracting").map(update => turnsAtUpdate[updates.indexOf(update)]);
    expect(new Set(entryTurns).size).toBe(4);
  });

  it("knows no percent while a single large entry is unpacked", async () => {
    const zip = new AdmZip();
    zip.addFile("film.mkv", randomBytes(400_000));
    const dirs = workspace({ "film.zip": zip.toBuffer() });
    const { updates } = await run(dirs);
    expect(timeline(running(updates, "film.zip")).slice(0, 2)).toEqual(["opening ?", "extracting ?"]);
  });
});

describe.skipIf(!mediaToolsAvailable)("phases of the audio cleanup while extracting", () => {
  it("names the audio check, the extraction and the check of the output", async () => {
    const name = "Test.Film.2026.German.DL.1080p.WEB.H264-GRP.mkv";
    const dirs = workspace();
    const source = path.join(dirs.root, "source");
    fs.mkdirSync(source);
    createMovie(path.join(source, name), { layout: "tags-at-end" });
    fs.writeFileSync(path.join(source, "info.nfo"), "nfo");
    createArchive(path.join(dirs.packageDir, "film.rar"), source, [name, "info.nfo"], ["-m0"]);
    const { result, updates } = await run(dirs, {
      audioCleanup: { mode: "tag", resolveFinalName: relativePath => path.basename(relativePath), onCleaned: () => {} }
    });
    expect(result).toMatchObject({ extracted: 1, failed: 0 });
    const active = running(updates, "film.rar");
    const phases = active.map(update => update.activity).filter((activity, index, all) => activity !== all[index - 1]);
    expect(phases).toEqual(["opening", "audio_tracks", "extracting", "verify_output", "publish_wait", "publishing"]);
    const percents = shownPercents(active);
    expect(percents.at(-1)).toBe(99);
    expect(percents).toEqual([...percents].sort((left, right) => left - right));
  }, 60_000);

  it("starts the display again when the archive has to be unpacked the normal way", async () => {
    const name = "Test.Film.2026.German.1080p.WEB.H264-GRP.mkv";
    const dirs = workspace();
    const source = path.join(dirs.root, "source");
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, name), randomBytes(500_000));
    createArchive(path.join(dirs.packageDir, "film.rar"), source, [name], ["-m0"]);
    const { result, updates } = await run(dirs, {
      audioCleanup: { mode: "tag", resolveFinalName: relativePath => path.basename(relativePath), onCleaned: () => {} }
    });
    expect(result).toMatchObject({ extracted: 1, failed: 0 });
    const activities = running(updates, "film.rar").map(update => update.activity);
    expect(activities.slice(0, 4)).toEqual(["opening", "audio_tracks", "opening", "password"]);
  }, 60_000);
});
