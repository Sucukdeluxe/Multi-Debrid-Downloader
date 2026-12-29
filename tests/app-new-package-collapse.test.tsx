import { afterEach, describe, expect, it } from "vitest";
import { addPackage, clearQueue, mountApp, mountedAppAvailable, removePackage, wait, waitUntil, type MountedApp, type MountOptions } from "./support/mounted-app";
import type { UiSnapshot } from "../src/shared/types";

let app: MountedApp | null = null;

async function openApp(fill: (state: UiSnapshot) => void, options: MountOptions = {}): Promise<MountedApp> {
  app = await mountApp(({ snapshot }) => {
    snapshot.settings.collapseNewPackages = true;
    snapshot.settings.animatePackageDisclosure = true;
    clearQueue(snapshot);
    snapshot.session.running = true;
    fill(snapshot);
  }, options);
  return app;
}

afterEach(() => {
  app?.dispose();
  app = null;
});

describe.skipIf(!mountedAppAvailable)("new packages in the mounted download list", () => {
  it("shows an arriving package collapsed from its first commit", async () => {
    const view = await openApp((state) => addPackage(state, "old", 2), { collapsedPackages: { old: true } });
    const recorder = view.recordRows();
    view.push((state) => addPackage(state, "new", 3));
    await waitUntil(() => view.rows().includes("new"), "the new package");
    await wait(60);
    expect(recorder.commits).toEqual(["old[c] new[c]"]);
    expect([...recorder.mountedRowIds]).toEqual(["new"]);
    expect(recorder.sawLeavingGroup).toBe(false);
    expect(view.storedCollapsedPackages()).toEqual({ old: true, new: true });
  });

  it("starts no closing animation when one snapshot adds and removes a package", async () => {
    const view = await openApp((state) => {
      addPackage(state, "old", 2);
      addPackage(state, "gone", 1);
    }, { collapsedPackages: { old: true, gone: true } });
    const recorder = view.recordRows();
    view.push((state) => {
      removePackage(state, "gone");
      addPackage(state, "new", 3);
    });
    await waitUntil(() => view.rows().includes("new"), "the new package");
    await wait(60);
    expect(recorder.commits).toEqual(["old[c] new[c]"]);
    expect([...recorder.mountedRowIds]).toEqual(["new"]);
    expect(recorder.sawLeavingGroup).toBe(false);
  });

  it("opens the list with collapsed packages that were imported on another tab", async () => {
    const view = await openApp((state) => addPackage(state, "old", 2), { collapsedPackages: { old: true } });
    view.openView("Statistiken");
    await waitUntil(() => view.rows() === "(no table)", "the statistics view");
    view.push((state) => {
      addPackage(state, "n1", 2);
      addPackage(state, "n2", 2);
    });
    await wait(900);
    const recorder = view.recordRows();
    view.openView("Downloads");
    await waitUntil(() => view.rows().includes("old"), "the download list");
    await wait(60);
    expect(recorder.commits).toEqual(["old[c] n1[c] n2[c]"]);
    expect([...recorder.mountedRowIds].sort()).toEqual(["n1", "n2", "old"]);
  });

  it("shows the newest state immediately when the download list is opened", async () => {
    const view = await openApp((state) => addPackage(state, "old", 2), { collapsedPackages: { old: true } });
    view.openView("Statistiken");
    await waitUntil(() => view.rows() === "(no table)", "the statistics view");
    await wait(20);
    view.push((state) => addPackage(state, "late", 2));
    const recorder = view.recordRows();
    view.openView("Downloads");
    await wait(60);
    expect(recorder.commits).toEqual(["old[c] late[c]"]);
    await wait(900);
    expect(recorder.commits).toEqual(["old[c] late[c]"]);
  });

  it("expands a new package that is clicked in its first commit", async () => {
    const view = await openApp((state) => addPackage(state, "old", 2), { collapsedPackages: { old: true } });
    const recorder = view.recordRows();
    recorder.onCommit = (rows) => {
      if (!rows.includes("new")) return;
      recorder.onCommit = null;
      view.button("new ausklappen").click();
    };
    view.push((state) => addPackage(state, "new", 3));
    await waitUntil(() => view.rows().includes("new[e]"), "the expanded package");
    await wait(30);
    expect(recorder.commits[0]).toBe("old[c] new[c]");
    expect(recorder.sawLeavingGroup).toBe(false);
    expect(view.storedCollapsedPackages()).toEqual({ old: true, new: false });
  });

  it("keeps an explicitly expanded package open while another one arrives", async () => {
    const view = await openApp((state) => addPackage(state, "old", 2), { collapsedPackages: { old: false } });
    const recorder = view.recordRows();
    view.push((state) => addPackage(state, "new", 3));
    await waitUntil(() => view.rows().includes("new"), "the new package");
    await wait(60);
    expect(recorder.commits).toEqual(["old[e] old-1 old-2 new[c]"]);
  });

  it("shows an arriving package open when new packages should not be collapsed", async () => {
    const view = await openApp((state) => {
      state.settings.collapseNewPackages = false;
      addPackage(state, "old", 2);
    }, { collapsedPackages: { old: true } });
    const recorder = view.recordRows();
    view.push((state) => addPackage(state, "new", 2));
    await waitUntil(() => view.rows().includes("new"), "the new package");
    await wait(60);
    expect(recorder.commits).toEqual(["old[c] new[e] new-1 new-2"]);
    expect(view.storedCollapsedPackages()).toEqual({ old: true, new: false });
  });

  it("opens the visible packages on the first click although a hidden extracted package is stored as open", async () => {
    const view = await openApp((state) => {
      state.settings.hideExtractedItems = true;
      state.settings.animatePackageDisclosure = false;
      addPackage(state, "visible", 2);
      addPackage(state, "done", 2, { status: "completed", downloadedBytes: 1000, progressPercent: 100, fullStatus: "Entpackt - Done" });
    }, { collapsedPackages: { visible: true, done: false } });
    expect(view.rows()).toBe("visible[c]");
    view.button("Alle ein-/ausklappen").click();
    await waitUntil(() => view.rows() !== "visible[c]", "the first click to act");
    expect(view.rows()).toBe("visible[e] visible-1 visible-2");
    view.button("Alle ein-/ausklappen").click();
    await waitUntil(() => view.rows() === "visible[c]", "the second click to act");
  });
});
