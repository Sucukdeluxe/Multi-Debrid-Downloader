import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type { DownloadItem, PackageEntry, RendererAccount } from "../src/shared/types";
import { PackageCardContent } from "../src/renderer/views/downloads/DownloadsTable";
import {
  applyAuthoritativeAccountUpdate,
  createSnapshotBootstrapCoordinator,
  mergeSnapshotWireState
} from "../src/renderer/App";
import { DownloadManager } from "../src/main/download-manager";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, emptySession } from "../src/main/storage";
import { shutdownItemLogs } from "../src/main/item-log";
import { shutdownPackageLogs } from "../src/main/package-log";
import { shutdownRenameLog } from "../src/main/rename-log";
import { createVisualFixture } from "./visual/fixtures";

const now = 1_795_000_000_000;
const actions = new Proxy({}, { get: () => () => undefined }) as never;
const roots: string[] = [];

afterEach(async () => {
  await shutdownItemLogs();
  await shutdownPackageLogs();
  shutdownRenameLog();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function createRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-bp-sync-"));
  roots.push(root);
  return root;
}

function makeAccount(accountId: string, identity: string): RendererAccount {
  return {
    accountId,
    kind: "realdebrid-api",
    provider: "realdebrid",
    identity,
    maskedIdentity: identity,
    hasSecret: true,
    enabled: true,
    dailyLimitBytes: 0,
    dailyUsageBytes: 0,
    totalUsageBytes: 0,
    status: null
  };
}

function makeItem(id: string, packageId: string, status: DownloadItem["status"], fullStatus: string): DownloadItem {
  return {
    id,
    packageId,
    url: `https://rapidgator.net/file/${id}`,
    provider: "realdebrid",
    providerLabel: "Real-Debrid",
    status,
    retries: 0,
    speedBps: 0,
    downloadedBytes: status === "completed" ? 500_000_000 : 0,
    totalBytes: 500_000_000,
    progressPercent: status === "completed" ? 100 : 0,
    fileName: `${id}.rar`,
    targetPath: `C:\\Downloads\\${id}.rar`,
    resumable: true,
    attempts: status === "completed" ? 1 : 0,
    lastError: "",
    fullStatus,
    createdAt: now,
    updatedAt: now
  };
}

function makePackage(id: string, status: PackageEntry["status"], itemIds: string[], postProcessLabel?: string): PackageEntry {
  return {
    id,
    name: id,
    outputDir: "",
    extractDir: "",
    status,
    itemIds,
    cancelled: false,
    enabled: true,
    postProcessLabel,
    createdAt: now,
    updatedAt: now
  };
}

describe("Account-Sync gegen veraltete Download-Streams", () => {
  it("lässt einen neu angelegten Account während laufender Download-Deltas nicht vorübergehend verschwinden", () => {
    const base = structuredClone(createVisualFixture("dense").snapshot);
    base.payloadKind = "full";
    base.snapshotRevision = 50;
    base.settingsVersion = 10;
    base.session.running = true;

    const existingAccounts: RendererAccount[] = [makeAccount("rda_1", "API-Token 1")];
    const addedAccount = makeAccount("rda_2", "API-Token 2");
    base.accounts = existingAccounts;

    const coordinator = createSnapshotBootstrapCoordinator();
    coordinator.initialize(base);

    const updatedAfterCreate = coordinator.mutate((current) => applyAuthoritativeAccountUpdate(current, {
      settings: { ...current.settings },
      accounts: [...existingAccounts, addedAccount],
      settingsVersion: 11
    }));
    expect(updatedAfterCreate?.accounts.map((a) => a.accountId)).toEqual(["rda_1", "rda_2"]);

    const staleDelta = structuredClone(base);
    staleDelta.payloadKind = "delta";
    staleDelta.snapshotRevision = 51;
    staleDelta.settingsVersion = 10;
    staleDelta.accounts = existingAccounts;
    staleDelta.speedText = "Geschwindigkeit: 185,4 MB/s";

    const afterStaleDelta = coordinator.push(staleDelta);
    expect(afterStaleDelta).not.toBeNull();
    expect(afterStaleDelta?.accounts.map((a) => a.accountId)).toEqual(["rda_1", "rda_2"]);
    expect(afterStaleDelta?.speedText).toBe("Geschwindigkeit: 185,4 MB/s");

    const staleFull = structuredClone(base);
    staleFull.payloadKind = "full";
    staleFull.snapshotRevision = 52;
    staleFull.settingsVersion = 10;
    staleFull.accounts = existingAccounts;

    const afterStaleFull = coordinator.push(staleFull);
    expect(afterStaleFull?.accounts.map((a) => a.accountId)).toEqual(["rda_1", "rda_2"]);

    const freshDelta = structuredClone(base);
    freshDelta.payloadKind = "delta";
    freshDelta.snapshotRevision = 53;
    freshDelta.settingsVersion = 11;
    freshDelta.accounts = [...existingAccounts, addedAccount];
    const afterFreshDelta = coordinator.push(freshDelta);
    expect(afterFreshDelta?.accounts.map((a) => a.accountId)).toEqual(["rda_1", "rda_2"]);
  });

  it("merged bei gleich hoher oder höherer settingsVersion die neuen Account-Daten", () => {
    const master = structuredClone(createVisualFixture("dense").snapshot);
    master.settingsVersion = 4;
    master.accounts = [];
    const incoming = structuredClone(master);
    incoming.payloadKind = "delta";
    incoming.settingsVersion = 5;
    incoming.accounts = [makeAccount("rda_new", "Neu")];
    const merged = mergeSnapshotWireState(master, incoming);
    expect(merged.accounts.map((a) => a.accountId)).toEqual(["rda_new"]);
    expect(merged.settingsVersion).toBe(5);
  });
});

describe("Paketstatus in Entpack-Warteschlange statt Download läuft", () => {
  function renderPkgStatus(entry: PackageEntry, items: DownloadItem[]): string {
    return renderToStaticMarkup(PackageCardContent({
      actions,
      columnOrder: ["status"],
      editing: false,
      editingName: "",
      gridTemplate: "220px",
      packageSpeedBps: 0,
      row: { package: entry, items, allItems: items, collapsed: true },
      selectedIds: new Set<string>(),
      selectedVersion: 0
    } as never));
  }

  it("zeigt bei 100 % geladenem Paket mit Entpack-Warteschlange nicht Download läuft", () => {
    const items = [
      makeItem("p1-1", "P1", "completed", "Entpacken - Ausstehend"),
      makeItem("p1-2", "P1", "completed", "Entpacken - Ausstehend")
    ];
    const entryWithLabel = makePackage("P1", "downloading", ["p1-1", "p1-2"], "Entpacken (Warteschlange)");
    const htmlWithLabel = renderPkgStatus(entryWithLabel, items);
    expect(htmlWithLabel).toContain(">Entpacken (Warteschlange)</span>");
    expect(htmlWithLabel).not.toContain("Download läuft");

    const entryWithoutLabel = makePackage("P1", "downloading", ["p1-1", "p1-2"], undefined);
    const htmlWithoutLabel = renderPkgStatus(entryWithoutLabel, items);
    expect(htmlWithoutLabel).toContain(">Entpacken (Warteschlange)</span>");
    expect(htmlWithoutLabel).not.toContain("Download läuft");
  });

  it("behält Download läuft, solange mindestens ein Item noch aktiv lädt", () => {
    const items = [
      makeItem("p2-1", "P2", "completed", "Entpacken - Ausstehend"),
      makeItem("p2-2", "P2", "downloading", "Proxy-Download läuft")
    ];
    const entry = makePackage("P2", "downloading", ["p2-1", "p2-2"], undefined);
    const html = renderPkgStatus(entry, items);
    expect(html).toContain(">Download läuft</span>");
  });
});

describe("Download-Backpressure bei vollem Entpack-Stau", () => {
  it("lässt angefangene Pakete fertig laufen, hält neue Pakete aber nur bei knappem Speicher zurück", async () => {
    const root = createRoot();
    const storagePaths = createStoragePaths(root);
    const settings = {
      ...defaultSettings(),
      outputDir: root,
      extractDir: path.join(root, "_entpackt"),
      token: "rd-test-token",
      maxParallel: 6,
      maxParallelExtract: 1,
      keepGermanAudioOnly: true
    };
    const session = emptySession();
    session.running = true;

    for (let idx = 1; idx <= 4; idx += 1) {
      const pid = `done-${idx}`;
      const iid = `${pid}-1`;
      session.items[iid] = makeItem(iid, pid, "completed", "Entpacken - Ausstehend");
      session.packages[pid] = makePackage(pid, "downloading", [iid]);
      session.packageOrder.push(pid);
    }

    session.items["started-1"] = makeItem("started-1", "started", "completed", "Entpacken - Ausstehend");
    session.items["started-2"] = makeItem("started-2", "started", "queued", "Wartet");
    session.packages["started"] = makePackage("started", "downloading", ["started-1", "started-2"]);
    session.packageOrder.push("started");

    session.items["fresh-1"] = makeItem("fresh-1", "fresh", "queued", "Wartet");
    session.packages["fresh"] = makePackage("fresh", "queued", ["fresh-1"]);
    session.packageOrder.push("fresh");

    const manager = new DownloadManager(settings, session, storagePaths);
    const internal = manager as unknown as {
      packagePostProcessActive: number;
      packagePostProcessWaiters: Array<{ packageId: string; resolve: () => void }>;
      acquirePostProcessSlot: (packageId: string) => Promise<void>;
      findNextQueuedItem: () => { packageId: string; itemId: string } | null;
      lastDiskReserveTight: boolean;
      releasePostProcessSlot: () => void;
    };

    internal.packagePostProcessWaiters = [];
    internal.packagePostProcessActive = 1;
    const waitPromises = ["done-1", "done-2", "done-3", "done-4"].map((pid) => internal.acquirePostProcessSlot(pid));

    expect(internal.packagePostProcessWaiters).toHaveLength(4);
    expect(session.packages["done-1"].postProcessLabel).toBe("Entpacken (Warteschlange)");
    expect(internal.findNextQueuedItem()).toEqual({ packageId: "started", itemId: "started-2" });

    session.items["started-2"].status = "completed";
    expect(internal.findNextQueuedItem()).toEqual({ packageId: "fresh", itemId: "fresh-1" });

    internal.lastDiskReserveTight = true;
    expect(internal.findNextQueuedItem()).toBeNull();
    internal.lastDiskReserveTight = false;

    internal.releasePostProcessSlot();
    await waitPromises[0];
    expect(internal.packagePostProcessWaiters).toHaveLength(3);
    expect(internal.findNextQueuedItem()).toEqual({ packageId: "fresh", itemId: "fresh-1" });

    for (const w of internal.packagePostProcessWaiters.splice(0)) w.resolve();
    await Promise.all(waitPromises);
  });
});
