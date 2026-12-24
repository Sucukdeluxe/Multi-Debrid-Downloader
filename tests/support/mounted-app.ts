import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { vi } from "vitest";
import type { DownloadItem, PackageEntry, UiSnapshot } from "../../src/shared/types";
import { createVisualFixture, type VisualFixture } from "../visual/fixtures";
import { createVisualElectronApi } from "../visual/mock-electron-api";

const jsdomEntry = fileURLToPath(new URL("../../.diagnostics/ui-tests/node_modules/jsdom/lib/api.js", import.meta.url));
const STUBBED_GLOBALS = ["window", "document", "navigator", "HTMLElement", "Element", "Node", "NodeFilter", "MutationObserver", "localStorage", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"];

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

export const COLLAPSED_PACKAGES_KEY = "mdd:downloads:collapsed-packages";
export const mountedAppAvailable = existsSync(jsdomEntry);

export interface DownloadRowRecorder {
  commits: string[];
  mountedRowIds: Set<string>;
  sawLeavingGroup: boolean;
  onCommit: ((rows: string) => void) | null;
  stop: () => void;
}

export interface MountedApp {
  host: HTMLDivElement;
  api: ReturnType<typeof createVisualElectronApi>;
  state: UiSnapshot;
  push: (change: (state: UiSnapshot) => void) => void;
  button: (text: string) => HTMLButtonElement;
  openView: (label: string) => void;
  recordRows: () => DownloadRowRecorder;
  rows: () => string;
  storedCollapsedPackages: () => Record<string, boolean>;
  dispose: () => void;
}

export interface MountOptions {
  collapsedPackages?: Record<string, boolean>;
  prepareApi?: (api: ReturnType<typeof createVisualElectronApi>, fixture: VisualFixture) => void;
}

export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitUntil(condition: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await wait(5);
  }
}

export function createPackage(id: string, itemCount: number, change: Partial<DownloadItem> = {}): { pkg: PackageEntry; items: DownloadItem[] } {
  const items = Array.from({ length: itemCount }, (_, index): DownloadItem => ({
    id: `${id}-${index + 1}`,
    packageId: id,
    url: `https://rapidgator.net/file/${id}-${index + 1}`,
    provider: "realdebrid",
    providerLabel: "Real-Debrid",
    status: "queued",
    retries: 0,
    speedBps: 0,
    downloadedBytes: 0,
    totalBytes: 1000,
    progressPercent: 0,
    fileName: `${id}.part${index + 1}.rar`,
    targetPath: "",
    resumable: true,
    attempts: 0,
    lastError: "",
    fullStatus: "Wartet",
    createdAt: 1,
    updatedAt: 1,
    ...change
  }));
  return {
    pkg: {
      id,
      name: id,
      outputDir: "",
      extractDir: "",
      status: items.every((item) => item.status === "completed") ? "completed" : "queued",
      itemIds: items.map((item) => item.id),
      cancelled: false,
      enabled: true,
      priority: "normal",
      createdAt: 1,
      updatedAt: 1
    },
    items
  };
}

export function addPackage(state: UiSnapshot, id: string, itemCount: number, change: Partial<DownloadItem> = {}): void {
  const { pkg, items } = createPackage(id, itemCount, change);
  state.session.packages[id] = pkg;
  for (const item of items) state.session.items[item.id] = item;
  state.session.packageOrder = [...state.session.packageOrder, id];
}

export function removePackage(state: UiSnapshot, id: string): void {
  for (const itemId of state.session.packages[id].itemIds) delete state.session.items[itemId];
  delete state.session.packages[id];
  state.session.packageOrder = state.session.packageOrder.filter((entry) => entry !== id);
}

export function clearQueue(state: UiSnapshot): void {
  state.session.packages = {};
  state.session.items = {};
  state.session.packageOrder = [];
}

function describeRows(host: HTMLElement): string {
  const body = host.querySelector(".downloads-table-body");
  if (!body) return "(no table)";
  return [...body.querySelectorAll<HTMLElement>(".downloads-virtual-row[data-download-row-id]")].map((row) => {
    const id = row.dataset.downloadRowId ?? "";
    const toggle = row.querySelector(".downloads-collapse-button");
    return toggle ? `${id}[${toggle.getAttribute("aria-expanded") === "true" ? "e" : "c"}]` : id;
  }).join(" ");
}

