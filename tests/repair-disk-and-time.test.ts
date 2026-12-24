import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { extractPackageArchives } from "../src/main/extractor";
import { execFileHosted } from "../src/main/process-host";
import { setDownloadsWriting } from "../src/main/processing-budget";
import { withRecoveredRar } from "../src/main/rar-recovery";
import { rarCommand } from "./support/dual-audio-archive";

const warmed = vi.hoisted(() => [] as string[]);
vi.mock("../src/main/file-cache-warmup", async (importActual) => ({
  ...await importActual<typeof import("../src/main/file-cache-warmup")>(),
  warmFilePageCache: async (file: string) => { warmed.push(file); }
}));

const roots: string[] = [];
let isolatedTemp = "";

beforeAll(() => {
  isolatedTemp = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-repair-temp-"));
  for (const name of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(name, isolatedTemp);
});

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(isolatedTemp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

afterEach(() => {
  warmed.length = 0;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function temporaryRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-repair-"));
  roots.push(root);
  return root;
}

describe("time of a repair", () => {
  it("does not limit the extraction that follows a finished repair", async () => {
    const root = temporaryRoot();
    const archive = path.join(root, "film.rar");
    const header = Buffer.alloc(64);
    Buffer.from("526172211a0700", "hex").copy(header, 0);
    header[9] = 0x73;
    header.writeUInt16LE(0x40, 10);
    fs.writeFileSync(archive, header);
    const result = await withRecoveredRar(
      archive,
      [archive],
      async (source, destination) => fs.promises.copyFile(source, path.join(destination, `fixed.${path.basename(source)}`)),
      async (_repaired, signal) => {
        await new Promise(resolve => setTimeout(resolve, 900));
        return signal?.aborted ? "abgebrochen" : "entpackt";
      },
      undefined,
      [""],
      600
    );
    expect(result).toBe("entpackt");
  });
});

describe.skipIf(!rarCommand)("reading ahead for a repair", () => {
  async function repair(): Promise<{ extracted: number; warmed: number }> {
    const root = temporaryRoot();
    const packageDir = path.join(root, "paket");
    fs.mkdirSync(packageDir);
    fs.writeFileSync(path.join(root, "film.mkv"), crypto.randomBytes(3_000_000));
    const archive = path.join(packageDir, "film.rar");
    execFileSync(rarCommand, ["a", "-m0", "-rr5", "-ep", "-idq", archive, path.join(root, "film.mkv")], { windowsHide: true });
    const handle = fs.openSync(archive, "r+");
    fs.writeSync(handle, Buffer.alloc(4_096, 0x5a), 0, 4_096, 1_000_000);
    fs.closeSync(handle);
    warmed.length = 0;
    const { extracted } = await extractPackageArchives({
      packageDir, targetDir: path.join(root, "ziel"), cleanupMode: "none", conflictMode: "overwrite", removeLinks: false, removeSamples: false, maxParallel: 1
    });
    return { extracted, warmed: warmed.length };
  }

  it("happens on a quiet disk and is left out while downloads write", async () => {
    expect(await repair()).toEqual({ extracted: 1, warmed: 1 });
    setDownloadsWriting(true);
    expect(await repair()).toEqual({ extracted: 1, warmed: 0 });
  }, 90_000);
});

describe("stopping a tool that only returns its output", () => {
  const stopRunningTool = async (): Promise<{ error: any; elapsedMs: number }> => {
    const controller = new AbortController();
    const startedAt = Date.now();
    setTimeout(() => controller.abort(), 400);
    const error = await new Promise(resolve => {
      execFileHosted(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { windowsHide: true, signal: controller.signal }, resolve);
    });
    return { error, elapsedMs: Date.now() - startedAt };
  };

  it.each(["", "worker"])("ends the process on abort (process host '%s')", async (mode) => {
    vi.stubEnv("MDD_PROCESS_HOST", mode);
    const { error, elapsedMs } = await stopRunningTool();
    expect(error).toBeTruthy();
    expect(elapsedMs).toBeLessThan(10_000);
  }, 30_000);

  it("starts nothing after an abort", async () => {
    const controller = new AbortController();
    controller.abort();
    const error: any = await new Promise(resolve => {
      execFileHosted("mdd-missing-command", [], { signal: controller.signal }, resolve);
    });
    expect(error).toMatchObject({ code: "ABORT_ERR", killed: true });
  });
});
