import { afterEach, describe, expect, it } from "vitest";
import { createPackageToggleState } from "../src/renderer/package-toggle";
import type { UiSnapshot } from "../src/shared/types";
import { addPackage, clearQueue, mountApp, mountedAppAvailable, wait, waitUntil, type MountedApp } from "./support/mounted-app";
import { createVisualFixture } from "./visual/fixtures";

function snapshotWith(enabled: boolean): UiSnapshot {
  const { snapshot } = createVisualFixture("dense");
  clearQueue(snapshot);
  addPackage(snapshot, "pkg", 1);
  snapshot.session.packages.pkg.enabled = enabled;
  return snapshot;
}

describe("a package that was just switched", () => {
  const isEnabled = (snapshot: UiSnapshot): boolean => snapshot.session.packages.pkg.enabled;

  it("keeps the chosen state until the main process has confirmed it", () => {
    const toggles = createPackageToggleState();
    const request = toggles.begin("pkg", false);
    expect(isEnabled(toggles.accept(snapshotWith(true)))).toBe(false);
    toggles.confirm("pkg", request);
    expect(isEnabled(toggles.accept(snapshotWith(true)))).toBe(false);
    const confirmed = snapshotWith(false);
    expect(toggles.accept(confirmed)).toBe(confirmed);
    expect(isEnabled(toggles.accept(snapshotWith(true)))).toBe(true);
  });

  it("does not take its own projection for the answer of the main process", () => {
    const toggles = createPackageToggleState();
    const request = toggles.begin("pkg", false);
    const drawn = toggles.project(snapshotWith(true));
    toggles.confirm("pkg", request);
    expect(toggles.project(drawn)).toBe(drawn);
    expect(isEnabled(toggles.accept(snapshotWith(true)))).toBe(false);
  });

  it("follows the last of several quick clicks", () => {
    const toggles = createPackageToggleState();
    const first = toggles.begin("pkg", false);
    const second = toggles.begin("pkg", true);
    expect(isEnabled(toggles.accept(snapshotWith(true)))).toBe(true);
    toggles.confirm("pkg", first);
    expect(isEnabled(toggles.accept(snapshotWith(false)))).toBe(true);
    toggles.confirm("pkg", second);
    expect(isEnabled(toggles.accept(snapshotWith(true)))).toBe(true);
    expect(isEnabled(toggles.accept(snapshotWith(false)))).toBe(false);
  });

  it("returns to the real state after a refusal and does not hold on to a state forever", () => {
    let now = 1000;
    const toggles = createPackageToggleState(() => now);
    expect(toggles.reject("pkg", toggles.begin("pkg", false))).toBe(true);
    expect(isEnabled(toggles.accept(snapshotWith(true)))).toBe(true);
    const older = toggles.begin("pkg", false);
    const newer = toggles.begin("pkg", true);
    expect(toggles.reject("pkg", older)).toBe(false);
    toggles.confirm("pkg", newer);
    now += 60_000;
    expect(isEnabled(toggles.accept(snapshotWith(false)))).toBe(false);
  });
});

describe.skipIf(!mountedAppAvailable)("switching a package off in the download list", () => {
  let app: MountedApp | null = null;

  afterEach(() => {
    app?.dispose();
    app = null;
  });

  it("does not show the old status again when an older update arrives late", async () => {
    const view = app = await mountApp(({ snapshot }) => {
      clearQueue(snapshot);
      snapshot.session.running = true;
      addPackage(snapshot, "show", 2, { status: "reconnect_wait", statusInfo: { phase: "retry", reason: "connection", attempt: 1, maxAttempts: 3 }, fullStatus: "Neuer Versuch 1/3" });
    }, { collapsedPackages: { show: false } });
    const statusTexts = (): string => [...view.host.querySelectorAll(".downloads-item-row [data-download-column=\"status\"]")].map((cell) => cell.textContent).join("|");
    const seen: string[] = [statusTexts()];
    const observer = new (window as any).MutationObserver(() => {
      if (seen.at(-1) !== statusTexts()) seen.push(statusTexts());
    });
    observer.observe(view.host, { subtree: true, childList: true, characterData: true });
    view.host.querySelector(".downloads-package-row")!.dispatchEvent(new (window as any).MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    await waitUntil(() => [...document.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Deaktivieren"), "the menu");
    [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Deaktivieren")!.click();
    await waitUntil(() => statusTexts().includes("gestoppt"), "the stopped status");
    view.push((state) => { state.session.packages.show.updatedAt += 1; });
    await wait(80);
    view.push((state) => {
      state.session.packages.show.enabled = false;
      for (const id of state.session.packages.show.itemIds) Object.assign(state.session.items[id], { status: "queued", statusInfo: { phase: "package_stopped" }, fullStatus: "Paket gestoppt" });
    });
    await wait(80);
    observer.disconnect();
    expect(seen).toHaveLength(2);
    expect(seen[1]).toContain("gestoppt");
  });

  it("keeps a package off while the next one is switched and an older update is still waiting to be drawn", async () => {
    const view = app = await mountApp(({ snapshot }) => {
      clearQueue(snapshot);
      snapshot.session.running = false;
      addPackage(snapshot, "first", 1);
      addPackage(snapshot, "second", 1);
    });
    const card = (id: string) => view.host.querySelector(`[data-download-row-id="${id}"] .downloads-package-card, .downloads-package-card[data-download-row-id="${id}"]`)!;
    const switchOff = async (id: string): Promise<void> => {
      card(id).querySelector(".downloads-package-row")!.dispatchEvent(new (window as any).MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
      const find = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Deaktivieren");
      await waitUntil(() => find() !== undefined, "the menu");
      find()!.click();
      await waitUntil(() => card(id).classList.contains("is-disabled"), `${id} to be off`);
    };
    const seen: boolean[] = [];
    const observer = new (window as any).MutationObserver(() => {
      const off = card("first").classList.contains("is-disabled");
      if (seen.at(-1) !== off) seen.push(off);
    });
    observer.observe(view.host, { subtree: true, childList: true, attributes: true });
    await switchOff("first");
    view.push((state) => { state.session.packages.first.updatedAt += 1; });
    await switchOff("second");
    await wait(300);
    view.push((state) => { state.session.packages.first.enabled = false; });
    view.push((state) => { state.session.packages.second.enabled = false; });
    await wait(300);
    observer.disconnect();
    expect(seen).toEqual([false, true]);
    expect(card("second").classList.contains("is-disabled")).toBe(true);
  });
});
