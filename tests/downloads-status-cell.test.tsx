import { createRequire } from "node:module";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  areItemRowPropsEqual,
  arePackageCardPropsEqual,
  ItemRow,
  PackageCard,
  type DownloadsTableActions,
  type ItemRowProps,
  type PackageCardProps
} from "../src/renderer/views/downloads/DownloadsTable";
import { buildDownloadsViewModel, isDownloadItemError, type DownloadsModelInput } from "../src/renderer/views/downloads/downloads-model";
import { StatusLanguageProvider } from "../src/renderer/status-language";
import { itemStatusText, packageActivityText } from "../src/shared/status-format";
import type { ItemStatusInfo, PackageActivity } from "../src/shared/status-model";
import type { AppLanguage, AudioStripSummary, DownloadItem, PackageEntry } from "../src/shared/types";

const now = 1_795_000_000_000;
const actions = new Proxy({}, { get: () => () => undefined }) as DownloadsTableActions;
const itemColumns = ["status"] as const;
const packageColumns = ["progress", "status"] as const;

function item(overrides: Partial<DownloadItem> = {}): DownloadItem {
  return {
    id: "item-1",
    packageId: "package-1",
    url: "https://rapidgator.net/file/abc/part1.rar.html",
    provider: "realdebrid",
    providerLabel: "Real-Debrid",
    status: "completed",
    retries: 0,
    speedBps: 0,
    downloadedBytes: 100,
    totalBytes: 100,
    progressPercent: 100,
    fileName: "show.part1.rar",
    targetPath: "C:\\Downloads\\show.part1.rar",
    resumable: true,
    attempts: 1,
    lastError: "",
    fullStatus: "Wartet",
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

function typed(info: ItemStatusInfo, overrides: Partial<DownloadItem> = {}): DownloadItem {
  return item({ statusInfo: info, fullStatus: itemStatusText(info), ...overrides });
}

function pkg(overrides: Partial<PackageEntry> = {}): PackageEntry {
  return {
    id: "package-1",
    name: "Show S01",
    outputDir: "",
    extractDir: "",
    status: "downloading",
    itemIds: ["item-1"],
    cancelled: false,
    enabled: true,
    createdAt: now,
    updatedAt: now,
    ...overrides
  } as PackageEntry;
}

function withActivity(activity: PackageActivity, overrides: Partial<PackageEntry> = {}): PackageEntry {
  return pkg({ postProcess: activity, postProcessLabel: packageActivityText(activity), ...overrides });
}

function itemRow(entry: DownloadItem, overrides: Partial<ItemRowProps> = {}): ReactElement {
  return <ItemRow actions={actions} columnOrder={itemColumns} gridTemplate="" item={entry} selected={false} sessionRunning {...overrides} />;
}

const noSelection = new Set<string>();

function packageCard(entry: PackageEntry, items: DownloadItem[], overrides: Partial<PackageCardProps> = {}): ReactElement {
  return (
    <PackageCard
      actions={actions}
      columnOrder={packageColumns}
      editing={false}
      editingName=""
      gridTemplate=""
      packageSpeedBps={0}
      row={{ package: entry, items, allItems: items, collapsed: true }}
      selectedIds={noSelection}
      selectedVersion={0}
      sessionRunning
      {...overrides}
    />
  );
}

function render(element: ReactElement, language: AppLanguage = "de"): string {
  return renderToStaticMarkup(<StatusLanguageProvider value={language}>{element}</StatusLanguageProvider>);
}

function statusCell(html: string): { label: string; short: string | null; title: string; aria: string; tone: string; markup: string } {
  const markup = html.match(/<span[^>]*downloads-status-cell[\s\S]*?<\/span>(?:<span[^>]*downloads-status-compact[^>]*>[^<]*<\/span>)?<\/span>/)?.[0] ?? "";
  const decode = (value: string): string => value.replace(/&#x27;/g, "'").replace(/&quot;/g, "\"").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  return {
    markup,
    label: decode(markup.match(/downloads-status-full">([^<]*)</)?.[1] ?? ""),
    short: markup.match(/downloads-status-compact">([^<]*)</)?.[1] ?? null,
    title: decode(markup.match(/ title="([^"]*)"/)?.[1] ?? ""),
    aria: decode(markup.match(/aria-label="([^"]*)"/)?.[1] ?? ""),
    tone: markup.match(/is-tone-(\w+)/)?.[1] ?? ""
  };
}

function progressValue(html: string): number {
  return Number(html.match(/aria-valuenow="(\d+)"/)?.[1]);
}

describe("item status cell", () => {
  const cases: Array<[ItemStatusInfo, string, string, string]> = [
    [{ phase: "extracting", percent: 59, current: 5, total: 10, name: "show.part1.rar" }, "Entpacken - 59% (5/10)", "Extracting - 59% (5/10)", "active"],
    [{ phase: "extract_parts", current: 1, total: 2 }, "Warte auf Parts (1/2)", "Waiting parts (1/2)", "waiting"],
    [{ phase: "waiting_disk_io" }, "Festplatte belegt", "Disk busy", "waiting"],
    [{ phase: "waiting_disk_space", neededBytes: 5 * 1024 ** 3, freeBytes: 1024 ** 3 }, "Warte auf Speicher", "Waiting for disk", "waiting"],
    [{ phase: "extract_error", reason: "wrong_password", name: "show.part1.rar", detail: "falsches Passwort" }, "Passwort falsch", "Wrong password", "error"],
    [{ phase: "extracted", durationMs: 12_400 }, "Entpackt (12 s)", "Extracted (12 s)", "success"],
    [{ phase: "paused" }, "Pausiert", "Paused", "paused"],
    [{ phase: "resolving" }, "Umwandeln", "Resolving", "active"]
  ];

  it.each(cases)("shows %o in both languages without the localizer touching it", (info, german, english, tone) => {
    const entry = typed(info, { status: info.phase.startsWith("extract") ? "completed" : "downloading" });
    const inGerman = statusCell(render(itemRow(entry), "de"));
    const inEnglish = statusCell(render(itemRow(entry), "en"));
    expect(inGerman.label).toBe(german);
    expect(inEnglish.label).toBe(english);
    expect(inGerman.tone).toBe(tone);
    expect(inGerman.markup).toContain("data-i18n-ignore=\"true\"");
    expect(inGerman.label).not.toContain("show.part1.rar");
  });

  it.each([
    ["Entpackt - Done (89.8s)", "Entpackt (90 s)", "success"],
    ["Entpacken - Ausstehend", "Entpacken wartet", "waiting"],
    ["Entpacken - Warten auf Parts", "Warte auf Parts", "waiting"],
    ["Entpacken 53% (2/11 · 40%) · a.rar · 3s", "Entpacken - 53% (2/11)", "active"],
    ["Entpacken - Error", "Entpack-Fehler", "error"],
    ["Entpack-Fehler - gelöscht [a.rar]: CRC", "Fehler (gelöscht)", "error"],
    ["Finalisieren (3/5) · a.rar", "Finalisieren", "active"],
    ["Entpackte Dateien verschieben · a.rar · 12s", "Verschieben", "active"],
    ["Warte auf Festplatte", "Festplatte belegt", "waiting"],
    ["Link wird umgewandelt", "Umwandeln", "active"]
  ])("reads the stored text %s from an older session", (fullStatus, label, tone) => {
    const status = fullStatus.startsWith("Entpack") || fullStatus.startsWith("Finalisieren") ? "completed" : "downloading";
    expect(statusCell(render(itemRow(item({ status, fullStatus }))))).toMatchObject({ label, tone });
  });

  it("hides waiting states of a stopped session but keeps extraction states and the last error", () => {
    const retry = typed({ phase: "retry", http: 503, seconds: 15 }, { status: "queued", lastError: "HTTP 503" });
    expect(statusCell(render(itemRow(retry, { sessionRunning: false })))).toMatchObject({ label: "", title: "HTTP 503" });
    expect(statusCell(render(itemRow(retry))).label).toBe("HTTP 503 (15 s)");
    const stopped = typed({ phase: "package_stopped" }, { status: "queued" });
    expect(statusCell(render(itemRow(stopped, { sessionRunning: false }))).label).toBe("Paket gestoppt");
    const extracting = typed({ phase: "extract_queued" }, { status: "queued" });
    expect(statusCell(render(itemRow(extracting, { sessionRunning: false }))).label).toBe("Entpacken wartet");
    expect(statusCell(render(itemRow(item({ status: "queued" })))).label).toBe("");
  });

  it("keeps counters readable in the narrow column with a short label", () => {
    const short = (info: ItemStatusInfo, language: AppLanguage = "de"): string | null => statusCell(render(itemRow(typed(info)), language)).short;
    expect(short({ phase: "extracting", percent: 59, current: 5, total: 10 })).toBe("59% (5/10)");
    expect(short({ phase: "extract_parts", current: 10, total: 12 })).toBe("Parts 10/12");
    expect(short({ phase: "extract_queued" })).toBe("Entp. wartet");
    expect(short({ phase: "extract_queued" }, "en")).toBeNull();
    expect(short({ phase: "extract_password", attempt: 2, maxAttempts: 10 })).toBe("PW 2/10");
    expect(short({ phase: "extract_publish" })).toBeNull();
  });

  it("keeps the row title and accessible name unchanged while percentages and the runtime move", () => {
    const at = (percent: number): DownloadItem => typed({ phase: "extracting", percent, name: "show.part1.rar", since: now - percent * 1000 }, { retries: 1 });
    const first = statusCell(render(itemRow(at(45))));
    const second = statusCell(render(itemRow(at(46))));
    expect(first.label).not.toBe(second.label);
    expect(first.title).toBe("Entpacken läuft (R1)\nshow.part1.rar");
    expect(second.title).toBe(first.title);
    expect(first.aria).toBe("Entpacken läuft");
    expect(second.aria).toBe(first.aria);
    const password = (attempt: number): string => statusCell(render(itemRow(typed({ phase: "extract_password", attempt, maxAttempts: 9, name: "a.rar" })))).title;
    expect(password(2)).toBe("Passwort prüfen\na.rar");
    expect(password(3)).toBe(password(2));
  });

  it("never alters the error text in the title", () => {
    const error = "HTTP 503 (2/3) x 50% y · 12 s";
    expect(statusCell(render(itemRow(typed({ phase: "extracting", percent: 12 }, { lastError: error })))).title).toBe(`Entpacken läuft\n${error}`);
  });
});

describe("package status cell", () => {
  const finishedPart = typed({ phase: "extracted", durationMs: 3000 }, { id: "done" });
  const loadingPart = typed({ phase: "downloading" }, { id: "loading", status: "downloading", downloadedBytes: 40, progressPercent: 40 });

  it.each<[PackageActivity, string, string]>([
    [{ phase: "extracting", percent: 59, completed: 5, active: 2, total: 10 }, "Entpacken - 59% (5/10)", "Extracting - 59% (5/10)"],
    [{ phase: "password", current: 2, currentTotal: 10 }, "Passwort (2/10)", "Password (2/10)"],
    [{ phase: "repair" }, "Archiv reparieren", "Repairing archive"],
    [{ phase: "finalize", completed: 3, total: 5 }, "Finalisieren (3/5)", "Finalizing (3/5)"],
    [{ phase: "publish", completed: 3, total: 5 }, "Verschieben (3/5)", "Moving (3/5)"],
    [{ phase: "audio", current: 6, currentTotal: 13 }, "Tonspur (6/13)", "Audio (6/13)"],
    [{ phase: "move" }, "Verschieben", "Moving videos"]
  ])("shows the running activity %o in every package state", (activity, german, english) => {
    for (const status of ["downloading", "extracting", "queued", "completed"] as const) {
      const card = packageCard(withActivity(activity, { status }), [finishedPart, loadingPart]);
      expect(statusCell(render(card)).label).toBe(german);
      expect(statusCell(render(card, "en")).label).toBe(english);
    }
  });

  it("shows the download again only when no extraction runs", () => {
    expect(statusCell(render(packageCard(pkg(), [finishedPart, loadingPart])))).toMatchObject({ label: "Download läuft", tone: "active" });
    const queued = withActivity({ phase: "queued", completed: 0, total: 2 });
    expect(statusCell(render(packageCard(queued, [finishedPart, loadingPart]))).label).toBe("Download läuft");
    expect(statusCell(render(packageCard({ ...queued, status: "extracting" }, [finishedPart]))).label).toBe("Entpacken wartet");
  });

  it("keeps both disk waits apart and reports a busy disk only when nothing downloads", () => {
    const busy = typed({ phase: "waiting_disk_io" }, { id: "busy", status: "downloading", downloadedBytes: 10 });
    expect(statusCell(render(packageCard(pkg(), [busy, loadingPart]))).label).toBe("Download läuft");
    expect(statusCell(render(packageCard(pkg(), [busy])))).toMatchObject({ label: "Festplatte belegt", tone: "waiting" });
    const full = typed({ phase: "extract_disk", neededBytes: 5 * 1024 ** 3, freeBytes: 1024 ** 3 }, { id: "full" });
    const cell = statusCell(render(packageCard(pkg({ status: "queued" }), [finishedPart, full])));
    expect(cell).toMatchObject({ label: "Warte auf Speicher", tone: "waiting" });
    expect(cell.title).toContain("Nicht genug freier Speicherplatz (benötigt: 5,00 GB, frei: 1,00 GB)");
  });

  it("names waiting parts, queued, interrupted and finished packages", () => {
    const waiting = typed({ phase: "extract_parts", current: 1, total: 2 });
    expect(statusCell(render(packageCard(pkg({ status: "queued" }), [waiting]))).label).toBe("Warte auf Parts");
    expect(statusCell(render(packageCard(pkg({ status: "queued" }), [typed({ phase: "extract_queued" })]))).label).toBe("Entpacken wartet");
    expect(statusCell(render(packageCard(pkg({ status: "queued" }), [typed({ phase: "extract_paused" })])))).toMatchObject({ label: "Entpacken pausiert", tone: "paused" });
    expect(statusCell(render(packageCard(pkg({ status: "completed", cleanedCompletedItemCount: 3 }), [finishedPart])))).toMatchObject({ label: "Fertig (4/4)", short: "Fertig", tone: "success" });
    expect(statusCell(render(packageCard(pkg({ status: "completed" }), [typed({ phase: "extracting", percent: 5 })]))).label).toBe("Entpacken läuft");
  });

  it("always names the failed archive in the title, also while other work runs", () => {
    const failed = typed({ phase: "extract_error", reason: "crc_error", name: "bad.rar", detail: "CRC-Fehler in bad.mkv" }, { id: "bad" });
    const deleted = typed({ phase: "extract_error_deleted", name: "old.rar", detail: "falsches Passwort" }, { id: "old" });
    const running = withActivity({ phase: "extracting", percent: 20, completed: 1, active: 1, total: 3 });
    const cell = statusCell(render(packageCard(running, [deleted, failed, loadingPart])));
    expect(cell.label).toBe("Entpacken - 20% (1/3)");
    expect(cell.title).toContain("Entpack-Fehler: CRC-Fehler in bad.mkv · bad.rar");
    expect(statusCell(render(packageCard(pkg({ status: "failed" }), [deleted, failed])))).toMatchObject({ label: "CRC-Fehler", tone: "error" });
    expect(statusCell(render(packageCard(pkg({ status: "failed" }), [deleted]))).label).toBe("Fehler (gelöscht)");
  });

  it("counts offline links separately instead of calling the package finished or failed", () => {
    const offline = typed({ phase: "offline" }, { status: "failed", onlineStatus: "offline" });
    expect(statusCell(render(packageCard(pkg({ status: "failed" }), [offline, finishedPart]))).label).toBe("1/2 · 1 offline");
    const error = typed({ phase: "error", detail: "irgendwas" }, { status: "failed" });
    expect(statusCell(render(packageCard(pkg({ status: "failed" }), [error, finishedPart])))).toMatchObject({ label: "1/2 · 1 Fehler", tone: "error" });
    expect(statusCell(render(packageCard(pkg({ status: "failed" }), [error, finishedPart]), "en")).label).toBe("1/2 · 1 error");
  });

  it("shows stopped downloads as gestoppt in paused tone while keeping skipped items as abgebrochen", () => {
    const stoppedA = typed({ phase: "stopped" }, { id: "s1", status: "cancelled", downloadedBytes: 40, progressPercent: 40 });
    const stoppedB = typed({ phase: "stopped" }, { id: "s2", status: "cancelled", downloadedBytes: 20, progressPercent: 20 });
    const legacyStopped = item({ id: "s3", status: "cancelled", fullStatus: "Gestoppt", downloadedBytes: 10, progressPercent: 10 });
    const queued = typed({ phase: "queued" }, { id: "q1", status: "queued", downloadedBytes: 0, progressPercent: 0 });
    const stoppedCard = packageCard(pkg({ status: "queued" }), [stoppedA, stoppedB, legacyStopped, queued], { sessionRunning: false });
    const de = statusCell(render(stoppedCard, "de"));
    expect(de).toMatchObject({ label: "0/4 · 3 gestoppt", short: "3 gestoppt", tone: "paused" });
    expect(de.title).toContain("Dateien: 0/4 · 3 gestoppt");
    expect(statusCell(render(stoppedCard, "en"))).toMatchObject({ label: "0/4 · 3 stopped", short: "3 stopped", tone: "paused" });
    const skipped = typed({ phase: "skipped" }, { id: "k1", status: "cancelled", downloadedBytes: 0, progressPercent: 0 });
    expect(statusCell(render(packageCard(pkg({ status: "queued" }), [skipped, finishedPart], { sessionRunning: false })))).toMatchObject({ label: "1/2 · 1 abgebrochen", tone: "error" });
  });

  it("keeps the audio summary in the title and translates it", () => {
    const summary: AudioStripSummary = {
      at: now, candidates: 2, remuxed: 1, keptSingle: 0, skippedNoGerman: 0, skippedNoTool: 0, failed: 1,
      files: [{ name: "e01.mkv", action: "remuxed", reason: "german-tag", languages: "ger, eng" }, { name: "e02.mkv", action: "error", reason: "ffmpeg remux fehlgeschlagen \u2014 exit 1" }]
    };
    const card = packageCard(pkg({ status: "completed", audioStripSummary: summary }), [finishedPart]);
    const german = statusCell(render(card));
    expect(german.label).toBe("Fertig (1/1)");
    expect(german.title).toBe("Dateien: 1/1\nTonspur: 1 OK · 1 Fehler\ne01.mkv: eine Tonspur behalten (german-tag, Spuren: ger, eng)\ne02.mkv: Fehler (ffmpeg remux fehlgeschlagen - exit 1)");
    expect(statusCell(render(card, "en")).title).toContain("Files: 1/1\nAudio: 1 OK · 1 error\ne01.mkv: one audio track kept (german-tag, tracks: ger, eng)");
  });

  it("does not call a package finished while an archive waits for a part that never came", () => {
    const orphan = typed({ phase: "extract_part_missing" }, { id: "orphan" });
    const card = packageCard(pkg({ status: "completed" }), [orphan, finishedPart]);
    expect(statusCell(render(card))).toMatchObject({ label: "Archivteil fehlt", short: "Teil fehlt", tone: "error" });
    expect(statusCell(render(card)).title).toContain("Ein Teil dieses Archivs ist fehlgeschlagen oder fehlt");
    expect(statusCell(render(card, "en")).label).toBe("Archive part missing");
    const broken = typed({ phase: "error", detail: "irgendwas" }, { id: "broken", status: "failed" });
    expect(statusCell(render(packageCard(pkg({ status: "failed" }), [orphan, broken]))).label).toBe("1/2 · 1 Fehler");
    expect(statusCell(render(packageCard(pkg(), [orphan, loadingPart]))).label).toBe("Download läuft");
  });

  it("does not flash as finished between two steps of a package that is still being processed", () => {
    for (const status of ["extracting", "integrity_check"] as const) {
      expect(statusCell(render(packageCard(pkg({ status }), [finishedPart])))).toMatchObject({ label: "Nachbearbeitung", tone: "active" });
      expect(statusCell(render(packageCard(pkg({ status }), [finishedPart]), "en")).label).toBe("Post-processing");
    }
    expect(statusCell(render(packageCard(pkg({ status: "extracting" }), [finishedPart, typed({ phase: "extract_queued" })]))).label).toBe("Entpacken wartet");
    expect(statusCell(render(packageCard(pkg({ status: "extracting" }), [finishedPart, typed({ phase: "extract_error", reason: "crc_error" })]))).label).toBe("CRC-Fehler");
    expect(statusCell(render(packageCard(pkg({ status: "completed" }), [finishedPart]))).label).toBe("Fertig (1/1)");
  });

  it("never shows a bare archive name as the status", () => {
    const card = packageCard(pkg({ status: "extracting", postProcessLabel: "C:\\Downloads\\release.part1.rar" }), [typed({ phase: "extract_queued" })]);
    const cell = statusCell(render(card));
    expect(cell.label).toBe("Entpacken wartet");
    expect(cell.title).toContain("Aktiv: release.part1.rar");
  });
});

describe("package progress bar", () => {
  const phases: ItemStatusInfo[] = [
    { phase: "extract_queued" },
    { phase: "extract_preparing" },
    { phase: "extract_password", attempt: 2, maxAttempts: 10, name: "a.rar" },
    { phase: "extracting", percent: 5, name: "a.rar" },
    { phase: "extracting", percent: 98, name: "a.rar" },
    { phase: "extract_retry", name: "a.rar" },
    { phase: "extracting", percent: 5, current: 1, total: 8, nestedPercent: 40, name: "a.rar" },
    { phase: "extract_repair", name: "a.rar" },
    { phase: "extract_finalize", name: "a.rar" },
    { phase: "extract_publish", name: "a.rar" },
    { phase: "extracted", durationMs: 9000 }
  ];

  it("never falls when the phase of an item changes, in any package state", () => {
    for (const status of ["extracting", "downloading", "queued", "completed"] as const) {
      let previous = 0;
      phases.forEach((info, index) => {
        const percent = Math.min(100, index * 10);
        const items = [typed({ phase: "extracted" }, { id: "first" }), typed(info, { id: "second" })];
        const html = render(packageCard(pkg({ status, extractProgress: { percent, completed: 1, active: 1, total: 2 } }), items));
        expect(progressValue(html)).toBeGreaterThanOrEqual(previous);
        previous = progressValue(html);
      });
      expect(previous).toBe(100);
    }
  });

  it("shows the pure download share while no archive is known", () => {
    const loading = typed({ phase: "downloading" }, { status: "downloading", downloadedBytes: 40, progressPercent: 40 });
    expect(progressValue(render(packageCard(pkg(), [loading, typed({ phase: "extract_queued" }, { id: "second" })])))).toBe(70);
  });
});

describe("live title on hover", () => {
  let dom: { window: Window & typeof globalThis & { close: () => void } };
  let root: Root;
  let host: HTMLDivElement;
  const { JSDOM } = createRequire(import.meta.url)("../.diagnostics/ui-tests/node_modules/jsdom/lib/api.js");

  beforeEach(() => {
    dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
    for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node"] as const) vi.stubGlobal(key, dom.window[key]);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers({ now, toFake: ["Date"] });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const show = async (element: ReactElement, language: AppLanguage = "de"): Promise<void> => {
    await act(async () => root.render(<StatusLanguageProvider value={language}>{element}</StatusLanguageProvider>));
  };
  const cell = (selector: string): HTMLElement => host.querySelector<HTMLElement>(selector)!;
  const pointer = async (element: HTMLElement, entering: boolean): Promise<void> => {
    await act(async () => { element.dispatchEvent(new dom.window.MouseEvent(entering ? "pointerover" : "pointerout", { bubbles: true, relatedTarget: null })); });
  };
  const extracting = (percent: number): DownloadItem => typed({ phase: "extracting", percent, name: "show.part1.rar", since: now - 90_000 });

  it("writes percent and runtime once on pointer enter and holds them until the pointer leaves", async () => {
    await show(itemRow(extracting(42)));
    const status = cell(".downloads-status-cell");
    expect(status.title).toBe("Entpacken läuft\nshow.part1.rar");
    await pointer(status, true);
    const held = "Entpacken: 42%\nshow.part1.rar\nLaufzeit: 90 s";
    expect(status.title).toBe(held);
    vi.setSystemTime(now + 5000);
    await show(itemRow(extracting(43)));
    expect(cell(".downloads-status-full").textContent).toBe("Entpacken - 43%");
    expect(cell(".downloads-status-cell")).toBe(status);
    expect(status.title).toBe(held);
    await pointer(status, false);
    expect(status.title).toBe("Entpacken läuft\nshow.part1.rar");
    await show(itemRow(extracting(44)));
    expect(status.title).toBe("Entpacken läuft\nshow.part1.rar");
    await pointer(status, true);
    expect(status.title).toBe("Entpacken: 44%\nshow.part1.rar\nLaufzeit: 95 s");
  });

  it("does not write any title or accessible name while the percentage moves without a pointer", async () => {
    await show(itemRow(extracting(42)));
    const status = cell(".downloads-status-cell");
    const written: string[] = [];
    const setAttribute = status.setAttribute.bind(status);
    status.setAttribute = (name: string, value: string) => { written.push(name); setAttribute(name, value); };
    for (const percent of [43, 44, 45]) await show(itemRow(extracting(percent)));
    expect(cell(".downloads-status-full").textContent).toBe("Entpacken - 45%");
    expect(written).toEqual([]);
  });

  it("never keeps the title of another package when the pinned header moves on under the pointer", async () => {
    const other = withActivity(
      { phase: "extracting", percent: 7, completed: 0, active: 1, total: 3, names: ["other.rar"] },
      { id: "package-2", name: "Other", status: "extracting", extractProgress: { percent: 7, completed: 0, active: 1, total: 3 } }
    );
    await show(packageCard(pkg({ status: "completed" }), [typed({ phase: "extracted" })]));
    await pointer(cell(".downloads-status-cell"), true);
    await pointer(cell(".downloads-progress-cell"), true);
    expect(cell(".downloads-progress-cell").title).toBe("Download: 100%");
    await show(packageCard(other, [extracting(7)]));
    expect(cell(".downloads-status-cell").title).toBe("Dateien: 1/1\nEntpacken läuft\nAktiv: other.rar");
    expect(cell(".downloads-progress-cell").hasAttribute("title")).toBe(false);
    await pointer(cell(".downloads-progress-cell"), true);
    expect(cell(".downloads-progress-cell").title).toBe("Download: 100% · Entpacken: 7% (0/3 Archive)");
  });

  it("breaks the package progress down on pointer enter", async () => {
    const entry = (percent: number): PackageEntry => withActivity(
      { phase: "extracting", percent, completed: 5, active: 1, total: 10, names: ["e06.rar"] },
      { status: "extracting", extractProgress: { percent, completed: 5, active: 1, total: 10 } }
    );
    await show(packageCard(entry(59), [extracting(59)]));
    const bar = cell(".downloads-progress-cell");
    expect(bar.hasAttribute("title")).toBe(false);
    expect(bar.querySelector("[role=progressbar]")!.getAttribute("aria-valuenow")).toBe("79");
    await pointer(bar, true);
    expect(bar.title).toBe("Download: 100% · Entpacken: 59% (5/10 Archive)");
    await show(packageCard(entry(60), [extracting(60)]));
    expect(bar.title).toBe("Download: 100% · Entpacken: 59% (5/10 Archive)");
    await pointer(bar, false);
    expect(bar.hasAttribute("title")).toBe(false);

    const status = cell(".downloads-status-cell");
    expect(status.title).toBe("Dateien: 1/1\nEntpacken läuft\nAktiv: e06.rar");
    await pointer(status, true);
    expect(status.title).toBe("Dateien: 1/1\nDownload: 100% · Entpacken: 60% (5/10 Archive)\nEntpacken: 60% (5 von 10 Archiven fertig, 1 aktiv)\nAktiv: e06.rar");
    await pointer(status, false);
    await show(packageCard(entry(60), [extracting(60)]), "en");
    expect(status.title).toBe("Files: 1/1\nExtracting\nActive: e06.rar");
  });
});

describe("row comparison", () => {
  const base = typed({ phase: "extracting", percent: 42, name: "a.rar" });
  const itemProps = (entry: DownloadItem): ItemRowProps => ({ actions, columnOrder: itemColumns, gridTemplate: "", item: entry, selected: false });
  const packageProps = (entry: PackageEntry, items: DownloadItem[] = [base]): PackageCardProps => ({
    actions, columnOrder: packageColumns, editing: false, editingName: "", gridTemplate: "", packageSpeedBps: 0,
    row: { package: entry, items, allItems: items, collapsed: false }, selectedIds: noSelection, selectedVersion: 0
  });

  it("skips item rows when only the time stamp or the object identity changed", () => {
    expect(areItemRowPropsEqual(itemProps(base), itemProps({ ...structuredClone(base), updatedAt: now + 5000 }))).toBe(true);
    expect(areItemRowPropsEqual(itemProps(base), itemProps({ ...base, statusInfo: { ...base.statusInfo!, since: now } }))).toBe(false);
    expect(areItemRowPropsEqual(itemProps(base), itemProps(typed({ phase: "extracting", percent: 43, name: "a.rar" })))).toBe(false);
  });

  it("compares the typed activity and extraction progress of packages instead of the time stamp", () => {
    const entry = withActivity({ phase: "extracting", percent: 42, completed: 1, active: 1, total: 3, names: ["a.rar"] }, { extractProgress: { percent: 42, completed: 1, active: 1, total: 3 } });
    expect(arePackageCardPropsEqual(packageProps(entry), packageProps({ ...structuredClone(entry), updatedAt: now + 5000 }))).toBe(true);
    expect(arePackageCardPropsEqual(packageProps(entry), packageProps({ ...entry, extractProgress: { percent: 43, completed: 1, active: 1, total: 3 } }))).toBe(false);
    expect(arePackageCardPropsEqual(packageProps(entry), packageProps({ ...entry, postProcess: { ...entry.postProcess!, names: ["b.rar"] } }))).toBe(false);
  });
});

describe("visibility and sidebar categories by phase", () => {
  const model = (entry: PackageEntry, items: DownloadItem[], overrides: Partial<DownloadsModelInput> = {}) => buildDownloadsViewModel({
    packageOrder: [entry.id],
    packages: { [entry.id]: { ...entry, itemIds: items.map((value) => value.id) } },
    items: Object.fromEntries(items.map((value) => [value.id, value])),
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
  });

  it("keeps a row visible while its files are still being moved", () => {
    const moving = typed({ phase: "extract_publish", name: "a.rar" }, { id: "moving" });
    const legacy = item({ id: "legacy", fullStatus: "Entpackte Dateien verschieben · b.rar · 12s" });
    const done = typed({ phase: "extracted", durationMs: 1000 }, { id: "done" });
    const result = model(pkg({ status: "extracting" }), [moving, legacy, done]);
    expect(result.packageRows[0].items.map((entry) => entry.id)).toEqual(["moving", "legacy"]);
    expect(result.counts).toMatchObject({ all: 2, active: 2, completed: 0 });
  });

  it.each<[ItemStatusInfo, "active" | "completed" | "failed"]>([
    [{ phase: "extracting", percent: 50 }, "active"],
    [{ phase: "extract_queued" }, "active"],
    [{ phase: "extract_parts", current: 1, total: 2 }, "active"],
    [{ phase: "extract_disk" }, "active"],
    [{ phase: "extract_paused" }, "active"],
    [{ phase: "finished", bytes: 100 }, "completed"],
    [{ phase: "extract_part_missing" }, "completed"],
    [{ phase: "extract_error", reason: "crc_error" }, "failed"]
  ])("counts %o as %s in a package that still downloads", (info, category) => {
    const entry = typed(info);
    const counts = model(pkg(), [entry]).counts;
    expect(counts).toEqual({ all: 1, active: 0, queued: 0, paused: 0, completed: 0, failed: 0, [category]: 1 });
    expect(isDownloadItemError(entry)).toBe(category === "failed");
  });

  it("keeps the package row while the package is still being processed between two steps", () => {
    const items = [typed({ phase: "extracted" }, { id: "one" }), typed({ phase: "extracted" }, { id: "two" })];
    const between = model(pkg({ status: "extracting" }), items);
    expect(between.packageRows.map((row) => [row.package.id, row.items.length])).toEqual([["package-1", 0]]);
    expect(between.counts).toMatchObject({ active: 2, completed: 0 });
    expect(model(pkg({ status: "completed" }), items).packageRows).toEqual([]);
  });

  it("finds a row by the status that is shown for it in either language", () => {
    const waiting = typed({ phase: "waiting_disk_io" }, { id: "busy", status: "downloading" });
    const loading = typed({ phase: "downloading" }, { id: "loading", status: "downloading" });
    const found = (query: string): string[] => model(pkg(), [waiting, loading], { query }).packageRows.flatMap((row) => row.items.map((entry) => entry.id));
    expect(found("festplatte belegt")).toEqual(["busy"]);
    expect(found("disk busy")).toEqual(["busy"]);
    expect(found("Downloading")).toContain("loading");
    expect(found("nirgends")).toEqual([]);
  });

  it("keeps extracted rows hidden and only the package row visible until the post-processing ends", () => {
    const items = [typed({ phase: "extracted" }, { id: "one" }), typed({ phase: "extracted" }, { id: "two" })];
    const processing = withActivity({ phase: "audio", current: 1, currentTotal: 2 }, { status: "completed" });
    const packages = model(processing, items);
    expect(packages.packageRows.map((row) => [row.package.id, row.items.length, row.allItems.length])).toEqual([["package-1", 0, 2]]);
    expect(packages.visibleRowIds).toEqual(["package-1"]);
    expect(packages.presentationEmpty).toBe(false);
    expect(model(processing, items, { displayMode: "files" })).toMatchObject({ fileRows: [], presentationEmpty: true });
    expect(model(processing, items, { hideExtractedItems: false }).visibleRowIds).toEqual(["package-1", "one", "two"]);
    const html = render(packageCard(packages.packageRows[0].package, [], { row: packages.packageRows[0], columnOrder: ["hoster", "account", "status"] }));
    expect(html).toContain("title=\"RapidGator\"");
    expect(html).toContain("Real-Debrid");
    expect(statusCell(html).label).toBe("Tonspur (1/2)");
  });
});
