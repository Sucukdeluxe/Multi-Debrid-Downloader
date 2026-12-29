import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultSettings } from "../src/main/constants";
import { resetRealDebridRuntimeStateForTests } from "../src/main/debrid";
import { DownloadManager } from "../src/main/download-manager";
import { createStoragePaths, emptySession, loadSession } from "../src/main/storage";
import { serializeRealDebridApiAccounts } from "../src/shared/real-debrid-accounts";
import type { SessionState } from "../src/shared/types";

const roots: string[] = [];
const managers: DownloadManager[] = [];

afterEach(() => {
  for (const manager of managers.splice(0)) manager.prepareForShutdown();
  resetRealDebridRuntimeStateForTests();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

type Internal = {
  session: SessionState;
  noteRealDebridPackageFairUseFailure: (packageId: string, now?: number) => boolean;
  clearRealDebridPackageLock: (packageId: string) => void;
  findNextQueuedItem: () => { packageId: string; itemId: string } | null;
};

const packageIds = ["locked", "open"];

function createSession(root: string): SessionState {
  const session = emptySession();
  const now = Date.now();
  for (const id of packageIds) {
    const outputDir = path.join(root, "downloads", id);
    fs.mkdirSync(outputDir, { recursive: true });
    session.packageOrder.push(id);
    session.packages[id] = {
      id, name: id, outputDir, extractDir: path.join(root, "extracted", id), status: "queued",
      itemIds: [`${id}-1`, `${id}-2`], cancelled: false, enabled: true, createdAt: now, updatedAt: now
    };
    for (const itemId of session.packages[id].itemIds) {
      session.items[itemId] = {
        id: itemId, packageId: id, url: `https://hoster.example/${itemId}.rar`, provider: "realdebrid", status: "queued",
        retries: 0, speedBps: 0, downloadedBytes: 0, totalBytes: 1024, progressPercent: 0, fileName: `${itemId}.rar`,
        targetPath: path.join(outputDir, `${itemId}.rar`), resumable: true, attempts: 0, lastError: "", fullStatus: "Wartet",
        createdAt: now, updatedAt: now
      };
    }
  }
  return session;
}

function open(root: string, session?: SessionState): { manager: DownloadManager; internal: Internal } {
  const paths = createStoragePaths(path.join(root, "state"));
  const manager = new DownloadManager({
    ...defaultSettings(),
    token: "",
    realDebridApiTokens: serializeRealDebridApiAccounts([{ id: "rda_1", token: "tok-1" }]),
    outputDir: path.join(root, "downloads"),
    extractDir: path.join(root, "extracted"),
    downloadDiskReserveGb: 0,
    maxParallel: 2,
    autoProviderFallback: false
  } as never, session ?? loadSession(paths), paths);
  managers.push(manager);
  const internal = manager as unknown as Internal;
  internal.session.running = true;
  return { manager, internal };
}

function createRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-lock-restart-"));
  roots.push(root);
  return root;
}

function lock(internal: Internal, packageId: string, now = Date.now()): void {
  for (let index = 0; index < 5 && !internal.noteRealDebridPackageFairUseFailure(packageId, now); index += 1);
}

function restart(root: string, manager: DownloadManager): Internal {
  manager.prepareForShutdown();
  managers.splice(managers.indexOf(manager), 1);
  resetRealDebridRuntimeStateForTests();
  return open(root).internal;
}

describe("packages locked by Real-Debrid after an app restart", () => {
  it("starts with the packages that were not locked", () => {
    const root = createRoot();
    const { manager, internal } = open(root, createSession(root));
    lock(internal, "locked");
    const restarted = restart(root, manager);
    expect(restarted.session.items["locked-1"].statusInfo).toEqual(expect.objectContaining({ phase: "fair_use", park: "rd_package", provider: "Real-Debrid" }));
    expect(restarted.session.items["open-1"].fullStatus).toBe("Wartet");
    expect(restarted.findNextQueuedItem()?.packageId).toBe("open");
  });

  it("asks for locked packages again when nothing else is waiting", () => {
    const root = createRoot();
    const { manager, internal } = open(root, createSession(root));
    for (const id of packageIds) lock(internal, id);
    expect(restart(root, manager).findNextQueuedItem()).not.toBeNull();
  });

  it("forgets locks that were lifted or ran out before the restart", () => {
    const root = createRoot();
    const { manager, internal } = open(root, createSession(root));
    lock(internal, "locked");
    internal.clearRealDebridPackageLock("locked");
    expect(restart(root, manager).findNextQueuedItem()?.packageId).toBe("locked");

    const expiredRoot = createRoot();
    const expired = open(expiredRoot, createSession(expiredRoot));
    lock(expired.internal, "locked", Date.now() - 11 * 60_000);
    expect(restart(expiredRoot, expired.manager).findNextQueuedItem()?.packageId).toBe("locked");
  });

  it("asks again right away after the user stopped the queue", () => {
    const root = createRoot();
    const { manager, internal } = open(root, createSession(root));
    lock(internal, "locked");
    manager.stop();
    expect(restart(root, manager).findNextQueuedItem()?.packageId).toBe("locked");
  });
});
