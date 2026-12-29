import { afterEach, describe, expect, it } from "vitest";
import { createManagerFixture, disposeFixtures, type ManagerFixture, type PackageSpec } from "./support/manager-fixture";
import { assumedExtractionStatus } from "../src/main/extraction-status-tracker";
import { setPackageExtractProgress } from "../src/main/item-status";
import type { ItemStatusInfo } from "../src/shared/status-model";
import type { UiSnapshot } from "../src/shared/types";

afterEach(disposeFixtures);

const HIDDEN_FIELDS = ["archiveOperations", "remuxOperations", "outputBaselineSignatures", "cleanedUrls", "cleanedProviders"];

function packageWithHeavyFields(id: string): PackageSpec {
  return {
    id,
    status: "downloading",
    archiveOperations: [{ id: `${id}.1`, name: "a.rar", itemIds: [], partCount: 1, startedAt: 1, completedAt: 2, durationMs: 1, status: "completed", errorCategory: "" }],
    remuxOperations: [{ id: `${id}.r`, fileName: "a.mkv", startedAt: 1, completedAt: 2, durationMs: 1, status: "completed", errorCategory: "" }],
    outputBaselineSignatures: ["a.mkv:1"],
    cleanedUrls: ["https://hoster.example/old"],
    cleanedProviders: ["realdebrid"],
    items: [{ id: `${id}-1` }, { id: `${id}-2` }]
  };
}

function emit(fixture: ManagerFixture): UiSnapshot {
  return fixture.manager.getSnapshotForEmit();
}

function startWork(fixture: ManagerFixture): void {
  fixture.session.running = true;
  emit(fixture);
  emit(fixture);
}

function deltasDuring(fixture: ManagerFixture, action: () => void): UiSnapshot[] {
  const deltas: UiSnapshot[] = [];
  const collect = (snapshot: UiSnapshot): void => { deltas.push(snapshot); };
  fixture.manager.on("state", collect);
  action();
  fixture.manager.off("state", collect);
  deltas.push(emit(fixture));
  return deltas;
}

describe("removals decided in the main process", () => {
  it.each([["while downloads run", true], ["while nothing runs", false]])("reach the next delta %s", (_name, running) => {
    const fixture = createManagerFixture({ packages: [packageWithHeavyFields("first"), packageWithHeavyFields("second")] });
    startWork(fixture);
    fixture.session.running = running;

    fixture.internal.removePackageFromSession("first", ["first-1", "first-2"]);
    const delta = emit(fixture);

    expect(delta.payloadKind).toBe("delta");
    expect(delta.removedPackageIds).toEqual(["first"]);
    expect([...(delta.removedItemIds || [])].sort()).toEqual(["first-1", "first-2"]);
    expect(delta.session.packageOrder).toEqual(["second"]);
    const next = emit(fixture);
    expect([next.removedPackageIds, next.removedItemIds]).toEqual([[], []]);
  });

  it("report a single removed link together with its changed package", () => {
    const fixture = createManagerFixture({ packages: [packageWithHeavyFields("first")] });
    startWork(fixture);

    const deltas = deltasDuring(fixture, () => fixture.manager.removeItem("first-1"));

    expect(deltas.flatMap((delta) => delta.removedItemIds)).toEqual(["first-1"]);
    expect(deltas.find((delta) => delta.session.packages.first)?.session.packages.first.itemIds).toEqual(["first-2"]);
  });

  it("report a finished link that the immediate cleanup takes off the list", () => {
    const fixture = createManagerFixture({
      settings: { completedCleanupPolicy: "never" },
      files: { "downloads/show/a.mkv": Buffer.alloc(64 * 1024, 1) },
      packages: [{ id: "show", items: [{ id: "a", fileName: "a.mkv", status: "completed", fullStatus: "Fertig (64 KB)" }, { id: "b" }] }]
    });
    startWork(fixture);
    fixture.internal.settings.completedCleanupPolicy = "immediate";

    expect(fixture.item("a").status).toBe("completed");
    const deltas = deltasDuring(fixture, () => fixture.internal.applyCompletedCleanupPolicy("show", "a"));

    expect(deltas.flatMap((delta) => delta.removedItemIds)).toEqual(["a"]);
    expect(deltas.find((delta) => delta.session.packages.show)?.session.packages.show.itemIds).toEqual(["b"]);
  });
});

