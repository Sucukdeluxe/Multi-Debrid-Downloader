import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createArchivePackage, OPAQUE, type ArchivePackage } from "./support/archive-package";
import { disposeFixtures } from "./support/manager-fixture";

afterEach(disposeFixtures);

function createVanishedPart(): ArchivePackage {
  const fixture = createArchivePackage([["A.part1.rar"], [OPAQUE, "queued"]]);
  fixture.internal.session.running = false;
  fixture.internal.syncArchiveSetLabels(fixture.pkg("show"));
  expect(fixture.item("A.part1.rar").fullStatus).toBe("Warte auf Parts");
  fs.rmSync(fixture.item("A.part1.rar").targetPath);
  return fixture;
}

describe("a vanished part while a link without a name is still open", () => {
  it.each<[string, (fixture: ArchivePackage) => unknown]>([
    ["the check at the start", (fixture) => fixture.internal.reconcilePackageStaleExtractionItemsSync(fixture.pkg("show"), Object.values(fixture.session.items))],
    ["the later check", (fixture) => fixture.internal.reconcilePackageStaleExtractionItemsAsync(fixture.pkg("show"), Object.values(fixture.session.items))],
    ["the recovery after a restart", (fixture) => fixture.internal.recoverPostProcessingOnStartupAsync()]
  ])("is never called extracted by %s", async (_name, reconcile) => {
    const fixture = createVanishedPart();

    await reconcile(fixture);

    expect(fixture.phases()["A.part1.rar"]).toBe("extract_parts");
  });
});
