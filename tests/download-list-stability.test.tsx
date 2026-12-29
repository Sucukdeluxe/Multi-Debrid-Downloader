import { afterEach, describe, expect, it } from "vitest";
import { itemStatusText, packageActivityText } from "../src/shared/status-format";
import type { ItemStatusInfo, PackageActivity } from "../src/shared/status-model";
import type { AppLanguage, DownloadStatus, UiSnapshot } from "../src/shared/types";
import { addPackage, clearQueue, mountApp, mountedAppAvailable, wait, waitUntil, type MountedApp } from "./support/mounted-app";

interface Frame {
  geometry: string;
  header: string;
  items: string;
  progress: number;
}

let app: MountedApp | null = null;

afterEach(() => {
  app?.dispose();
  app = null;
});

function readFrame(view: MountedApp): Frame {
  const cell = (row: Element | null | undefined, column: string): Element | null => row?.querySelector(`[data-download-column="${column}"]`) ?? null;
  const rows = [...view.host.querySelectorAll<HTMLElement>(".downloads-virtual-row[data-download-row-id]")];
  const packageRow = view.host.querySelector(".downloads-package-row");
  return {
    geometry: rows.map((row) => {
      const grid = row.querySelector<HTMLElement>("[style*=\"grid-template-columns\"]");
      return `${row.dataset.downloadRowId} ${row.style.top || row.style.transform} ${row.style.height} ${grid?.style.gridTemplateColumns}`;
    }).join("\n"),
    header: cell(packageRow, "status")?.textContent?.trim() ?? "",
    items: [...view.host.querySelectorAll(".downloads-item-row")].map((row) => cell(row, "status")?.textContent?.trim()).join("|"),
    progress: Number(cell(packageRow, "progress")?.querySelector("[role=\"progressbar\"]")?.getAttribute("aria-valuenow"))
  };
}

function record(view: MountedApp): { frames: Frame[]; stop: () => void } {
  const frames = [readFrame(view)];
  const observer = new (window as any).MutationObserver(() => frames.push(readFrame(view)));
  observer.observe(view.host, { subtree: true, childList: true, characterData: true, attributes: true });
  return { frames, stop: () => observer.disconnect() };
}

function phases(texts: string[]): string[] {
  return texts.map((text) => text.replace(/[\d.,]+/g, "#")).filter((text, index, list) => text !== list[index - 1]);
}

function setItems(state: UiSnapshot, status: DownloadStatus, info: ItemStatusInfo, percent: number): void {
  for (const id of state.session.packages.show.itemIds) {
    const item = state.session.items[id];
    state.session.items[id] = { ...item, status, statusInfo: info, fullStatus: itemStatusText(info), progressPercent: percent, downloadedBytes: percent * 10, updatedAt: item.updatedAt + 1 };
  }
}

function setPackage(state: UiSnapshot, status: DownloadStatus, activity?: PackageActivity, extractPercent?: number): void {
  const entry = state.session.packages.show;
  state.session.packages.show = {
    ...entry,
    status,
    postProcess: activity,
    postProcessLabel: activity ? packageActivityText(activity) : undefined,
    extractProgress: extractPercent === undefined ? entry.extractProgress : { percent: extractPercent, completed: extractPercent === 100 ? 1 : 0, active: extractPercent === 100 ? 0 : 1, total: 1 },
    updatedAt: entry.updatedAt + 1
  };
}

async function openPackage(language: AppLanguage, collapsed: boolean): Promise<MountedApp> {
  app = await mountApp(({ snapshot }) => {
    snapshot.settings.language = language;
    snapshot.settings.collapseNewPackages = true;
    snapshot.settings.hideExtractedItems = false;
    snapshot.settings.animatePackageDisclosure = false;
    clearQueue(snapshot);
    snapshot.session.running = true;
    addPackage(snapshot, "show", 2, { status: "downloading", statusInfo: { phase: "downloading", provider: "Real-Debrid" }, fullStatus: "Download läuft (Real-Debrid)", downloadedBytes: 500, progressPercent: 50 });
    Object.assign(snapshot.session.packages.show, { status: "downloading", extractProgress: { percent: 0, completed: 0, active: 0, total: 1 } });
  }, { collapsedPackages: { show: collapsed } });
  return app;
}

