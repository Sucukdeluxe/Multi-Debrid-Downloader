import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractOptions } from "../src/main/extractor";
import { isSplitZipFile } from "../src/main/zip-volume-header";
import { archiveNames, completeItem, createArchivePackage, extractEverythingExcept, OPAQUE, type ArchivePackage } from "./support/archive-package";
import { createTempRoot, disposeFixtures, waitUntil } from "./support/manager-fixture";

const extractorMock = vi.hoisted(() => vi.fn());

vi.mock("../src/main/extractor", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/main/extractor")>(),
  extractPackageArchives: extractorMock
}));

beforeEach(() => {
  extractorMock.mockReset().mockImplementation(extractEverythingExcept());
});

afterEach(async () => {
  await disposeFixtures();
});

function zipEnd(diskNumber: number, comment = ""): Buffer {
  const record = Buffer.alloc(22);
  record.write("PK\x05\x06", 0, "latin1");
  record.writeUInt16LE(diskNumber, 4);
  record.writeUInt16LE(diskNumber, 6);
  record.writeUInt16LE(comment.length, 20);
  return Buffer.concat([record, Buffer.from(comment, "latin1")]);
}

function zip64Locator(totalDisks: number): Buffer {
  const locator = Buffer.alloc(20);
  locator.write("PK\x06\x07", 0, "latin1");
  locator.writeUInt32LE(totalDisks, 16);
  return locator;
}

const DATA = Buffer.alloc(100_000, 1);

describe("the end of a ZIP file", () => {
  it.each<[string, Buffer, boolean]>([
    ["belongs to a single file", Buffer.concat([DATA, zipEnd(0)]), false],
    ["belongs to the last volume of a split file", Buffer.concat([DATA, zipEnd(1)]), true],
    ["is followed by a comment", Buffer.concat([DATA, zipEnd(3, "Kommentar".repeat(500))]), true],
    ["is an empty archive", zipEnd(0), false],
    ["counts many volumes in the large format", Buffer.concat([DATA, zip64Locator(70_000), zipEnd(0xffff)]), true],
    ["counts one volume in the large format", Buffer.concat([DATA, zip64Locator(1), zipEnd(0xffff)]), false],
    ["is missing", DATA, false],
    ["is missing because the file is empty", Buffer.alloc(0), false]
  ])("%s", async (_name, content, split) => {
    const filePath = path.join(createTempRoot(), "Movie.zip");
    fs.writeFileSync(filePath, content);
    expect(await isSplitZipFile(filePath)).toBe(split);
  });

  it("stays unknown when the file cannot be read", async () => {
    expect(await isSplitZipFile(path.join(createTempRoot(), "missing.zip"))).toBeNull();
  });
});

describe("a finished ZIP file next to a link without a name", () => {
  const extractedArchives = (): string[] => extractorMock.mock.calls.flatMap(([options]) => archiveNames(options as ExtractOptions));
  const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 80));

  function createZipPackage(end: Buffer): ArchivePackage {
    const fixture = createArchivePackage([["Movie.zip"], [OPAQUE, "queued"]]);
    fs.writeFileSync(fixture.item("Movie.zip").targetPath, Buffer.concat([Buffer.alloc(20_480 - end.length, 1), end]));
    return fixture;
  }

  it("is extracted at once when it is a single file", async () => {
    const fixture = createZipPackage(zipEnd(0));

    fixture.internal.notePackageReadinessChanged("show");

    await waitUntil(() => fixture.phases()["Movie.zip"] === "extracted");
    expect(extractedArchives()).toEqual(["movie.zip"]);
  });

  it("waits for its other volumes when it is the end of a split file", async () => {
    const fixture = createZipPackage(zipEnd(1));

    fixture.internal.notePackageReadinessChanged("show");
    await pause();
    await fixture.settled();
    expect(extractorMock).not.toHaveBeenCalled();
    expect(fixture.item("Movie.zip").fullStatus).toBe("Warte auf Parts");

    fixture.internal.applyKnownFileName(fixture.item(OPAQUE), "Movie.z01");
    await pause();
    expect(fixture.item("Movie.zip").fullStatus).toBe("Warte auf Parts (1/2)");

    completeItem(fixture, OPAQUE, "Movie.z01");
    await fixture.internal.runPackagePostProcessing("show");
    await fixture.settled();
    expect(fixture.phases()["Movie.zip"]).toBe("extracted");
    expect(extractedArchives()).toEqual(["movie.zip"]);
  });
});
