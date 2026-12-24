import { afterEach, describe, expect, it } from "vitest";
import type { DownloadItem, PackageEntry } from "../src/shared/types";
import { createManagerFixture, disposeFixtures, type ItemSpec } from "./support/manager-fixture";

afterEach(async () => {
  await disposeFixtures();
});

const RETRY = { status: "queued", statusInfo: { phase: "retry", reason: "no_data" }, fullStatus: "Neuversuch", speedBps: 0 } as const;

function createFixture(items: ItemSpec[], status: PackageEntry["status"] = "downloading") {
  const fixture = createManagerFixture({ packages: [{ id: "show", items }] });
  for (const spec of items) Object.assign(fixture.item(spec.id), { status: "queued", ...spec });
  fixture.pkg("show").status = status;
  return fixture;
}

function markActive(fixture: ReturnType<typeof createFixture>, itemId: string) {
  const abortController = new AbortController();
  fixture.internal.activeTasks.set(itemId, { itemId, packageId: "show", abortController, abortReason: "none" });
  return abortController;
}

function shown(item: DownloadItem) {
  return { status: item.status, phase: item.statusInfo?.phase, text: item.fullStatus, speedBps: item.speedBps };
}

const STOPPED = { status: "queued", phase: "package_stopped", text: "Paket gestoppt", speedBps: 0 };
const QUEUED = { status: "queued", phase: "queued", text: "Wartet", speedBps: 0 };

describe("switching a package off and on", () => {
  it("gives every waiting link the stopped status at once and takes it back again", () => {
    const fixture = createFixture([
      { id: "queued" },
      { id: "retry", ...RETRY },
      { id: "reconnect", status: "reconnect_wait", statusInfo: { phase: "reconnect", seconds: 9 }, fullStatus: "Reconnect-Wait (9s)", speedBps: 5 }
    ]);

    fixture.manager.togglePackage("show");
    expect(["queued", "retry", "reconnect"].map((id) => shown(fixture.item(id)))).toEqual([STOPPED, STOPPED, STOPPED]);
    expect(fixture.pkg("show")).toMatchObject({ enabled: false, status: "paused" });

    fixture.manager.togglePackage("show");
    expect(["queued", "retry", "reconnect"].map((id) => shown(fixture.item(id)))).toEqual([QUEUED, QUEUED, QUEUED]);
    expect(fixture.pkg("show")).toMatchObject({ enabled: true, status: "queued" });
  });

  it("also covers a link that already waits while its last attempt is still ending", () => {
    const fixture = createFixture([{ id: "ending", ...RETRY }]);
    const controller = markActive(fixture, "ending");

    fixture.manager.togglePackage("show");

    expect(controller.signal.reason).toBe("package_toggle");
    expect(shown(fixture.item("ending"))).toEqual(STOPPED);
    fixture.internal.activeTasks.clear();
  });

  it("leaves running, finished and failed links to their own writers", () => {
    const fixture = createFixture([
      { id: "running", status: "downloading", statusInfo: { phase: "downloading" }, fullStatus: "Download läuft", speedBps: 7 },
      { id: "done", status: "completed", statusInfo: { phase: "finished", bytes: 10 }, fullStatus: "Fertig (10 B)" },
      { id: "failed", status: "failed", statusInfo: { phase: "error", detail: "Quota" }, fullStatus: "Fehler: Quota" }
    ], "extracting");
    markActive(fixture, "running");
    const before = ["running", "done", "failed"].map((id) => shown(fixture.item(id)));

    fixture.manager.togglePackage("show");

    expect(["running", "done", "failed"].map((id) => shown(fixture.item(id)))).toEqual(before);
    expect(fixture.pkg("show")).toMatchObject({ enabled: false, status: "paused" });
    fixture.internal.activeTasks.clear();
  });

  it("sends the package with the next update even when no link changes", () => {
    const fixture = createFixture([{ id: "done", status: "completed", statusInfo: { phase: "finished", bytes: 10 }, fullStatus: "Fertig (10 B)" }], "completed");
    fixture.internal.dirtyPackageIds.clear();
    let dirtyAtEmit: string[] = [];
    fixture.internal.emitState = () => { dirtyAtEmit = [...fixture.internal.dirtyPackageIds]; };

    fixture.manager.togglePackage("show");
    expect(dirtyAtEmit).toEqual(["show"]);
    fixture.internal.dirtyPackageIds.clear();
    fixture.manager.togglePackage("show");
    expect(dirtyAtEmit).toEqual(["show"]);
  });
});
