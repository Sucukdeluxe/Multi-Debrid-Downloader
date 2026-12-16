import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalizeArchiveStem, isMultipartSeparatorDriftOnly, planRarVolumeAliases } from "../src/main/archive-volume-names";
import { collectArchiveCleanupTargets, extractPackageArchives } from "../src/main/extractor";
import { DownloadManager, resolveArchiveItemsFromList } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, emptySession } from "../src/main/storage";
import type { DownloadItem, PackageEntry } from "../src/shared/types";

const RAR_BIN = "C:\\Program Files\\WinRAR\\Rar.exe";
const HAS_RAR = fsSync.existsSync(RAR_BIN);
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("extraction failure reproductions (separator drift, premature hybrid, path-error loop)", () => {
  it("aliases separator-drifted multipart RAR volumes with SxxExx in either direction", () => {
    const p1Dash = "Example.-.Series.Title.S11E19.Episode.Name.GERMAN.720p.WEB.x264-GRP.part1.rar";
    const p2Dot = "Example.Series.Title.S11E19.Episode.Name.GERMAN.720p.WEB.x264-GRP.part2.rar";
    expect(planRarVolumeAliases(p1Dash, [p1Dash, p2Dot])).toEqual([
      { sourceName: p1Dash, aliasName: p1Dash },
      { sourceName: p2Dot, aliasName: p1Dash.replace("part1", "part2") }
    ]);

    const p1Dot = "Example.Series.Title.S11E21.Another.Name.GERMAN.720p.WEB.x264-GRP.part1.rar";
    const p2Dash = "Example.-.Series.Title.S11E21.Another.Name.GERMAN.720p.WEB.x264-GRP.part2.rar";
    expect(planRarVolumeAliases(p1Dot, [p1Dot, p2Dash])).toEqual([
      { sourceName: p1Dot, aliasName: p1Dot },
      { sourceName: p2Dash, aliasName: p1Dot.replace("part1", "part2") }
    ]);
  });

  it("aliases separator-drifted multipart RAR volumes without SxxExx (Specials and movies)", () => {
    const spec1 = "Example.-.Series.Title.Special.E43.Winter.Special.6.GERMAN.720p.WebHD.x264-GRP.part1.rar";
    const spec2 = "Example.Series.Title.Special.E43.Winter.Special.6.GERMAN.720p.WebHD.x264-GRP.part2.rar";
    expect(planRarVolumeAliases(spec1, [spec1, spec2])).toEqual([
      { sourceName: spec1, aliasName: spec1 },
      { sourceName: spec2, aliasName: spec1.replace("part1", "part2") }
    ]);

    const items = [spec1, spec2].map((fileName, idx) => ({
      id: `spec-${idx}`,
      fileName,
      targetPath: "",
      status: "completed"
    })) as DownloadItem[];
    expect(resolveArchiveItemsFromList(spec1, items).map((i) => i.id)).toEqual(["spec-0", "spec-1"]);
    expect(collectArchiveCleanupTargets(path.join("pkg", spec1), [spec1, spec2]).sort()).toEqual(
      [path.join("pkg", spec1), path.join("pkg", spec2)].sort()
    );
  });

  it("does not trigger hybrid extraction on a lone part1.rar while pending items have opaque or drifted names", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "mdd-hybrid-repro-"));
    roots.push(root);
    const part1 = "Example.Series.Title.S11E02.Test.720p.WEB.x264-GRP.part1.rar";
    const part1Path = path.join(root, part1);
    await fs.writeFile(part1Path, Buffer.from("526172211a070000007301000d00", "hex"));

    const session = emptySession();
    const manager = new DownloadManager(defaultSettings(), session, createStoragePaths(path.join(root, "state")));
    const pkg = {
      id: "p-opaque",
      name: "p-opaque",
      outputDir: root,
      extractDir: path.join(root, "out"),
      itemIds: ["i1", "i2"],
      enabled: true,
      status: "downloading",
      createdAt: 1,
      updatedAt: 1
    } as PackageEntry;
    session.packages["p-opaque"] = pkg;
    session.items.i1 = {
      id: "i1",
      packageId: "p-opaque",
      fileName: part1,
      targetPath: part1Path,
      status: "completed"
    } as DownloadItem;
    session.items.i2 = {
      id: "i2",
      packageId: "p-opaque",
      fileName: "a9f8e7d6c5b4a3210987654321fedcba",
      targetPath: "",
      status: "queued"
    } as DownloadItem;

    expect((await (manager as any).findReadyArchiveSets(pkg)).size).toBe(0);

    session.items.i2.fileName = "Example.-.Series.Title.S11E02.Test.720p.WEB.x264-GRP.part2.rar";
    expect((await (manager as any).findReadyArchiveSets(pkg)).size).toBe(0);

    const part2Path = path.join(root, session.items.i2.fileName);
    await fs.writeFile(part2Path, Buffer.from("526172211a070000007301000d00", "hex"));
    session.items.i2.targetPath = part2Path;
    session.items.i2.status = "completed";
    expect((await (manager as any).findReadyArchiveSets(pkg)).size).toBe(1);
  });

  it("does not trigger hybrid extraction on 2-of-3 completed parts while an opaque pending item remains", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "mdd-hybrid-3part-"));
    roots.push(root);
    const p1 = "Example.Series.S10E18.720p-GRP.part1.rar";
    const p2 = "Example.Series.S10E18.720p-GRP.part2.rar";
    await fs.writeFile(path.join(root, p1), Buffer.from("526172211a070000007301000d00", "hex"));
    await fs.writeFile(path.join(root, p2), Buffer.from("526172211a070000007301000d00", "hex"));

    const session = emptySession();
    const manager = new DownloadManager(defaultSettings(), session, createStoragePaths(path.join(root, "state")));
    const pkg = {
      id: "p3",
      name: "p3",
      outputDir: root,
      extractDir: path.join(root, "out"),
      itemIds: ["i1", "i2", "i3"],
      enabled: true,
      status: "downloading",
      createdAt: 1,
      updatedAt: 1
    } as PackageEntry;
    session.packages.p3 = pkg;
    session.items.i1 = { id: "i1", packageId: "p3", fileName: p1, targetPath: path.join(root, p1), status: "completed" } as DownloadItem;
    session.items.i2 = { id: "i2", packageId: "p3", fileName: p2, targetPath: path.join(root, p2), status: "completed" } as DownloadItem;
    session.items.i3 = { id: "i3", packageId: "p3", fileName: "rgfile_9876543210abcdef", targetPath: "", status: "queued" } as DownloadItem;

    expect((await (manager as any).findReadyArchiveSets(pkg)).size).toBe(0);
  });

  it.runIf(HAS_RAR)("extracts and cleans up a real 2-part Special RAR with separator drift end-to-end", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "mdd-real-rar-drift-"));
    roots.push(root);
    const srcDir = path.join(root, "src");
    const pkgDir = path.join(root, "pkg");
    const outDir = path.join(root, "out");
    await fs.mkdir(srcDir, { recursive: true });
    await fs.mkdir(pkgDir, { recursive: true });
    await fs.mkdir(outDir, { recursive: true });

    const payloadPath = path.join(srcDir, "episode-payload.mkv");
    const payload = Buffer.alloc(180 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;
    await fs.writeFile(payloadPath, payload);

    const archiveBase = path.join(pkgDir, "Example.-.Series.Special.E43.Winter.720p-GRP.rar");
    execFileSync(RAR_BIN, ["a", "-ep", "-m0", "-v100k", archiveBase, payloadPath], { windowsHide: true });

    const part1 = path.join(pkgDir, "Example.-.Series.Special.E43.Winter.720p-GRP.part1.rar");
    const origPart2 = path.join(pkgDir, "Example.-.Series.Special.E43.Winter.720p-GRP.part2.rar");
    const driftedPart2 = path.join(pkgDir, "Example.Series.Special.E43.Winter.720p-GRP.part2.rar");
    await fs.rename(origPart2, driftedPart2);

    const result = await extractPackageArchives({
      packageDir: pkgDir,
      targetDir: outDir,
      cleanupMode: "delete",
      conflictMode: "overwrite",
      removeLinks: false,
      removeSamples: false,
      passwordList: ""
    });

    expect(result.extracted).toBe(1);
    expect(result.failed).toBe(0);
    const extractedPayload = await fs.readFile(path.join(outDir, "episode-payload.mkv"));
    expect(extractedPayload.equals(payload)).toBe(true);
    expect(fsSync.existsSync(part1)).toBe(false);
    expect(fsSync.existsSync(driftedPart2)).toBe(false);
  });

  it("blocks separator-only Content-Disposition drift while allowing genuine filename updates", () => {
    expect(isMultipartSeparatorDriftOnly(
      "Example.Series.Special.E43.Winter.720p-GRP.part1.rar",
      "Example.-.Series.Special.E43.Winter.720p-GRP.part1.rar"
    )).toBe(true);
    expect(isMultipartSeparatorDriftOnly(
      "Example.-.Series.S11E19.720p-GRP.part2.rar",
      "Example_Series_S11E19_720p-GRP.part2.rar"
    )).toBe(true);
    expect(isMultipartSeparatorDriftOnly(
      "Example.Series.S11E19.720p-GRP.part1.rar",
      "Example.Series.S11E19.720p-GRP.part2.rar"
    )).toBe(false);
    expect(isMultipartSeparatorDriftOnly(
      "a9f8e7d6c5b4a3210987654321fedcba",
      "Example.-.Series.S11E19.720p-GRP.part1.rar"
    )).toBe(false);
    expect(isMultipartSeparatorDriftOnly(
      "Example.Series.S11E19.720p-GRP.part1.rar",
      "Different.Series.S11E19.720p-GRP.part1.rar"
    )).toBe(false);
    expect(canonicalizeArchiveStem("Example.-.Series_Title - S11E19")).toBe("example.series.title.s11e19");
  });

  it("preserves extract-failure status and keeps failed package visible when post-processing finds only orphaned part2.rar", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "mdd-orphan-part2-postprocess-"));
    roots.push(root);
    const pkgDir = path.join(root, "pkg");
    const outDir = path.join(root, "out");
    await fs.mkdir(pkgDir, { recursive: true });
    await fs.mkdir(outDir, { recursive: true });

    const part1Name = "Example.-.Series.Special.E43.720p-GRP.part1.rar";
    const part2Name = "Example.Series.Special.E43.720p-GRP.part2.rar";
    const part2Path = path.join(pkgDir, part2Name);
    const part2Buf = Buffer.alloc(1024);
    Buffer.from("526172211a070000007301000d00", "hex").copy(part2Buf);
    await fs.writeFile(part2Path, part2Buf);

    const session = emptySession();
    const settings = { ...defaultSettings(), autoExtract: true, completedCleanupPolicy: "package_done" as const };
    const manager = new DownloadManager(settings, session, createStoragePaths(path.join(root, "state")));
    const pkg = {
      id: "pkg-orphan",
      name: "pkg-orphan",
      outputDir: pkgDir,
      extractDir: outDir,
      itemIds: ["i1", "i2"],
      enabled: true,
      status: "failed",
      createdAt: 1,
      updatedAt: 1
    } as PackageEntry;
    session.packages["pkg-orphan"] = pkg;
    session.items.i1 = {
      id: "i1",
      packageId: "pkg-orphan",
      fileName: part1Name,
      targetPath: path.join(pkgDir, part1Name),
      status: "completed",
      fullStatus: "Entpack-Fehler - gelöscht",
      updatedAt: 1
    } as DownloadItem;
    session.items.i2 = {
      id: "i2",
      packageId: "pkg-orphan",
      fileName: part2Name,
      targetPath: part2Path,
      status: "completed",
      fullStatus: "Entpacken - Ausstehend",
      updatedAt: 1
    } as DownloadItem;

    await (manager as any).runPackagePostProcessing("pkg-orphan");
    const deferredTasks = Array.from((manager as any).packageDeferredPostProcessTasks.get("pkg-orphan") || []) as Promise<void>[];
    await Promise.allSettled(deferredTasks);

    expect(session.packages["pkg-orphan"]).toBeDefined();
    expect(pkg.status).toBe("failed");
    expect(session.items.i1.fullStatus).toBe("Entpack-Fehler - gelöscht");
    expect(session.items.i2.fullStatus).not.toMatch(/^Entpackt\b/i);
    expect(session.items.i2.fullStatus).toMatch(/^Entpack-Fehler/i);
  }, 15000);
});
