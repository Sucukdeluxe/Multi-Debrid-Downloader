import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { App } from "../src/renderer/App";
import { createVisualFixture } from "./visual/fixtures";
import { createVisualElectronApi } from "./visual/mock-electron-api";
import type { HistoryEntry } from "../src/shared/types";

const { JSDOM } = createRequire(import.meta.url)("../.diagnostics/ui-tests/node_modules/jsdom/lib/api.js");
let dom: any;
let root: Root;
let host: HTMLDivElement;
let resolveHistory: (entries: HistoryEntry[]) => void;
let rejectHistory: (error: Error) => void;
let emitHistory: (entry: HistoryEntry) => void;
let api: ReturnType<typeof createVisualElectronApi>;
let entries: HistoryEntry[];

async function flush(): Promise<void> {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
}

async function click(text: string, selector = "button"): Promise<void> {
  const button = [...host.querySelectorAll<HTMLButtonElement>(selector.replace(".md-shell-nav ", ".md-shell-navigation "))].find((el) => el.textContent?.trim() === text || el.getAttribute("aria-label") === text);
  expect(button, text).toBeTruthy();
  await act(async () => button!.click());
}

beforeEach(async () => {
  dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "NodeFilter", "MutationObserver", "localStorage", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
    vi.stubGlobal(key, (dom.window as any)[key]);
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  dom.window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} });
  dom.window.HTMLCanvasElement.prototype.getContext = () => null;
  dom.window.Element.prototype.animate = () => ({ cancel() {}, onfinish: null } as unknown as Animation);
  const fixture = createVisualFixture("dense");
  fixture.snapshot.settings.autoUpdateCheck = false;
  fixture.snapshot.settings.animatePackageDisclosure = false;
  api = createVisualElectronApi(fixture);
  entries = await api.getHistory();
  api.getHistory = vi.fn(() => new Promise<HistoryEntry[]>((resolve, reject) => { resolveHistory = resolve; rejectHistory = reject; }));
  api.onHistoryEntryAdded = vi.fn((listener) => { emitHistory = listener; return () => {}; });
  dom.window.rd = api;
  host = dom.window.document.createElement("div");
  dom.window.document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(App)));
});

afterEach(async () => {
  await act(async () => root?.unmount());
  dom?.window.close();
  vi.unstubAllGlobals();
});