describe("package fields the window never shows", () => {
  it("are missing in delta, full resync and the first snapshot while the session keeps them", () => {
    const fixture = createManagerFixture({ packages: [packageWithHeavyFields("first")] });
    startWork(fixture);
    fixture.pkg("first").updatedAt += 1;
    fixture.internal.markPackageDirty("first");

    const snapshots = {
      delta: emit(fixture),
      full: fixture.manager.getSnapshotForEmit(true),
      initial: fixture.manager.getRendererSnapshot()
    };

    expect(snapshots.delta.payloadKind).toBe("delta");
    expect(snapshots.full.payloadKind).toBe("full");
    for (const snapshot of Object.values(snapshots)) {
      const visible = snapshot.session.packages.first;
      expect(visible.itemIds).toEqual(["first-1", "first-2"]);
      expect(HIDDEN_FIELDS.filter((field) => field in visible)).toEqual([]);
    }
    const kept = fixture.pkg("first") as unknown as Record<string, unknown[]>;
    expect(HIDDEN_FIELDS.map((field) => kept[field].length)).toEqual([1, 1, 1, 1, 1]);
    expect(fixture.manager.getSnapshot().session.packages.first.archiveOperations).toHaveLength(1);
  });
});

describe("extraction labels", () => {
  it("resend a package only when its label or state changed", () => {
    const fixture = createManagerFixture({ packages: [packageWithHeavyFields("first")] });
    startWork(fixture);
    const pkg = fixture.pkg("first");

    fixture.internal.showExtractionActivity(pkg, { phase: "extracting", percent: 10 }, true, Date.now() + 1);
    expect(Object.keys(emit(fixture).session.packages)).toEqual(["first"]);
    fixture.internal.showExtractionActivity(pkg, { phase: "extracting", percent: 10 }, true, Date.now() + 2);
    expect(Object.keys(emit(fixture).session.packages)).toEqual([]);
  });

  it("resend a link when only its typed data changed, but not for an equal progress report", () => {
    const fixture = createManagerFixture({
      files: { "downloads/show/a.rar": "1" },
      packages: [{ id: "show", status: "extracting", items: [{ id: "a", fileName: "a.rar", status: "completed", fullStatus: "Entpacken wartet" }, { id: "b" }] }]
    });
    startWork(fixture);
    const now = Date.now();
    const report = (info: ItemStatusInfo, step: number): string[] => {
      fixture.internal.setItemStatus(fixture.item("a"), info, { now: now + step });
      return Object.keys(emit(fixture).session.items);
    };

    expect(report({ phase: "extracting", percent: 42, name: "a.rar" }, 1)).toEqual(["a"]);
    expect(report({ phase: "extracting", percent: 42, name: "a.rar" }, 2)).toEqual([]);
    expect(report({ phase: "extract_disk", neededBytes: 5, freeBytes: 1 }, 3)).toEqual(["a"]);
    const text = fixture.item("a").fullStatus;
    expect(report({ phase: "extract_disk", neededBytes: 5, freeBytes: 2 }, 4)).toEqual(["a"]);
    expect(fixture.item("a").fullStatus).toBe(text);
  });

  it("resend a package when only its extraction progress changed", () => {
    const fixture = createManagerFixture({ packages: [packageWithHeavyFields("first")] });
    startWork(fixture);
    const report = (percent: number): string[] => {
      setPackageExtractProgress(fixture.pkg("first"), { percent, completed: 1, active: 1, total: 4 }, { markDirty: (id) => fixture.internal.markPackageDirty(id) });
      return Object.keys(emit(fixture).session.packages);
    };

    expect(report(30)).toEqual(["first"]);
    expect(report(30)).toEqual([]);
    expect(report(31)).toEqual(["first"]);
  });

  it("send a final link status with the next delta", () => {
    const fixture = createManagerFixture({
      files: { "downloads/show/a.rar": "1" },
      packages: [{ id: "show", items: [{ id: "a", fileName: "a.rar", status: "completed", fullStatus: "Entpacken - Ausstehend" }, { id: "b" }] }]
    });
    startWork(fixture);

    fixture.internal.setItemStatus(fixture.item("a"), assumedExtractionStatus(5_000), { now: Date.now() + 1 });
    const delta = emit(fixture);

    expect(delta.session.items.a).toEqual(expect.objectContaining({ fullStatus: "Entpackt (angenommen, 5 s)", statusInfo: { phase: "extracted", reason: "assumed", durationMs: 5_000 } }));
  });
});
