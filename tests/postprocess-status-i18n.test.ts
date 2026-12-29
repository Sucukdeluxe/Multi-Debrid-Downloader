import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PackageCard, type DownloadsTableActions } from "../src/renderer/views/downloads/DownloadsTable";
import { StatusLanguageProvider } from "../src/renderer/status-language";
import type { AppLanguage, PackageEntry } from "../src/shared/types";

const steps: Array<[string, string, string]> = [
  ["Nachbearbeitung", "Nachbearbeitung", "Post-processing"],
  ["Dateien umbenennen", "Umbenennen", "Renaming"],
  ["Tonspur-Bereinigung (Warteschlange)", "Tonspur wartet", "Audio queued"],
  ["Tonspur-Bereinigung", "Tonspur", "Audio"],
  ["Tonspur-Bereinigung 6/13", "Tonspur (6/13)", "Audio (6/13)"],
  ["Aufräumen", "Aufräumen", "Cleaning up"],
  ["Videos verschieben", "Verschieben", "Moving videos"],
  ["Verschachtelte Archive entpacken", "Unterarchive entpacken", "Extracting nested"]
];

function statusMarkup(postProcessLabel: string, language: AppLanguage): string {
  const entry = { id: "S03", name: "Show.S03", status: "completed", itemIds: [], enabled: true, cancelled: false, postProcessLabel, createdAt: 1, updatedAt: 1 } as unknown as PackageEntry;
  return renderToStaticMarkup(createElement(StatusLanguageProvider, { value: language }, createElement(PackageCard, {
    actions: new Proxy({}, { get: () => () => undefined }) as DownloadsTableActions,
    columnOrder: ["status"],
    editing: false,
    editingName: "",
    gridTemplate: "220px",
    packageSpeedBps: 0,
    row: { package: entry, items: [], allItems: [], collapsed: true },
    selectedIds: new Set<string>(),
    selectedVersion: 0
  })));
}

describe("Status der Nachbearbeitung in beiden Sprachen", () => {
  it.each(steps)("zeigt „%s“ in der gewählten Sprache ohne spätere Übersetzung", (stored, german, english) => {
    for (const [language, label] of [["de", german], ["en", english]] as const) {
      const markup = statusMarkup(stored, language);
      expect(markup).toContain(`<span aria-hidden="true" class="downloads-status-full">${label}</span>`);
      expect(markup).toMatch(/downloads-status-cell[^>]*data-i18n-ignore="true"/);
    }
  });
});