const LIFECYCLE: Array<(state: UiSnapshot) => void> = [
  (state) => setItems(state, "downloading", { phase: "downloading", provider: "Real-Debrid" }, 95),
  (state) => { setItems(state, "completed", { phase: "extract_queued" }, 100); setPackage(state, "queued"); },
  (state) => { setItems(state, "completed", { phase: "extract_preparing", reason: "open_archive" }, 100); setPackage(state, "extracting", { phase: "preparing", total: 1, completed: 0 }, 0); },
  (state) => { setItems(state, "completed", { phase: "extracting", percent: 10 }, 100); setPackage(state, "extracting", { phase: "extracting", percent: 10, completed: 0, active: 1, total: 1 }, 10); },
  (state) => { setItems(state, "completed", { phase: "extracting", percent: 80 }, 100); setPackage(state, "extracting", { phase: "extracting", percent: 80, completed: 0, active: 1, total: 1 }, 80); },
  (state) => { setItems(state, "completed", { phase: "extracted", durationMs: 4000 }, 100); setPackage(state, "extracting", undefined, 100); },
  (state) => setPackage(state, "completed", { phase: "rename" }),
  (state) => setPackage(state, "completed", { phase: "move" }),
  (state) => setPackage(state, "completed")
];

describe.skipIf(!mountedAppAvailable)("the download list stays still", () => {
  it.each<[AppLanguage, boolean]>([["de", true], ["de", false], ["en", false]])("from the download to the finished package (%s, collapsed: %s)", async (language, collapsed) => {
    const view = await openPackage(language, collapsed);
    const recording = record(view);
    for (const step of LIFECYCLE) {
      view.push(step);
      await wait(45);
    }
    recording.stop();
    const { frames } = recording;
    expect(new Set(frames.map((frame) => frame.geometry)).size).toBe(1);
    expect(frames[0].geometry).toContain("show");
    const headers = phases(frames.map((frame) => frame.header));
    expect(new Set(headers).size, headers.join(" > ")).toBe(headers.length);
    expect(headers.length).toBeGreaterThan(5);
    const items = phases(frames.map((frame) => frame.items));
    expect(new Set(items).size, items.join(" > ")).toBe(items.length);
    const bar = frames.map((frame) => frame.progress);
    expect(bar.filter((value, index) => index > 0 && value < bar[index - 1])).toEqual([]);
    expect(bar.at(-1)).toBe(100);
    expect(frames.every((frame) => frame.header !== "" && !frame.items.split("|").includes("undefined"))).toBe(true);
  });

  it("changes nothing when an update carries no news", async () => {
    const view = await openPackage("de", false);
    view.push(LIFECYCLE[3]);
    await wait(45);
    const recording = record(view);
    for (let index = 0; index < 5; index += 1) {
      view.push(() => {});
      await wait(30);
    }
    recording.stop();
    expect(recording.frames).toHaveLength(1);
  });

  it("keeps rows and columns in place when another package arrives", async () => {
    const view = await openPackage("de", false);
    const before = readFrame(view).geometry;
    const recording = record(view);
    view.push((state) => addPackage(state, "new", 3));
    await waitUntil(() => view.rows().includes("new"), "the new package");
    await wait(60);
    recording.stop();
    expect(recording.frames.every((frame) => frame.geometry.startsWith(before))).toBe(true);
    expect(view.rows()).toBe("show[e] show-1 show-2 new[c]");
  });

  it("gives the package row the same height and columns collapsed and expanded", async () => {
    const view = await openPackage("de", false);
    const packageLine = (): string => readFrame(view).geometry.split("\n")[0];
    const expanded = packageLine();
    view.button("show einklappen").click();
    await waitUntil(() => view.rows() === "show[c]", "the collapsed package");
    expect(packageLine()).toBe(expanded);
    view.button("show ausklappen").click();
    await waitUntil(() => view.rows() === "show[e] show-1 show-2", "the expanded package");
    expect(packageLine()).toBe(expanded);
  });
});
