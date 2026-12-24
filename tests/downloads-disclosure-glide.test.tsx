import { createRequire } from "node:module";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDownloadsViewModel } from "../src/renderer/views/downloads/downloads-model";
import type { DownloadsViewActions, DownloadsViewModel } from "../src/renderer/views/downloads/DownloadsView";
import type { DownloadItem, PackageEntry } from "../src/shared/types";

const now = 1_795_000_000_000;
const actions = new Proxy({}, { get: () => () => undefined }) as DownloadsViewActions;
const { JSDOM } = createRequire(import.meta.url)("../.diagnostics/ui-tests/node_modules/jsdom/lib/api.js");

function queue(itemCount: number): { packages: Record<string, PackageEntry>; items: Record<string, DownloadItem>; order: string[] } {
  const packages: Record<string, PackageEntry> = {};
  const items: Record<string, DownloadItem> = {};
  for (const [id, count] of [["first", itemCount], ["second", 2]] as const) {
    const itemIds = Array.from({ length: count }, (_, index) => `${id}-${index}`);
    packages[id] = { id, name: id, outputDir: "", extractDir: "", status: "queued", itemIds, cancelled: false, enabled: true, createdAt: now, updatedAt: now } as PackageEntry;
    for (const itemId of itemIds) {
      items[itemId] = {
        id: itemId, packageId: id, url: "https://rapidgator.net/file/a", provider: null, status: "queued", retries: 0, speedBps: 0, downloadedBytes: 0,
        totalBytes: 100, progressPercent: 0, fileName: `${itemId}.rar`, targetPath: "", resumable: true, attempts: 0, lastError: "", fullStatus: "Wartet", createdAt: now, updatedAt: now
      };
    }
  }
  return { packages, items, order: ["first", "second"] };
}

describe("package disclosure motion", () => {
  let dom: { window: Window & typeof globalThis & { close: () => void } };
  let root: Root;
  let host: HTMLDivElement;
  let act: typeof import("react").act;
  let DownloadsContent: typeof import("../src/renderer/views/downloads/DownloadsView").DownloadsContent;

  beforeEach(async () => {
    dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
    for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver"] as const) vi.stubGlobal(key, dom.window[key]);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.resetModules();
    ({ act } = await import("react"));
    ({ DownloadsContent } = await import("../src/renderer/views/downloads/DownloadsView"));
    const { createRoot } = await import("react-dom/client");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    vi.unstubAllGlobals();
  });

  async function show(source: ReturnType<typeof queue>, collapsedPackageIds: string[], disclosureRevision: number, animationsEnabled = true): Promise<void> {
    const model = {
      ...buildDownloadsViewModel({
        packageOrder: source.order, packages: source.packages, items: source.items, displayMode: "packages", filter: "all", providerFilter: "all", query: "",
        collapsedPackageIds, selectedIds: [], hideExtractedItems: false, showAllPackages: true, renderLimit: 500
      }),
      running: true, paused: false, packageSpeedBps: {}, editingPackageId: null, editingName: "", columnOrder: ["name", "status"], gridTemplate: "", animationsEnabled, disclosureRevision
    } as unknown as DownloadsViewModel;
    await act(async () => root.render(<DownloadsContent actions={actions} model={model} />));
  }

  const body = (): HTMLElement => host.querySelector<HTMLElement>(".downloads-table-body")!;

  async function recordToggle(run: () => Promise<void>): Promise<MutationRecord[]> {
    const records: MutationRecord[] = [];
    const observer = new MutationObserver((delivered) => { records.push(...delivered); });
    observer.observe(body(), { attributes: true, attributeOldValue: true, childList: true, subtree: true });
    await run();
    records.push(...observer.takeRecords());
    observer.disconnect();
    return records;
  }

  it.each([[[], ["first"]], [["first"], []]])("switches the glide on in the same commit that moves the rows (%j to %j)", async (before, after) => {
    const source = queue(3);
    await show(source, before, 0);
    expect(body().className).not.toContain("is-disclosure-transitioning");
    const records = await recordToggle(() => show(source, after, 1));
    const switchedOn = records.findIndex((record) => record.type === "attributes" && record.target === body() && record.attributeName === "class");
    const groupAdded = records.findIndex((record) => [...record.addedNodes].some((node) => (node as HTMLElement).textContent?.includes("first-0.rar") && (node as HTMLElement).textContent?.includes("first-2.rar")));
    expect(switchedOn).toBeGreaterThanOrEqual(0);
    expect(groupAdded).toBeGreaterThan(switchedOn);
    expect(body().className).toContain("is-disclosure-transitioning");
  });

  it("never leaves the glide switched on when nothing is animated", async () => {
    const large = queue(80);
    await show(large, [], 0);
    await show(large, ["first"], 1);
    expect(body().className).not.toContain("is-disclosure-transitioning");
    const empty = queue(0);
    await show(empty, [], 2);
    await show(empty, ["first"], 3);
    expect(body().className).not.toContain("is-disclosure-transitioning");
    const disabled = queue(3);
    await show(disabled, [], 4, false);
    await show(disabled, ["first"], 5, false);
    expect(body().className).not.toContain("is-disclosure-transitioning");
  });
});
