import { afterEach, describe, expect, it, vi } from "vitest";
import { createManagerFixture, disposeFixtures, type ItemSpec } from "./support/manager-fixture";

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeFixtures();
});

function part(set: string, number: number, status: ItemSpec["status"]): ItemSpec {
  return { id: `${set}${number}`, fileName: `${set}.part${number}.rar`, status, fullStatus: status === "completed" ? "Entpacken wartet" : "Wartet" };
}

async function runHybrid(items: ItemSpec[]) {
  const fixture = createManagerFixture({
    files: Object.fromEntries(items.filter((item) => item.status === "completed").map((item) => [`downloads/show/${item.fileName}`, "Rar!"])),
    packages: [{ id: "show", status: "downloading", items }]
  });
  Object.assign(fixture.internal.settings, { autoExtract: true, hybridExtract: true });
  fixture.internal.waitForCompletedArchiveFilesToSettle = async () => undefined;
  await fixture.internal.runHybridExtraction("show", fixture.pkg("show"), Object.values(fixture.session.items));
  return fixture;
}

describe("loaded parts of an incomplete archive", () => {
  it("show how many parts of their own set are loaded", async () => {
    const fixture = await runHybrid([
      part("Show.S01E01", 1, "completed"), part("Show.S01E01", 2, "completed"), part("Show.S01E01", 3, "queued"),
      part("Show.S01E02", 1, "completed"), part("Show.S01E02", 2, "queued")
    ]);

    expect(fixture.item("Show.S01E011").statusInfo).toEqual({ phase: "extract_parts", current: 2, total: 3 });
    expect(fixture.item("Show.S01E011").fullStatus).toBe("Warte auf Parts (2/3)");
    expect(fixture.item("Show.S01E021").statusInfo).toEqual({ phase: "extract_parts", current: 1, total: 2 });
    expect(fixture.item("Show.S01E013").fullStatus).toBe("Wartet");
  });

  it("show no count while the name of another link is not known yet", async () => {
    const fixture = await runHybrid([part("Show", 1, "completed"), part("Show", 2, "queued"), { id: "x", fileName: "download.bin" }]);

    expect(fixture.item("Show1").statusInfo).toEqual({ phase: "extract_parts" });
  });
});
