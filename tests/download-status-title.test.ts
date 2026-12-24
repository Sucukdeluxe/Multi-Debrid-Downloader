import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { getItemStatusView, getPackageStatusView, StatusCell, type StatusView } from "../src/renderer/views/downloads/StatusCell";
import { buildPackageStatusSummary } from "../src/renderer/views/downloads/package-status";
import type { DownloadItem, PackageEntry } from "../src/shared/types";

function entry(fullStatus: string, overrides: Partial<DownloadItem> = {}): DownloadItem {
  return {
    id: "item", packageId: "pkg", url: "https://rapidgator.net/file/a", provider: "realdebrid", status: "completed", retries: 0, speedBps: 0,
    downloadedBytes: 100, totalBytes: 100, progressPercent: 100, fileName: "Show.S01E01.rar", targetPath: "", resumable: true, attempts: 1,
    lastError: "", fullStatus, createdAt: 1, updatedAt: 1, ...overrides
  };
}

function renderedTitle(view: StatusView): string {
  const html = renderToStaticMarkup(createElement(StatusCell, { view }));
  return (html.match(/ title="([^"]*)"/)?.[1] ?? "").replace(/&#x27;/g, "'").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");
}

function itemTitle(fullStatus: string, overrides: Partial<DownloadItem> = {}): string {
  return renderedTitle(getItemStatusView(entry(fullStatus, overrides), true, "de"));
}

function packageTitle(postProcessLabel: string, items: DownloadItem[]): string {
  const pkg = { id: "pkg", name: "Show", status: "extracting", itemIds: items.map((item) => item.id), postProcessLabel } as unknown as PackageEntry;
  return renderedTitle(getPackageStatusView(buildPackageStatusSummary(pkg, items), undefined, "de"));
}

describe("status tooltip", () => {
  it("stays the same while seconds and percentages tick", () => {
    const moving = itemTitle("Entpackte Dateien verschieben · Show.S01E01.rar · 12s");
    expect(moving).toBe("Entpackte Dateien ins Zielverzeichnis verschieben\nShow.S01E01.rar");
    expect(itemTitle("Entpackte Dateien verschieben · Show.S01E01.rar · 13s")).toBe(moving);
    expect(itemTitle("Entpacken 45% · Show.S01E01.rar · 3s")).toBe("Entpacken läuft\nShow.S01E01.rar");
    expect(itemTitle("Entpacken 46% · Show.S01E01.rar · 4s")).toBe(itemTitle("Entpacken 45% · Show.S01E01.rar · 3s"));
    expect(itemTitle("Passwort prüfen (3/7) · Show.S01E01.rar")).toBe("Passwort prüfen\nShow.S01E01.rar");
    expect(itemTitle("Passwort knacken: 45% (3/7) · Show.S01E01.rar")).toBe(itemTitle("Passwort knacken: 60% (4/7) · Show.S01E01.rar"));
  });

  it("stays the same while a nested archive moves inside the outer one", () => {
    const steady = itemTitle("Entpacken 53% (1/11 · 40%) · a.rar");
    expect(steady).toBe("Entpacken läuft\na.rar");
    expect(itemTitle("Entpacken 54% (2/11 · 5%) · a.rar")).toBe(steady);
  });

  it("keeps the last error next to a finalizing archive and percentages inside an error text", () => {
    const steady = itemTitle("Finalisieren (3/5) · Show.S01E01.rar", { lastError: "HTTP 503 bei 45% (3/7)" });
    expect(steady).toBe("Entpacken wird abgeschlossen\nShow.S01E01.rar\nHTTP 503 bei 45% (3/7)");
    expect(itemTitle("Finalisieren (4/5) · Show.S01E01.rar", { lastError: "HTTP 503 bei 45% (3/7)" })).toBe(steady);
  });

  it("keeps the package summary and its line breaks while the extraction percentage changes", () => {
    const items = [entry("Entpack-Fehler [a.rar]: CRC", { id: "a" }), entry("Entpacken 45% (3/10) · b.rar", { id: "b" })];
    const steady = packageTitle("Entpacken 45% (3/10)", items);
    expect(steady).toBe("Dateien: 2/2\nEntpacken läuft\nEntpack-Fehler: CRC · a.rar");
    expect(packageTitle("Entpacken 46% (3/10)", items)).toBe(steady);
  });

  it("keeps plain states readable", () => {
    expect(itemTitle("Warte auf Festplatte", { status: "downloading" })).toContain("Festplatte");
    expect(itemTitle("Entpackt - Done (2.1s)")).toBe(itemTitle("Entpackt - Done (2.1s)", { updatedAt: 2 }));
  });

  it("names the move of extracted files plainly", () => {
    const moving = getItemStatusView(entry("Verschieben · a.rar", { statusInfo: { phase: "extract_publish", name: "a.rar" } }), true, "de");
    expect(moving.label).toBe("Verschieben");
    expect(renderedTitle(moving)).toBe("Entpackte Dateien ins Zielverzeichnis verschieben\na.rar");
  });
});
