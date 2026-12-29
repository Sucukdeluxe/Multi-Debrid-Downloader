import { describe, expect, it } from "vitest";
import { restorePackageInSnapshot, togglePackageInSnapshot } from "../src/renderer/package-toggle";
import { sortPackageOrderByProgress } from "../src/renderer/App";
import { computePackageProgressPercent } from "../src/renderer/package-progress";
import { formatItemStatus, resolveItemStatus } from "../src/shared/status-format";
import type { UiSnapshot } from "../src/shared/types";
import { createVisualFixture } from "./visual/fixtures";
import { addPackage, clearQueue } from "./support/mounted-app";

function snapshotWith(fill: (state: UiSnapshot) => void): UiSnapshot {
  const { snapshot } = createVisualFixture("dense");
  clearQueue(snapshot);
  fill(snapshot);
  return snapshot;
}

describe("stopping and starting a package before the main process answers", () => {
  it("replaces a running status by the stopped status in text and typed fields", () => {
    const before = snapshotWith((state) => addPackage(state, "pkg", 1, {
      status: "reconnect_wait",
      speedBps: 5,
      statusInfo: { phase: "retry", attempt: 2, maxAttempts: 3 },
      fullStatus: "Wartet auf Neuversuch"
    }));
    const stopped = togglePackageInSnapshot(before, "pkg", 77);
    const item = stopped.session.items["pkg-1"];
    expect(item).toMatchObject({ status: "queued", speedBps: 0, statusInfo: { phase: "package_stopped" }, fullStatus: "Paket gestoppt", updatedAt: 77 });
    expect(formatItemStatus(item, "en").label).toBe("Package stopped");
    expect(stopped.session.packages.pkg).toMatchObject({ enabled: false, updatedAt: 77 });
    expect(before.session.items["pkg-1"].statusInfo).toEqual({ phase: "retry", attempt: 2, maxAttempts: 3 });
  });

  it("queues only the items again that the stop had parked", () => {
    const before = snapshotWith((state) => {
      addPackage(state, "pkg", 2);
      state.session.packages.pkg.enabled = false;
      state.session.packages.pkg.status = "paused";
      state.session.items["pkg-1"] = { ...state.session.items["pkg-1"], statusInfo: { phase: "package_stopped" }, fullStatus: "Paket gestoppt" };
      state.session.items["pkg-2"] = { ...state.session.items["pkg-2"], status: "failed", statusInfo: { phase: "offline" }, fullStatus: "Offline" };
    });
    const started = togglePackageInSnapshot(before, "pkg");
    expect(resolveItemStatus(started.session.items["pkg-1"]).phase).toBe("queued");
    expect(started.session.items["pkg-1"].fullStatus).toBe("Wartet");
    expect(started.session.items["pkg-2"]).toBe(before.session.items["pkg-2"]);
    expect(started.session.packages.pkg).toMatchObject({ enabled: true, status: "queued" });
  });

  it("ends the shown post-processing of a stopped package", () => {
    const before = snapshotWith((state) => {
      addPackage(state, "pkg", 1, { status: "completed", fullStatus: "Fertig" });
      Object.assign(state.session.packages.pkg, { status: "extracting", postProcess: { phase: "extracting", percent: 40 }, postProcessLabel: "Entpacken 40%" });
    });
    const stopped = togglePackageInSnapshot(before, "pkg").session.packages.pkg;
    expect(stopped.status).toBe("paused");
    expect(stopped.postProcess).toBeUndefined();
    expect(stopped.postProcessLabel).toBeUndefined();
  });

  it("returns to the confirmed state when the main process refuses", () => {
    const confirmed = snapshotWith((state) => {
      addPackage(state, "pkg", 1);
      addPackage(state, "other", 1);
    });
    const restored = restorePackageInSnapshot(togglePackageInSnapshot(confirmed, "pkg"), confirmed, "pkg");
    expect(restored.session.packages.pkg).toBe(confirmed.session.packages.pkg);
    expect(restored.session.items["pkg-1"]).toBe(confirmed.session.items["pkg-1"]);
    expect(restorePackageInSnapshot(confirmed, null, "pkg")).toBe(confirmed);
    expect(togglePackageInSnapshot(confirmed, "missing")).toBe(confirmed);
  });
});

describe("sorting packages by progress", () => {
  it("orders by the same percentage that the progress bar shows", () => {
    const { session } = snapshotWith((state) => {
      addPackage(state, "extracting", 1, { status: "completed", downloadedBytes: 1000, progressPercent: 100 });
      addPackage(state, "loading", 1, { status: "downloading", downloadedBytes: 700, progressPercent: 70 });
      addPackage(state, "waiting", 1);
      state.session.packages.extracting.extractProgress = { percent: 20, completed: 0, active: 1, total: 1 };
    });
    const percent = (id: string): number => computePackageProgressPercent(session.packages[id], session.packages[id].itemIds.map((itemId) => session.items[itemId]));
    expect([percent("extracting"), percent("loading"), percent("waiting")]).toEqual([60, 70, 0]);
    expect(sortPackageOrderByProgress(session.packageOrder, session.packages, session.items, false)).toEqual(["waiting", "extracting", "loading"]);
    expect(sortPackageOrderByProgress(session.packageOrder, session.packages, session.items, true)).toEqual(["loading", "extracting", "waiting"]);
    expect(sortPackageOrderByProgress(["gone", ...session.packageOrder], session.packages, session.items, false)[0]).toBe("gone");
  });
});
