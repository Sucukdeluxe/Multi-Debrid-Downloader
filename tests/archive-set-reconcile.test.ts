import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { reconcileStaleExtractionItemsAsync, reconcileStaleExtractionItemsSync, type ReconcileStaleExtractionOptions } from "../src/main/extraction-status-tracker";
import { resolveItemStatus } from "../src/shared/status-format";
import type { DownloadItem } from "../src/shared/types";
import { createTempRoot, disposeFixtures } from "./support/manager-fixture";

afterEach(disposeFixtures);

type Row = [fileName: string, fullStatus: string, file: "present" | "gone", status?: DownloadItem["status"]];

function createItems(rows: Row[]): { items: DownloadItem[]; outputDir: string; extractDir: string } {
  const root = createTempRoot("mdd-reconcile-");
  const outputDir = path.join(root, "downloads");
  const extractDir = path.join(root, "extract");
  fs.mkdirSync(outputDir);
  fs.mkdirSync(extractDir);
  const items = rows.map(([fileName, fullStatus, file, status = "completed"]) => {
    const targetPath = path.join(outputDir, fileName);
    if (file === "present") fs.writeFileSync(targetPath, "Rar!");
    return { id: fileName, packageId: "show", url: "", provider: null, status, retries: 0, speedBps: 0, downloadedBytes: 4, totalBytes: 4, progressPercent: 100, fileName, targetPath: status === "completed" ? targetPath : "", resumable: true, attempts: 1, lastError: "", fullStatus, createdAt: 1, updatedAt: 1 } as DownloadItem;
  });
  return { items, outputDir, extractDir };
}

const phases = (items: DownloadItem[]): string[] => items.map((item) => resolveItemStatus(item).phase);

const variants: Array<[string, (items: DownloadItem[], outputDir: string, extractDir: string, options?: ReconcileStaleExtractionOptions) => unknown]> = [
  ["at the start", reconcileStaleExtractionItemsSync],
  ["later", reconcileStaleExtractionItemsAsync]
];

describe.each(variants)("texts left over from an interrupted extraction %s", (_name, reconcile) => {
  it("never call a vanished part extracted while a part of its archive is still loading", async () => {
    const { items, outputDir, extractDir } = createItems([["A.part1.rar", "Entpacken 40%", "gone"], ["A.part2.rar", "Warte auf Parts (2/3)", "gone"], ["A.part3.rar", "Download läuft", "gone", "downloading"]]);
    await reconcile(items, outputDir, extractDir);
    expect(phases(items)).toEqual(["extract_parts", "extract_parts", "downloading"]);
    expect(items[0].fullStatus).toBe("Warte auf Parts (2/3)");
  });

  it("never call a single leftover part extracted", async () => {
    const { items, outputDir, extractDir } = createItems([["A.part2.rar", "Entpacken 40%", "gone"], ["B.part1.rar", "Entpacken 40%", "gone"], ["B.part3.rar", "Entpacken 40%", "gone"]]);
    await reconcile(items, outputDir, extractDir);
    expect(phases(items)).toEqual(["extract_part_missing", "extract_part_missing", "extract_part_missing"]);
  });

  it("become 'Fertig' for files that are no archives and 'Entpackt' for archives that are gone completely", async () => {
    const { items, outputDir, extractDir } = createItems([["Film.mkv", "Entpacken 40%", "present"], ["Film.nfo", "Entpacken - Warten auf Parts", "present"], ["A.part1.rar", "Entpacken 90%", "gone"], ["A.part2.rar", "Entpacken wartet", "gone"]]);
    await reconcile(items, outputDir, extractDir);
    expect(items.slice(0, 2).map((item) => item.statusInfo)).toEqual([{ phase: "finished", bytes: 4 }, { phase: "finished", bytes: 4 }]);
    expect(items.slice(2).map((item) => item.statusInfo)).toEqual([{ phase: "extracted", reason: "assumed" }, { phase: "extracted", reason: "assumed" }]);
  });

  it("are corrected per archive and stay when a part is really missing", async () => {
    const { items, outputDir, extractDir } = createItems([
      ["A.part1.rar", "Warte auf Parts (1/2)", "present"], ["A.part2.rar", "Warte auf Parts (1/2)", "present"],
      ["B.part1.rar", "Entpacken abgebrochen (wird fortgesetzt)", "present"], ["B.part2.rar", "Wartet", "gone", "queued"],
      ["C.part1.rar", "Archivteil fehlt", "present"], ["C.part2.rar", "Offline", "gone", "failed"]
    ]);
    const missing = items[4].statusInfo = resolveItemStatus(items[4]);
    await reconcile(items, outputDir, extractDir);
    expect(items.map((item) => item.fullStatus)).toEqual(["Entpacken wartet", "Entpacken wartet", items[2].fullStatus, "Wartet", "Archivteil fehlt", "Offline"]);
    expect(phases(items)[2]).not.toBe("extracted");
    expect(items[4].statusInfo).toBe(missing);
  });

  it("stay untouched while an extraction runs and when a second look finds nothing new", async () => {
    const { items, outputDir, extractDir } = createItems([["A.part1.rar", "Entpacken 40%", "present"], ["A.part2.rar", "Wartet", "gone", "queued"]]);
    await reconcile(items, outputDir, extractDir, { hasActiveExtraction: true });
    expect(items[0].fullStatus).toBe("Entpacken 40%");
    await reconcile(items, outputDir, extractDir);
    const info = items[0].statusInfo;
    await reconcile(items, outputDir, extractDir);
    expect(items[0].fullStatus).toBe("Warte auf Parts (1/2)");
    expect(items[0].statusInfo).toBe(info);
  });
});
