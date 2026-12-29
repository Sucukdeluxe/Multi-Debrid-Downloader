import { createRoot } from "react-dom/client";
import { App } from "../../src/renderer/App";
import { itemStatusText, packageActivityText } from "../../src/shared/status-format";
import type { ItemStatusInfo, PackageActivity, PackageExtractProgress } from "../../src/shared/status-model";
import type { DownloadItem, DownloadStatus, PackageEntry, UiSnapshot } from "../../src/shared/types";
import "../../src/renderer/theme.css";
import "../../src/renderer/styles.css";
import { createVisualFixture } from "./fixtures";
import { createVisualElectronApi } from "./mock-electron-api";

const search = new URLSearchParams(window.location.search);
const fixture = createVisualFixture("dense");
const session = fixture.snapshot.session;
const templatePackage = structuredClone(session.packages[session.packageOrder[0]]);
const templateItem = structuredClone(session.items[templatePackage.itemIds[0]]);
session.packages = {};
session.items = {};
session.packageOrder = [];
session.running = true;
session.paused = false;
Object.assign(fixture.snapshot.settings, {
  language: search.get("lang") === "en" ? "en" : "de",
  themePreference: search.get("theme") === "light" ? "light" : "dark",
  theme: search.get("theme") === "light" ? "light" : "dark",
  collapseNewPackages: search.get("collapse") === "1",
  hideExtractedItems: search.get("hide") === "1",
  autoExtract: true
});

const listeners = new Set<(snapshot: UiSnapshot) => void>();
const api = createVisualElectronApi(fixture);
api.onStateUpdate = (callback) => {
  listeners.add(callback);
  return () => listeners.delete(callback);
};

let revision = 1;
const GB = 1024 ** 3;

function push(): void {
  revision += 1;
  const snapshot = structuredClone(fixture.snapshot);
  for (const listener of listeners) listener(snapshot);
}

function addPackage(id: string, name: string): PackageEntry {
  const entry = { ...structuredClone(templatePackage), id, name, itemIds: [], status: "downloading", postProcessLabel: undefined, postProcess: undefined, extractProgress: undefined, audioStripSummary: undefined, enabled: true, cancelled: false } as PackageEntry;
  session.packages[id] = entry;
  session.packageOrder = [...session.packageOrder, id];
  return entry;
}

function addItem(packageId: string, id: string, fileName: string, size: number): DownloadItem {
  const item = { ...structuredClone(templateItem), id, packageId, fileName, status: "queued", downloadedBytes: 0, totalBytes: size, progressPercent: 0, speedBps: 0, retries: 0, lastError: "", fullStatus: "Wartet", statusInfo: undefined, onlineStatus: "online" } as DownloadItem;
  session.items[id] = item;
  session.packages[packageId].itemIds = [...session.packages[packageId].itemIds, id];
  return item;
}

function setItem(id: string, status: DownloadStatus, info: ItemStatusInfo, percent?: number): void {
  const item = session.items[id];
  const progressPercent = percent ?? (status === "completed" ? 100 : item.progressPercent);
  session.items[id] = { ...item, status, statusInfo: info, fullStatus: itemStatusText(info), progressPercent, downloadedBytes: Math.floor((item.totalBytes ?? 0) * progressPercent / 100), updatedAt: item.updatedAt + 1 };
}

function setPackage(id: string, status: DownloadStatus, activity?: PackageActivity, extractProgress?: PackageExtractProgress): void {
  const entry = session.packages[id];
  session.packages[id] = { ...entry, status, postProcess: activity, postProcessLabel: activity ? packageActivityText(activity) : undefined, extractProgress: extractProgress ?? entry.extractProgress, updatedAt: entry.updatedAt + 1 };
}

function removeItem(id: string): void {
  const packageId = session.items[id].packageId;
  session.packages[packageId] = { ...session.packages[packageId], itemIds: session.packages[packageId].itemIds.filter((value) => value !== id) };
  delete session.items[id];
}

const sim = { fixture, session, push, addPackage, addItem, setItem, setPackage, removeItem, GB };
declare global {
  interface Window {
    sim: typeof sim;
  }
}
window.sim = sim;
window.rd = api;
createRoot(document.getElementById("root") as HTMLElement).render(<App />);
