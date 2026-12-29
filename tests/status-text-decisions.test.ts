import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { itemStatusText } from "../src/shared/status-format";
import type { ItemStatusInfo } from "../src/shared/status-model";
import { createManagerFixture, createTempRoot, disposeFixtures, type ItemSpec, type ManagerFixture } from "./support/manager-fixture";

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeFixtures();
});

const INTERRUPTED = "Entpacken pausiert";

function withStatuses(statuses: Record<string, string>): ManagerFixture {
  const fixture = createManagerFixture({
    packages: [{ id: "show", items: Object.keys(statuses).map((id): ItemSpec => ({ id, fileName: `${id}.txt` })) }]
  });
  for (const [id, fullStatus] of Object.entries(statuses)) {
    Object.assign(fixture.item(id), { status: "completed", fullStatus });
  }
  return fixture;
}

describe("closing the program during extraction", () => {
  it("marks every running step as interrupted and leaves all other states alone", () => {
    const running = {
      extracting: "Entpacken - 42% · Warten.auf.Godot.rar",
      named: "Entpacken - 42% · Trial.and.Error.rar",
      repairing: "Archiv reparieren · c.rar · 5s",
      finalizing: "Finalisieren · Timeout.S01E01.rar"
    };
    const settled = {
      failed: "Entpacken - Error",
      detailed: "Entpack-Fehler [Warten.auf.Godot.rar]: Checksum/CRC-Fehler im Archiv",
      extracted: "Entpackt - Done (3.0s)",
      pending: "Entpacken - Ausstehend",
      waitingForParts: "Entpacken - Warten auf Parts",
      loaded: "Fertig (123 MB)"
    };
    const fixture = withStatuses({ ...running, ...settled });

    fixture.manager.prepareForShutdown();

    for (const id of Object.keys(running)) expect([id, fixture.item(id).fullStatus]).toEqual([id, INTERRUPTED]);
    for (const [id, text] of Object.entries(settled)) expect([id, fixture.item(id).fullStatus]).toEqual([id, text]);
  });
});

describe("restoring a list after a crash during extraction", () => {
  it("queues running steps again and keeps errors and results whatever the file is called", () => {
    const texts: Record<string, [string, string]> = {
      running: ["Entpacken - 42% · Trial.and.Error.rar", "Entpacken wartet"],
      repairing: ["Archiv reparieren · c.rar · 5s", "Entpacken wartet"],
      failed: ["Entpack-Fehler [Entpackt.S01.rar]: CRC", "Entpack-Fehler [Entpackt.S01.rar]: CRC"],
      extracted: ["Entpackt - Done (3.0s)", "Entpackt - Done (3.0s)"]
    };
    const fixture = createManagerFixture({
      settings: { autoExtract: true },
      files: Object.fromEntries(Object.keys(texts).map((id) => [`downloads/show/${id}.rar`, "archive"])),
      packages: [{
        id: "show",
        enabled: false,
        items: Object.entries(texts).map(([id, [fullStatus]]) => ({ id, fileName: `${id}.rar`, status: "completed" as const, fullStatus }))
      }]
    });

    for (const [id, [, expected]] of Object.entries(texts)) expect([id, fixture.item(id).fullStatus]).toEqual([id, expected]);
  });
});

describe("the automatic removal of failed archives", () => {
  it("never deletes a part while another part of the same set is not downloaded", async () => {
    const failure = "Entpack-Fehler [Show.part1.rar]: Checksum/CRC-Fehler im Archiv";
    const failedAt = Date.now() - 3_600_000;
    const create = (secondStatus: ItemSpec["status"], secondText: string): ManagerFixture => createManagerFixture({
      root: createTempRoot(),
      settings: { failedExtractionCleanupMinutes: 10 },
      files: { "downloads/show/Show.part1.rar": "1", "downloads/show/Show.part2.rar": "2" },
      packages: [{
        id: "show",
        status: "failed",
        items: [
          { id: "p1", fileName: "Show.part1.rar", status: "completed", fullStatus: failure, updatedAt: failedAt },
          { id: "p2", fileName: "Show.part2.rar", status: secondStatus, fullStatus: secondText, updatedAt: failedAt }
        ]
      }]
    });
    const stopped = create("completed", failure);
    Object.assign(stopped.item("p2"), { status: "cancelled", fullStatus: "Gestoppt" });
    const complete = create("completed", failure);

    await stopped.manager.cleanupFailedExtractionArchives();
    await complete.manager.cleanupFailedExtractionArchives();

    expect(fs.existsSync(path.join(stopped.outputDir, "show", "Show.part1.rar"))).toBe(true);
    expect(fs.existsSync(path.join(complete.outputDir, "show", "Show.part1.rar"))).toBe(false);
  });
});

describe("the automatic removal of archives whose extraction may still be retried", () => {
  it("never happens, neither for the failed part nor for another part of the same set", async () => {
    const failedAt = Date.now() - 3_600_000;
    const failed = (id: string, fileName: string, retryable: boolean): ItemSpec => {
      const statusInfo: ItemStatusInfo = { phase: "extract_error", reason: "crc_error", detail: "Checksum/CRC-Fehler im Archiv", ...(retryable ? { retryable } : {}) };
      return { id, fileName, status: "completed", statusInfo, fullStatus: itemStatusText(statusInfo), updatedAt: failedAt };
    };
    const names = ["First.part1.rar", "First.part2.rar", "Second.rar", "Third.rar"];
    const fixture = createManagerFixture({
      settings: { failedExtractionCleanupMinutes: 10 },
      files: Object.fromEntries(names.map((name) => [`downloads/show/${name}`, "1"])),
      packages: [{ id: "show", status: "failed", items: names.map((name, index) => failed(`i${index}`, name, index === 1 || index === 2)) }]
    });

    await fixture.manager.cleanupFailedExtractionArchives();

    expect(fs.readdirSync(path.join(fixture.outputDir, "show")).sort()).toEqual(["First.part1.rar", "First.part2.rar", "Second.rar"]);
  });
});

describe("switching a package off and on", () => {
  it("writes the stopped text only while the package is off", () => {
    const fixture = createManagerFixture({ packages: [{ id: "show", items: [{ id: "a" }] }] });

    fixture.manager.togglePackage("show");
    expect([fixture.pkg("show").enabled, fixture.item("a").fullStatus]).toEqual([false, "Paket gestoppt"]);
    fixture.manager.togglePackage("show");
    expect([fixture.pkg("show").enabled, fixture.item("a").fullStatus]).toEqual([true, "Wartet"]);
  });
});