describe("persistent App history", () => {
  it("loads once, shows unknown counters initially and keeps rows and page across tab switches", async () => {
    expect(api.getHistory).toHaveBeenCalledTimes(1);
    await click("Verlauf", ".md-shell-nav button");
    expect(host.querySelector(".history-sidebar")?.textContent).toContain("-");
    const many = Array.from({ length: 501 }, (_, i) => ({ ...entries[0], id: `entry-${i}`, name: `Archiv ${i}` }));
    await act(async () => resolveHistory(many));
    await flush();
    expect(host.querySelector(".history-sidebar")?.textContent).toContain("501");
    const calls = vi.mocked(api.getHistory).mock.calls.length;
    await click("Nächste Verlaufsseite");
    const pageText = host.querySelector('[data-visual-region="history-pagination"]')?.textContent;
    const row = host.querySelector(".history-table-body");
    for (let i = 0; i < 3; i++) {
      await click("Statistiken", ".md-shell-nav button");
      expect(host.querySelector(".history-persistent-panel")?.hasAttribute("hidden")).toBe(true);
      expect(host.querySelector(".md-shell-main:has(.history-persistent-panel:not([hidden])) > .md-shell-footer")).toBeNull();
      await click("Verlauf", ".md-shell-nav button");
      expect(host.querySelector(".history-table-body")).toBe(row);
      expect(host.querySelector('[data-visual-region="history-pagination"]')?.textContent).toBe(pageText);
      expect(host.querySelector(".history-sidebar")?.textContent).toContain("501");
    }
    expect(api.getHistory).toHaveBeenCalledTimes(calls);
  });

  it("merges entries arriving before load completion and while another tab is active", async () => {
    const early = { ...entries[0], id: "early", name: "Early completion" };
    await act(async () => emitHistory(early));
    await act(async () => resolveHistory(entries));
    const late = { ...entries[0], id: "late", name: "Late completion" };
    await act(async () => emitHistory(late));
    const calls = vi.mocked(api.getHistory).mock.calls.length;
    await click("Verlauf", ".md-shell-nav button");
    expect(host.querySelector(".history-table-body")?.textContent).toContain(early.name);
    expect(host.querySelector(".history-table-body")?.textContent).toContain(late.name);
    expect(api.getHistory).toHaveBeenCalledTimes(calls);
  });

  it("retries a failed initial load when opening history", async () => {
    await act(async () => rejectHistory(new Error("unavailable")));
    const calls = vi.mocked(api.getHistory).mock.calls.length;
    await click("Verlauf", ".md-shell-nav button");
    expect(api.getHistory).toHaveBeenCalledTimes(calls + 1);
    await act(async () => resolveHistory(entries));
    expect(host.querySelector(".history-table-body")?.textContent).toContain(entries[0].name);
  });

  it("keeps cached rows visible when retention refresh fails", async () => {
    await act(async () => resolveHistory(entries));
    await click("Verlauf", ".md-shell-nav button");
    await act(async () => { await api.updateSettings({ historyMaxEntries: 750 }); await new Promise(r => setTimeout(r, 900)); });
    expect(api.getHistory).toHaveBeenCalledTimes(2);
    expect(host.querySelector(".history-table-body")?.textContent).toContain(entries[0].name);
    expect(host.querySelector(".history-sidebar")?.textContent).not.toContain("-");
    await act(async () => rejectHistory(new Error("read failed")));
    expect(host.querySelector(".history-table-body")?.textContent).toContain(entries[0].name);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Verlauf konnte nicht geladen werden");
  });

  it("invalidates an older refresh when the history is cleared", async () => {
    await act(async () => resolveHistory(entries));
    await click("Verlauf", ".md-shell-nav button");
    await act(async () => { await api.updateSettings({ historyMaxEntries: 750 }); await new Promise(r => setTimeout(r, 900)); });
    expect(api.getHistory).toHaveBeenCalledTimes(2);
    const resolveStale = resolveHistory;
    api.clearHistory = vi.fn(async () => {});
    await click("Gesamtverlauf löschen");
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(el => el.textContent?.trim() === "Verlauf leeren");
    expect(confirm).toBeTruthy();
    await act(async () => confirm!.click());
    expect(api.clearHistory).toHaveBeenCalledOnce();
    await act(async () => resolveHistory([]));
    await act(async () => resolveStale(entries));
    expect(host.querySelector(".history-table-body")?.textContent).toContain("Noch kein Verlauf");
    expect(host.querySelector(".history-table-body")?.textContent).not.toContain(entries[0].name);
  });

  it("styles the real sidebar entries and service selects without replacing native controls", async () => {
    const css = readFileSync(new URL("../src/renderer/shell/shell.css", import.meta.url), "utf8");
    for (const [tab, entryClass] of [["Downloads", ".downloads-filter-group button"], ["Linksammler", ".collector-sidebar-filter"], ["Einstellungen", ".settings-sidebar-item"], ["Verlauf", ".history-filter"], ["Statistiken", ".statistics-range"]]) {
      await click(tab, ".md-shell-nav button");
      expect(host.querySelector(`.md-shell-sidebar-scroll ${entryClass}`), tab).toBeTruthy();
      expect(css).toContain(entryClass);
    }
    expect(css).toMatch(/border: 1px solid var\(--ui-border\)/);
    expect(css).toContain("background-position: right 14px center");
    const historyCss = readFileSync(new URL("../src/renderer/views/history/history.css", import.meta.url), "utf8");
    expect(historyCss).toMatch(/\.history-persistent-panel\s*\{[^}]*height: 100%;/s);
    expect(historyCss).not.toContain(".md-shell-main:has(.history-content)");
    await click("Downloads", ".md-shell-nav button");
    expect(host.querySelector(".downloads-provider-filter select")).toBeTruthy();
  });

  it("keeps collapsed packages collapsed across an app restart/update and deletes selected packages instantaneously in one batch", async () => {
    expect(host.querySelectorAll("[data-download-package-id]").length).toBeGreaterThan(1);
    expect(host.querySelectorAll(".downloads-item-row").length).toBeGreaterThan(0);

    await click("Alle ein-/ausklappen");
    expect(host.querySelectorAll(".downloads-item-row")).toHaveLength(0);

    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(createElement(App)));
    await flush();

    expect(host.querySelectorAll("[data-download-package-id]").length).toBeGreaterThan(1);
    expect(host.querySelectorAll(".downloads-item-row")).toHaveLength(0);

    const packageIds = [...host.querySelectorAll<HTMLElement>("[data-download-package-id]")]
      .map((el) => el.dataset.downloadPackageId!)
      .filter(Boolean);
    let resolveCancelBatch = (): void => {};
    api.cancelPackages = vi.fn(() => new Promise<void>((resolve) => {
      resolveCancelBatch = resolve;
    }));

    const selectAllCheckbox = host.querySelector<HTMLInputElement>('.downloads-table-header input[type="checkbox"]');
    expect(selectAllCheckbox).toBeTruthy();
    await act(async () => selectAllCheckbox!.click());

    await click("Entfernen", ".downloads-toolbar button");
    const confirmDelete = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
      .find((el) => el.textContent?.trim() === "Fortfahren");
    expect(confirmDelete).toBeTruthy();
    await act(async () => confirmDelete!.click());

    expect(host.querySelectorAll("[data-download-package-id]")).toHaveLength(0);
    expect(api.cancelPackages).toHaveBeenCalledTimes(1);
    expect(api.cancelPackages).toHaveBeenCalledWith(packageIds);
    resolveCancelBatch();
  });
});
