import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { DownloadItem, PackageEntry } from "../src/shared/types";
import { PackageCardContent } from "../src/renderer/views/downloads/DownloadsTable";

const now = 1_795_000_000_000;
const actions = new Proxy({}, { get: () => () => undefined }) as never;

function extractedItem(id: string): DownloadItem {
  return {
    id,
    packageId: "S03",
    url: `https://rapidgator.net/file/${id}`,
    provider: "realdebrid",
    providerLabel: "Real-Debrid",
    status: "completed",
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
    fullStatus: "Entpackt - Done (89.8s)",
    createdAt: now,
    updatedAt: now
  };
}

function statusHtml(postProcessLabel: string | undefined): string {
  const items = [extractedItem("s03-1"), extractedItem("s03-2")];
  const entry: PackageEntry = { id: "S03", name: "Die.Sopranos.S03", outputDir: "", extractDir: "", status: "completed", itemIds: items.map((item) => item.id), cancelled: false, enabled: true, postProcessLabel, createdAt: now, updatedAt: now };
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

it("zeigt bei einem fertig entpackten Paket den laufenden Nachbearbeitungsschritt als Status", () => {
  expect(statusHtml("Tonspur-Bereinigung 6/13")).toContain('<span aria-hidden="true" class="downloads-status-full">Tonspur (6/13)</span>');
  expect(statusHtml("Videos verschieben")).toContain('<span aria-hidden="true" class="downloads-status-full">Verschieben</span>');
  expect(statusHtml("Videos verschieben")).not.toContain("Fertig");
});

it("zeigt ohne laufende Nachbearbeitung weiter den Zählerstand des Pakets", () => {
  expect(statusHtml(undefined)).toContain('<span aria-hidden="true" class="downloads-status-full">Fertig (2/2)</span>');
});
