import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetRarRepairMemoryForTests } from "../src/main/rar-repair-memory";
import type { AppSettings } from "../src/shared/types";
import { damagedRarBytes, fakeRar, rarBytes } from "./support/fake-rar-tool";
import { createManagerFixture, disposeFixtures, waitUntil, type ItemSpec, type ManagerFixture } from "./support/manager-fixture";
import { createGate, createRepairEnvironment, type RepairEnvironment } from "./support/repair-environment";

vi.mock("node:child_process", async (importOriginal) => {
  const { withFakeRar } = await import("./support/fake-rar-tool");
  return withFakeRar(await importOriginal<typeof import("node:child_process")>());
});

let environment: RepairEnvironment;

beforeEach(() => {
  environment = createRepairEnvironment();
  resetRarRepairMemoryForTests();
});

afterEach(async () => {
  await disposeFixtures();
  vi.restoreAllMocks();
  environment.dispose();
});

const loaded = (id: string): ItemSpec => ({
  id, fileName: `${id}.rar`, status: "completed", statusInfo: { phase: "extract_queued" }, completedAt: Date.now() - 60_000, archiveRecoveryRedownloads: 1
});

function createPackage(archives: Record<string, Buffer>, items: ItemSpec[], settings: Partial<AppSettings> = {}): ManagerFixture {
  for (const name of Object.keys(archives)) if (!fakeRar.archives.has(name)) fakeRar.archives.set(name, {});
  return createManagerFixture({
    files: Object.fromEntries(Object.entries(archives).map(([name, bytes]) => [path.join("downloads", "first", name), bytes])),
    packages: [{ id: "first", items }],
    settings: { autoExtract: true, hybridExtract: true, maxParallelExtract: 1, cleanupMode: "delete", autoExtractWhenStopped: true, ...settings }
  });
}

const phase = (fixture: ManagerFixture, itemId: string): string | undefined => fixture.item(itemId)?.statusInfo?.phase;
const film = (fixture: ManagerFixture, name: string): boolean => fs.existsSync(path.join(fixture.pkg("first").extractDir, name));
const settled = (fixture: ManagerFixture): Promise<void> => waitUntil(() => !fixture.internal.hasPostProcessWork("first"), 20_000);

describe("a package whose repair ends", () => {
  it("unpacks the repaired archive although an older archive without a link lies next to it", async () => {
    fakeRar.archives.set("Show.S02E01.rar", { files: { "Show.S02E01.mkv": "film" }, repair: {} });
    fakeRar.archives.set("Show.S02E02.rar", { files: { "Show.S02E02.mkv": "film" } });
    const fixture = createPackage(
      { "Show.S02E01.rar": damagedRarBytes(), "Show.S02E02.rar": rarBytes() },
      [loaded("Show.S02E01")]
    );
    await fixture.internal.runPackagePostProcessing("first");
    await settled(fixture);
    expect([fakeRar.repairs, phase(fixture, "Show.S02E01"), film(fixture, "Show.S02E01.mkv"), fixture.pkg("first").status])
      .toEqual([["Show.S02E01.rar"], "extracted", true, "completed"]);
  }, 40_000);

  it("keeps a broken archive although an older archive without a link was unpacked", async () => {
    fakeRar.archives.set("Show.S02E01.rar", { exitCode: 3, output: "Show.S02E01.rar: checksum error in film.mkv" });
    const fixture = createPackage({ "Show.S02E01.rar": rarBytes(), "Show.S02E02.rar": rarBytes() }, [loaded("Show.S02E01")]);
    await fixture.internal.runPackagePostProcessing("first");
    await settled(fixture);
    expect([phase(fixture, "Show.S02E01"), fs.existsSync(path.join(fixture.outputDir, "first", "Show.S02E01.rar")), fixture.pkg("first").status])
      .toEqual(["extract_error", true, "failed"]);
  }, 40_000);

  it("ends after the link of the repaired archive was removed", async () => {
    const gate = createGate();
    fakeRar.archives.set("a.rar", { repair: { gate: gate.promise } });
    const fixture = createPackage({ "a.rar": damagedRarBytes(), "b.rar": rarBytes() }, [loaded("a"), loaded("b")]);
    const task = fixture.internal.runPackagePostProcessing("first");
    await waitUntil(() => fakeRar.repairing.has("a.rar") && phase(fixture, "b") === "extracted", 10_000);
    fixture.manager.removeItem("a");
    gate.open();
    await task;
    await settled(fixture);
    expect([phase(fixture, "b"), fixture.pkg("first").status]).toEqual(["extracted", "completed"]);
  }, 40_000);
});

