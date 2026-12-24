import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createManagerFixture, createTempRoot, disposeFixtures } from "./support/manager-fixture";

afterEach(disposeFixtures);

describe("overwriting a package that shares its download folder", () => {
  it("deletes only the files of its own links", async () => {
    const root = createTempRoot();
    const shared = { name: "show", outputDir: path.join(root, "downloads", "show"), extractDir: path.join(root, "extract", "show") };
    const fixture = createManagerFixture({
      root,
      files: { "downloads/show/s01e01.rar": "loaded", "downloads/show/s01e02.rar": "started" },
      packages: [
        { id: "first", ...shared, items: [{ id: "s01e01", status: "completed" }] },
        { id: "second", ...shared, items: [{ id: "s01e02", targetPath: path.join(shared.outputDir, "s01e02.rar"), downloadedBytes: 3 }] }
      ]
    });
    fixture.internal.ensureScheduler = async () => undefined;
    await fixture.manager.resolveStartConflict("second", "overwrite");
    expect(fs.readdirSync(shared.outputDir)).toEqual(["s01e01.rar"]);
  });
});
