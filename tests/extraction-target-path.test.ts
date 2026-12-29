import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractPackageArchives } from "../src/main/extractor";
import { fakeRar, rarBytes, resetFakeRar } from "./support/fake-rar-tool";

vi.mock("node:child_process", async (importOriginal) => {
  const { withFakeRar } = await import("./support/fake-rar-tool");
  return withFakeRar(await importOriginal<typeof import("node:child_process")>());
});

const roots: string[] = [];
const originalBackend = process.env.RD_EXTRACT_BACKEND;
const originalAccess = fs.promises.access;
let substCalls: string[][];

beforeEach(() => {
  resetFakeRar();
  process.env.RD_EXTRACT_BACKEND = "legacy";
  substCalls = [];
  vi.spyOn(fs.promises, "access").mockImplementation(async (target, mode) => {
    if (/^[G-Z]:\\$/i.test(String(target))) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return originalAccess.call(fs.promises, target, mode);
  });
  fakeRar.subst = args => {
    if (args.length === 0) return "";
    substCalls.push(args);
    const drive = args[0].slice(0, 1).toUpperCase();
    if (args[1] === "/d") fakeRar.drives.delete(drive);
    else fakeRar.drives.set(drive, args[1]);
    return "";
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalBackend === undefined) delete process.env.RD_EXTRACT_BACKEND;
  else process.env.RD_EXTRACT_BACKEND = originalBackend;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function extract(targetName: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-target-"));
  roots.push(root);
  const packageDir = path.join(root, "pkg");
  const targetDir = path.join(root, targetName, "out");
  fs.mkdirSync(packageDir);
  fs.writeFileSync(path.join(packageDir, "film.rar"), rarBytes());
  const result = await extractPackageArchives({
    packageDir, targetDir, cleanupMode: "none", conflictMode: "overwrite", removeLinks: false, removeSamples: false, maxParallel: 1
  });
  return { result, targetDir };
}

const modes = (): string[] => fakeRar.calls.map(({ args }) => `${args[0]} ${/^[A-Z]:\\+$/i.test(args[args.length - 1]) ? "short" : "direct"}`);

describe.runIf(process.platform === "win32")("short drive for long target paths", () => {
  it("does not start subst for a normal path", async () => {
    fakeRar.archives.set("film.rar", {});
    const { result, targetDir } = await extract("kurz");
    expect(result).toMatchObject({ extracted: 1, failed: 0 });
    expect(modes()).toEqual(["x direct"]);
    expect(substCalls).toEqual([]);
    expect(fs.existsSync(path.join(targetDir, "film.mkv"))).toBe(true);
  });

  it("maps a long path from the start and removes the drive", async () => {
    fakeRar.archives.set("film.rar", {});
    const { result } = await extract("langer-zielordner-".repeat(6));
    expect(result).toMatchObject({ extracted: 1, failed: 0 });
    expect(modes()).toEqual(["x short"]);
    expect(substCalls.map(args => args[1] === "/d")).toEqual([false, true]);
  });

  it("maps the path after a path error before folders are given up", async () => {
    fakeRar.archives.set("film.rar", { pathError: "long" });
    const { result, targetDir } = await extract("kurz");
    expect(result).toMatchObject({ extracted: 1, failed: 0 });
    expect(modes()).toEqual(["x direct", "x short"]);
    expect(fakeRar.drives.size).toBe(0);
    expect(fs.existsSync(path.join(targetDir, "film.mkv"))).toBe(true);
  });

  it("uses the flat mode only when the short path does not help either", async () => {
    fakeRar.archives.set("film.rar", { pathError: "always" });
    const { result } = await extract("kurz");
    expect(result).toMatchObject({ extracted: 1, failed: 0 });
    expect(modes()).toEqual(["x direct", "x short", "e short"]);
    expect(fakeRar.drives.size).toBe(0);
  });
});
