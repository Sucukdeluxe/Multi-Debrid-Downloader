import { describe, expect, it } from "vitest";
import type { DownloadItem, DownloadStatus, PackageEntry } from "../src/shared/types";
import { buildDownloadsViewModel, type DownloadsModelInput } from "../src/renderer/views/downloads/downloads-model";

const now = 1_795_000_000_000;

function item(id: string, packageId: string, status: DownloadStatus, fullStatus: string): DownloadItem {
  return {
    id,
    packageId,
    url: `https://rapidgator.net/file/${id}`,
    provider: "realdebrid",
    providerLabel: "Real-Debrid",
    status,
    retries: 0,
    speedBps: 0,
    downloadedBytes: 1_000_000_000,
    totalBytes: 1_000_000_000,
    progressPercent: 100,
    fileName: `${id}.rar`,
    targetPath: `C:\\Downloads\\${id}.rar`,
    resumable: true,
    attempts: 1,
    lastError: "",
    fullStatus,
    createdAt: now - 1_000,
    updatedAt: now
  };
}

function pkg(id: string, status: DownloadStatus, itemIds: string[], postProcessLabel?: string): PackageEntry {
  return { id, name: id, outputDir: "", extractDir: "", status, itemIds, cancelled: false, enabled: true, postProcessLabel, createdAt: now, updatedAt: now };
}

function input(overrides: Partial<DownloadsModelInput>): DownloadsModelInput {
  return {
    packageOrder: [],
    packages: {},
    items: {},
    displayMode: "packages",
    filter: "all",
    providerFilter: "all",
    query: "",
    collapsedPackageIds: [],
    selectedIds: [],
    hideExtractedItems: true,
    showAllPackages: true,
    renderLimit: 500,
    ...overrides
  };
}

describe("Pakete in der Nachbearbeitung bei ausgeblendeten entpackten Einträgen", () => {
  const extractedItems = {
    "s03-1": item("s03-1", "S03", "completed", "Entpackt - Done (89.8s)"),
    "s03-2": item("s03-2", "S03", "completed", "Entpackt - Done (89.8s)")
  };

  it("zeigt ein vollständig entpacktes Paket weiter an, solange die Nachbearbeitung läuft", () => {
    const model = buildDownloadsViewModel(input({
      packageOrder: ["S03"],
      packages: { S03: pkg("S03", "completed", ["s03-1", "s03-2"], "Tonspur-Bereinigung 6/13") },
      items: extractedItems
    }));

    expect(model.packageRows.map((row) => row.package.id)).toEqual(["S03"]);
    expect(model.packageRows[0].items).toEqual([]);
    expect(model.packageRows[0].allItems.map((entry) => entry.id)).toEqual(["s03-1", "s03-2"]);
    expect(model.eligiblePackageCount).toBe(1);
    expect(model.counts).toEqual({ all: 2, active: 2, queued: 0, paused: 0, completed: 0, failed: 0 });
    expect(model.presentationEmpty).toBe(false);
  });

  it("führt das Paket in der Nachbearbeitung unter dem Filter Aktiv", () => {
    const base = input({
      packageOrder: ["S03"],
      packages: { S03: pkg("S03", "completed", ["s03-1", "s03-2"], "Videos verschieben") },
      items: extractedItems
    });

    expect(buildDownloadsViewModel({ ...base, filter: "active" }).packageRows.map((row) => row.package.id)).toEqual(["S03"]);
    expect(buildDownloadsViewModel({ ...base, filter: "completed" }).packageRows).toEqual([]);
  });

  it("blendet ein vollständig entpacktes Paket ohne laufende Nachbearbeitung weiter aus", () => {
    const model = buildDownloadsViewModel(input({
      packageOrder: ["S03"],
      packages: { S03: pkg("S03", "completed", ["s03-1", "s03-2"]) },
      items: extractedItems
    }));

    expect(model.packageRows).toEqual([]);
    expect(model.counts.all).toBe(0);
    expect(model.presentationEmpty).toBe(true);
  });

  it("blendet bereits entpackte Einträge eines noch ladenden Pakets weiter aus", () => {
    const model = buildDownloadsViewModel(input({
      packageOrder: ["S04"],
      packages: { S04: pkg("S04", "downloading", ["s04-1", "s04-2"], "Entpacken 45% (1/2)") },
      items: {
        "s04-1": item("s04-1", "S04", "completed", "Entpackt - Done (12s)"),
        "s04-2": item("s04-2", "S04", "downloading", "Download läuft")
      }
    }));

    expect(model.packageRows[0].items.map((entry) => entry.id)).toEqual(["s04-2"]);
    expect(model.counts.all).toBe(1);
  });

  it("zeigt bei abgeschalteter Ausblendung entpackte Einträge unverändert als abgeschlossen", () => {
    const model = buildDownloadsViewModel(input({
      hideExtractedItems: false,
      packageOrder: ["S03"],
      packages: { S03: pkg("S03", "completed", ["s03-1", "s03-2"]) },
      items: extractedItems
    }));

    expect(model.counts).toEqual({ all: 2, active: 0, queued: 0, paused: 0, completed: 2, failed: 0 });
  });
});