export interface TestDom {
  window: any;
  host: HTMLDivElement;
  createRoot: typeof import("react-dom/client").createRoot;
  close: () => void;
}

export async function openTestDom(): Promise<TestDom> {
  const { JSDOM } = createRequire(import.meta.url)(jsdomEntry);
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
  for (const key of STUBBED_GLOBALS) vi.stubGlobal(key, dom.window[key]);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  dom.window.HTMLCanvasElement.prototype.getContext = () => null;
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.Element.prototype.animate = () => ({ cancel() {}, finish() {}, addEventListener() {}, removeEventListener() {}, finished: Promise.resolve(), onfinish: null });
  const host = dom.window.document.createElement("div") as HTMLDivElement;
  dom.window.document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  return {
    window: dom.window,
    host,
    createRoot,
    close: () => {
      dom.window.close();
      vi.unstubAllGlobals();
    }
  };
}

export async function mountApp(prepare: (fixture: VisualFixture) => void, options: MountOptions = {}): Promise<MountedApp> {
  const { window: domWindow, host, createRoot, close } = await openTestDom();
  const fixture = createVisualFixture("dense");
  fixture.snapshot.settings.autoUpdateCheck = false;
  prepare(fixture);
  const state = structuredClone(fixture.snapshot);
  const api = createVisualElectronApi(fixture);
  const listeners = new Set<(value: UiSnapshot) => void>();
  const subscribe = api.onStateUpdate;
  api.onStateUpdate = (callback) => {
    listeners.add(callback);
    const unsubscribe = subscribe(callback);
    return () => {
      listeners.delete(callback);
      unsubscribe();
    };
  };
  options.prepareApi?.(api, fixture);
  domWindow.rd = api;
  if (options.collapsedPackages) domWindow.localStorage.setItem(COLLAPSED_PACKAGES_KEY, JSON.stringify(options.collapsedPackages));
  const [{ createElement }, { App }] = await Promise.all([import("react"), import("../../src/renderer/App")]);
  if (window !== domWindow) throw new Error("The test ended before the app was mounted");
  const root = createRoot(host);
  root.render(createElement(App));
  await waitUntil(() => host.querySelector(".downloads-table-body") !== null, "the downloads table");
  await wait(20);

  const button = (text: string): HTMLButtonElement => {
    const match = [...host.querySelectorAll<HTMLButtonElement>("button")].find((entry) => entry.textContent?.trim() === text || entry.getAttribute("aria-label") === text);
    if (!match) throw new Error(`Button not found: ${text}`);
    return match;
  };

  return {
    host,
    api,
    state,
    push: (change) => {
      change(state);
      for (const listener of listeners) listener(structuredClone(state));
    },
    button,
    openView: (label) => {
      const tab = [...host.querySelectorAll<HTMLButtonElement>(".md-shell-navigation button")].find((entry) => entry.textContent?.trim() === label);
      if (!tab) throw new Error(`View not found: ${label}`);
      tab.click();
    },
    recordRows: () => {
      const recorder: DownloadRowRecorder = { commits: [], mountedRowIds: new Set(), sawLeavingGroup: false, onCommit: null, stop: () => {} };
      const observer = new domWindow.MutationObserver((records: MutationRecord[]) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node.nodeType !== 1) continue;
            const element = node as HTMLElement;
            for (const candidate of [element, ...element.querySelectorAll<HTMLElement>("[data-download-row-id]")]) {
              if (candidate.dataset.downloadRowId) recorder.mountedRowIds.add(candidate.dataset.downloadRowId);
            }
            if (element.classList.contains("is-leaving") || element.querySelector(".is-leaving")) recorder.sawLeavingGroup = true;
          }
        }
        if (host.querySelector(".is-leaving")) recorder.sawLeavingGroup = true;
        const rows = describeRows(host);
        if (recorder.commits.at(-1) === rows) return;
        recorder.commits.push(rows);
        recorder.onCommit?.(rows);
      });
      observer.observe(host, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "aria-expanded"] });
      recorder.stop = () => observer.disconnect();
      return recorder;
    },
    rows: () => describeRows(host),
    storedCollapsedPackages: () => JSON.parse(domWindow.localStorage.getItem(COLLAPSED_PACKAGES_KEY) ?? "{}"),
    dispose: () => {
      root.unmount();
      close();
    }
  };
}
