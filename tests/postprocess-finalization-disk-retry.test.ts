import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DownloadManager } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, emptySession } from "../src/main/storage";
import type { DownloadItem, PackageEntry } from "../src/shared/types";

const roots: string[] = [];
const managers: DownloadManager[] = [];

afterEach(() => {
  for (const manager of managers.splice(0)) {
    manager.prepareForShutdown();
  }
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function setupPackages(
  specs: Array<{ id: string; items: Array<{ id: string; status: DownloadItem["status"]; fullStatus?: string }> }>
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-postprocess-prio-"));
  roots.push(root);
  const downloadsRoot = path.join(root, "downloads");
  const extractRoot = path.join(downloadsRoot, "_entpackt");
  fs.mkdirSync(extractRoot, { recursive: true });
  const session = emptySession();
  const now = Date.now();
  for (const spec of specs) {
    const outputDir = path.join(downloadsRoot, spec.id);
    fs.mkdirSync(outputDir, { recursive: true });
    const pkg: PackageEntry = {
      id: spec.id,
      name: spec.id,
      outputDir,
      extractDir: path.join(extractRoot, spec.id),
      status: "queued",
      itemIds: spec.items.map((entry) => entry.id),
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now
    };
    session.packageOrder.push(spec.id);
    session.packages[spec.id] = pkg;
    for (const entry of spec.items) {
      session.items[entry.id] = {
        id: entry.id,
        packageId: spec.id,
        url: `https://example.invalid/${spec.id}/${entry.id}.rar`,
        provider: "realdebrid",
        status: entry.status,
        retries: 0,
        speedBps: 0,
        downloadedBytes: entry.status === "completed" ? 1024 : 0,
        totalBytes: 1024,
        progressPercent: entry.status === "completed" ? 100 : 0,
        fileName: `${entry.id}.rar`,
        targetPath: path.join(outputDir, `${entry.id}.rar`),
        resumable: true,
        attempts: 0,
        lastError: "",
        fullStatus: entry.fullStatus ?? (entry.status === "completed" ? "Entpacken - Ausstehend" : "Wartet"),
        createdAt: now,
        updatedAt: now
      };
    }
  }
  const manager = new DownloadManager(
    {
      ...defaultSettings(),
      token: "rd-token",
      outputDir: downloadsRoot,
      extractDir: extractRoot,
      maxParallelExtract: 1,
      autoExtract: true
    },
    session,
    createStoragePaths(path.join(root, "state"))
  );
  managers.push(manager);
  manager.blockAllPersistence = true;
  manager.skipShutdownPersist = true;
  manager.clearPersistTimer();
  const internal = manager as unknown as Record<string, any>;
  vi.spyOn(internal, "persistSoon").mockImplementation(() => undefined);
  vi.spyOn(internal, "persistNow").mockImplementation(() => undefined);
  vi.spyOn(internal, "emitState").mockImplementation(() => undefined);
  return { manager, internal, session };
}

describe("post-processing disk retry lifecycle and 100% package prioritization", () => {
  it("does not prematurely finalize a 100%-downloaded package waiting in packageDiskRetryAfterByPackage", () => {
    const { internal, session } = setupPackages([
      {
        id: "pkgFull",
        items: [
          { id: "f1", status: "queued" },
          { id: "f2", status: "queued" }
        ]
      }
    ]);
    session.items.f1.status = "completed";
    session.items.f1.fullStatus = "Warte auf Festplatte";
    session.items.f2.status = "completed";
    session.items.f2.fullStatus = "Warte auf Festplatte";
    internal.runPackageIds.add("pkgFull");
    internal.packageDiskRetryAfterByPackage.set("pkgFull", Date.now() + 30_000);

    expect(internal.hasPackageLifecycleWork("pkgFull")).toBe(true);
    expect(internal.tryFinalizePackageResult("pkgFull")).toBeNull();
    expect(session.packages.pkgFull.terminalAt || 0).toBe(0);

    internal.packageDiskRetryAfterByPackage.delete("pkgFull");
    expect(internal.hasPackageLifecycleWork("pkgFull")).toBe(false);
    const finalized = internal.tryFinalizePackageResult("pkgFull");
    expect(finalized).not.toBeNull();
    expect(session.packages.pkgFull.terminalAt).toBeGreaterThan(0);
  });

  it("prioritizes 100%-completed packages over earlier partial hybrid-extract packages in drainPostProcessWaiters", () => {
    const { internal } = setupPackages([
      {
        id: "pkgPartialEarly",
        items: [
          { id: "p1", status: "completed" },
          { id: "p2", status: "queued" }
        ]
      },
      {
        id: "pkgCompleteLater",
        items: [
          { id: "c1", status: "completed" },
          { id: "c2", status: "completed" }
        ]
      }
    ]);

    const resolvedOrder: string[] = [];
    internal.packagePostProcessActive = 1;
    internal.packagePostProcessWaiters.push(
      { packageId: "pkgPartialEarly", resolve: () => resolvedOrder.push("pkgPartialEarly") },
      { packageId: "pkgCompleteLater", resolve: () => resolvedOrder.push("pkgCompleteLater") }
    );

    internal.releasePostProcessSlot();
    expect(resolvedOrder).toEqual(["pkgCompleteLater"]);

    internal.releasePostProcessSlot();
    expect(resolvedOrder).toEqual(["pkgCompleteLater", "pkgPartialEarly"]);
  });
});
