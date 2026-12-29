import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HistoryViewEntry } from "../src/renderer/views/history/history-model";
import { mountedAppAvailable, openTestDom, wait, waitUntil, type TestDom } from "./support/mounted-app";

const NOW = new Date(2026, 7, 10, 12, 0, 0, 0).getTime();
let dom: TestDom | null = null;
let unmount = (): void => {};

const entries = Array.from({ length: 240 }, (_, index): HistoryViewEntry => ({
  id: `entry-${index + 1}`,
  name: `Paket ${index + 1}`,
  totalBytes: 1,
  downloadedBytes: 1,
  fileCount: 1,
  provider: "realdebrid",
  completedAt: NOW - index * 1000,
  durationSeconds: 1,
  status: index % 2 === 0 ? "completed" : "deleted",
  outputDir: "C:\\Visual"
}));

async function openHistory() {
  dom = await openTestDom();
  const resizeCallbacks = new Set<() => void>();
  vi.stubGlobal("ResizeObserver", class {
    constructor(private readonly callback: () => void) {}
    observe() { resizeCallbacks.add(this.callback); }
    disconnect() { resizeCallbacks.delete(this.callback); }
  });
  const { HistoryContent } = await import("../src/renderer/views/history/HistoryView");
  const { buildHistoryViewModel } = await import("../src/renderer/views/history/history-model");
  const root = dom.createRoot(dom.host);
  const noop = (): void => {};
  const actions = new Proxy({}, { get: () => noop }) as any;
  const show = (filter: "all" | "completed", query: string): void => root.render(createElement(HistoryContent, {
    actions,
    model: buildHistoryViewModel(entries, filter, query, [], [], false, "", NOW)
  }));
  unmount = () => root.unmount();
  show("all", "");
  const { host, window } = dom;
  await waitUntil(() => host.querySelector(".history-table-body") !== null, "the history table");
  await wait(20);
  const body = host.querySelector<HTMLElement>(".history-table-body")!;
  const names = (): string[] => [...body.querySelectorAll<HTMLElement>("[data-history-row-id]")].map((row) => row.dataset.historyRowId!);
  const commits: string[][] = [];
  new window.MutationObserver(() => commits.push(names())).observe(body, { childList: true, subtree: true });
  return {
    body,
    host,
    resize: async () => {
      window.dispatchEvent(new window.Event("resize"));
      for (const callback of resizeCallbacks) callback();
      await wait(40);
    },
    show,
    names,
    commits,
    scrollTo: async (top: number) => {
      body.scrollTop = top;
      body.dispatchEvent(new window.Event("scroll"));
      await wait(40);
    },
    nextPage: () => host.querySelector<HTMLButtonElement>('button[aria-label="Nächste Verlaufsseite"]')!.click()
  };
}

afterEach(() => {
  unmount();
  dom?.close();
  dom = null;
});

describe.skipIf(!mountedAppAvailable)("visible rows of the mounted history", () => {
  it("never shows an empty table when a scrolled list changes to a shorter page", async () => {
    const history = await openHistory();
    await history.scrollTo(4000);
    expect(history.names()).toContain("entry-90");
    history.commits.length = 0;
    history.nextPage();
    await wait(40);
    history.nextPage();
    await wait(40);
    expect(history.commits.length).toBeGreaterThan(0);
    expect(history.commits.every((rows) => rows.length > 0)).toBe(true);
    expect(history.names().at(-1)).toBe("entry-240");
  });

  it.each([["filter", "completed", ""], ["search", "all", "paket"]] as const)("starts at the top after a new %s", async (_name, filter, query) => {
    const history = await openHistory();
    await history.scrollTo(4000);
    history.commits.length = 0;
    history.show(filter, query);
    await wait(40);
    expect(history.body.scrollTop).toBe(0);
    expect(history.names()[0]).toBe("entry-1");
    expect(history.commits.at(0)?.[0]).toBe("entry-1");
  });

  it("keeps the visible rows when the window is resized while the history is hidden", async () => {
    const history = await openHistory();
    await history.scrollTo(2000);
    const visible = history.names();
    expect(visible).toContain("entry-45");
    history.host.hidden = true;
    history.body.scrollTop = 0;
    await history.resize();
    history.host.hidden = false;
    history.body.scrollTop = 2000;
    await history.resize();
    expect(history.commits.every((rows) => rows.includes("entry-45"))).toBe(true);
    expect(history.names()).toEqual(visible);
  });

  it("keeps the position when only the entries change", async () => {
    const history = await openHistory();
    await history.scrollTo(2000);
    history.show("all", "");
    await wait(40);
    expect(history.body.scrollTop).toBe(2000);
  });
});