describe("damaged archives that are loaded again while another archive is still unpacked", () => {
  function loadAgain(fixture: ManagerFixture, id: string): void {
    const targetPath = fixture.file(path.join("downloads", "first", `${id}.rar`), rarBytes());
    Object.assign(fixture.item(id), { status: "completed", targetPath, statusInfo: { phase: "extract_queued" }, completedAt: Date.now() - 60_000 });
    fixture.internal.noteItemDownloadCompleted(fixture.item(id), fixture.pkg("first"));
    void fixture.internal.runPackagePostProcessing("first");
  }

  function failToLoad(fixture: ManagerFixture, id: string): void {
    Object.assign(fixture.item(id), { status: "failed", statusInfo: { phase: "offline" }, onlineStatus: "offline" });
    fixture.internal.noteItemEndedWithoutFile(fixture.pkg("first"));
  }

  async function unpackWithTwoDamagedArchives(hybridExtract: boolean, endLoading: (fixture: ManagerFixture, id: string) => void, duringThePass = ["a"]): Promise<ManagerFixture> {
    const gate = createGate();
    fakeRar.archives.set("c.rar", { gate: gate.promise });
    const damaged = (id: string): ItemSpec => ({ ...loaded(id), archiveRecoveryRedownloads: 0 });
    const fixture = createPackage(
      { "a.rar": damagedRarBytes(), "b.rar": damagedRarBytes(), "c.rar": rarBytes() },
      [damaged("a"), damaged("b"), loaded("c")],
      { maxParallelExtract: 2, hybridExtract }
    );
    fixture.internal.ensureScheduler = async () => undefined;
    fixture.internal.waitForCompletedArchiveFilesToSettle = async () => true;
    const task = fixture.internal.runPackagePostProcessing("first");
    await waitUntil(() => ["a", "b"].every((id) => fixture.item(id).status === "queued") && fakeRar.calls.some(({ archive }) => archive === "c.rar"), 10_000);
    Object.assign(fixture.item("b"), { status: "downloading", statusInfo: { phase: "downloading" } });
    for (const id of duringThePass) endLoading(fixture, id);
    gate.open();
    await task;
    if (!duringThePass.includes("b")) endLoading(fixture, "b");
    await settled(fixture);
    return fixture;
  }

  it.each([true, false])("are unpacked although one of them arrives before the running pass ends (hybrid %s)", async (hybridExtract) => {
    const fixture = await unpackWithTwoDamagedArchives(hybridExtract, loadAgain);
    expect(["a", "b", "c"].map((id) => [phase(fixture, id), film(fixture, `${id}.mkv`)])).toEqual(Array(3).fill(["extracted", true]));
    expect(fixture.pkg("first").status).toBe("completed");
  }, 40_000);

  it.each([
    [true, ["a"]], [false, ["a"]], [true, ["a", "b"]], [false, ["a", "b"]]
  ])("do not keep the package open when they can not be loaded (hybrid %s, %j during the pass)", async (hybridExtract, duringThePass) => {
    const fixture = await unpackWithTwoDamagedArchives(hybridExtract, failToLoad, duringThePass);
    expect([phase(fixture, "a"), phase(fixture, "b"), film(fixture, "c.mkv"), fixture.pkg("first").status]).toEqual(["offline", "offline", true, "failed"]);
  }, 40_000);
});

describe("a damaged archive that an interrupted run left in the target folder", () => {
  it("is repaired and unpacked before the package ends", async () => {
    fakeRar.archives.set("inner.rar", { files: { "inner.mkv": "film" }, repair: {} });
    const fixture = createPackage({}, [{ ...loaded("a"), statusInfo: { phase: "extracted" } }]);
    fixture.file(path.join("extract", "first", "inner.rar"), damagedRarBytes());
    await fixture.internal.runPackagePostProcessing("first");
    await settled(fixture);
    expect([film(fixture, "inner.mkv"), fakeRar.repairs, fixture.pkg("first").status, phase(fixture, "a")]).toEqual([true, ["inner.rar"], "completed", "extracted"]);
  }, 40_000);

  it("is unpacked once when it is intact", async () => {
    fakeRar.archives.set("inner.rar", { files: { "inner.mkv": "film" } });
    fakeRar.archives.set("second.rar", { files: { "second.mkv": "film", "deeper.rar": rarBytes() } });
    fakeRar.archives.set("deeper.rar", { files: { "deeper.mkv": "film" } });
    const fixture = createPackage({}, [{ ...loaded("a"), statusInfo: { phase: "extracted" } }], { cleanupMode: "none" });
    for (const name of ["inner.rar", "second.rar"]) fixture.file(path.join("extract", "first", name), rarBytes());
    await fixture.internal.runPackagePostProcessing("first");
    await settled(fixture);
    expect(["inner.mkv", "second.mkv", "deeper.mkv"].filter((name) => !film(fixture, name))).toEqual([]);
    expect(fakeRar.calls.filter(({ args }) => args[0] === "x").map(({ archive }) => archive).sort()).toEqual(["deeper.rar", "inner.rar", "second.rar"]);
    expect(fixture.pkg("first").status).toBe("completed");
  }, 40_000);
});

describe("the end of a run", () => {
  const openRuns = (fixture: ManagerFixture): number => fixture.internal.runContexts.size;

  it("does not wait for a package that was removed while it was unpacked", async () => {
    const gate = createGate();
    fakeRar.archives.set("a.rar", { repair: { gate: gate.promise } });
    const fixture = createPackage({ "a.rar": damagedRarBytes() }, [loaded("a")]);
    fixture.internal.session.running = true;
    fixture.internal.beginActiveRunContext(["first"], Date.now());
    const task = fixture.internal.runPackagePostProcessing("first");
    await waitUntil(() => fakeRar.repairing.has("a.rar"), 10_000);
    fixture.internal.finishActiveRunContext(["first"], Date.now());
    fixture.manager.removeItem("a");
    gate.open();
    await task;
    expect([fixture.pkg("first"), openRuns(fixture)]).toEqual([undefined, 0]);
  }, 40_000);

  it("comes although its only package was switched off", async () => {
    const fixture = createPackage({}, [{ id: "a", fileName: "a.rar", status: "queued" }]);
    fixture.internal.ensureScheduler = async () => undefined;
    await fixture.manager.start();
    fixture.manager.togglePackage("first");
    fixture.internal.finishRun();
    expect([openRuns(fixture), fixture.internal.activeRunContextId]).toEqual([0, null]);
  }, 40_000);

  it("forgets a run whose last link was removed", async () => {
    const fixture = createPackage({}, [{ id: "a", fileName: "a.rar", status: "queued" }]);
    fixture.internal.ensureScheduler = async () => undefined;
    await fixture.manager.start();
    expect(openRuns(fixture)).toBe(1);
    fixture.manager.removeItem("a");
    fixture.internal.finishRun();
    expect([openRuns(fixture), fixture.internal.activeRunContextId]).toEqual([0, null]);
  }, 40_000);

  it("reports a package whose interrupted archive was removed from the list", async () => {
    const gate = createGate();
    fakeRar.archives.set("a.rar", { repair: { gate: gate.promise } });
    const fixture = createPackage({ "a.rar": damagedRarBytes() }, [loaded("a"), { id: "b", fileName: "b.rar", status: "cancelled", statusInfo: { phase: "skipped" } }]);
    const task = fixture.internal.runPackagePostProcessing("first");
    await waitUntil(() => fakeRar.repairing.has("a.rar"), 10_000);
    fixture.manager.togglePackage("first");
    await task;
    fixture.manager.removeItem("a");
    fixture.manager.togglePackage("first");
    fixture.internal.ensureScheduler = async () => undefined;
    fixture.manager.resetItems(["b"]);
    await fixture.manager.start();
    Object.assign(fixture.item("b"), { status: "failed", statusInfo: { phase: "offline" } });
    fixture.internal.finishRun();
    expect([openRuns(fixture), fixture.pkg("first").status]).toEqual([0, "failed"]);
  }, 40_000);

  it("follows one run only when a package is switched on while the start is under way", async () => {
    const fixture = createPackage({}, [{ id: "a", fileName: "a.rar", status: "queued" }]);
    fixture.internal.ensureScheduler = async () => undefined;
    const started = fixture.manager.start();
    fixture.manager.togglePackage("first");
    fixture.manager.togglePackage("first");
    await started;
    expect([fixture.manager.getSnapshot().session.running, openRuns(fixture)]).toEqual([true, 1]);
  }, 40_000);
});
