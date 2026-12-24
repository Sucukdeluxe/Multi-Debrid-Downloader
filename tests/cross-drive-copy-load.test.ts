import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getActiveDiskExtractionCount } from "../src/main/processing-budget";
import { isAbandonedRecoveryFolder } from "../src/main/stale-recovery-folders";
import { createManagerFixture, disposeFixtures } from "./support/manager-fixture";

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeFixtures();
});

function acrossDrives() {
  const fixture = createManagerFixture({ files: { "extract/movie.mkv": "video", "library/.keep": "" } });
  const source = path.join(fixture.root, "extract", "movie.mkv");
  const target = path.join(fixture.root, "library", "movie.mkv");
  vi.spyOn(fs.promises, "rename").mockRejectedValue(Object.assign(new Error("cross-device link"), { code: "EXDEV" }));
  return { fixture, source, target };
}

describe("moving a file to another drive", () => {
  it("counts as disk load while it copies", async () => {
    const { fixture, source, target } = acrossDrives();
    const copyFile = fs.promises.copyFile.bind(fs.promises);
    const loads: number[] = [];
    vi.spyOn(fs.promises, "copyFile").mockImplementation(async (from, to) => {
      loads.push(getActiveDiskExtractionCount());
      await copyFile(from, to);
      loads.push(getActiveDiskExtractionCount());
    });

    await fixture.internal.renamePathWithExdevFallbackRaw(source, target);

    expect(loads).toEqual([1, 1]);
    expect(getActiveDiskExtractionCount()).toBe(0);
    expect(fs.readFileSync(target, "utf8")).toBe("video");
    expect(fs.existsSync(source)).toBe(false);
  });

  it("ends the disk load when the copy fails and keeps the source", async () => {
    const { fixture, source, target } = acrossDrives();
    let load = 0;
    vi.spyOn(fs.promises, "copyFile").mockImplementation(async () => {
      load = getActiveDiskExtractionCount();
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    });

    await expect(fixture.internal.renamePathWithExdevFallbackRaw(source, target)).rejects.toMatchObject({ code: "ENOSPC" });

    expect(load).toBe(1);
    expect(getActiveDiskExtractionCount()).toBe(0);
    expect(fs.existsSync(source)).toBe(true);
  });

  it("does not count a move on the same drive", async () => {
    const fixture = createManagerFixture({ files: { "extract/movie.mkv": "video", "library/.keep": "" } });
    const rename = fs.promises.rename.bind(fs.promises);
    let load = -1;
    vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      load = getActiveDiskExtractionCount();
      await rename(from, to);
    });
    await fixture.internal.renamePathWithExdevFallbackRaw(path.join(fixture.root, "extract", "movie.mkv"), path.join(fixture.root, "library", "movie.mkv"));
    expect(load).toBe(0);
  });
});

describe("left over repair folders", () => {
  const now = 1_800_000_000_000;
  const hour = 60 * 60 * 1000;
  const nobody = (): boolean => false;
  const everybody = (): boolean => true;

  it.each([
    ["a folder of the last minutes", "mdd-rar-recovery-Ab12Cd", now - hour / 60, nobody, false],
    ["a folder of 23 hours", "mdd-rar-recovery-Ab12Cd", now - 23 * hour, nobody, false],
    ["a folder older than a day", "mdd-rar-recovery-Ab12Cd", now - 25 * hour, everybody, true],
    ["a young folder of a dead process", "mdd-rar-recovery-4711-Ab12Cd", now - hour, nobody, true],
    ["a young folder of a running process", "mdd-rar-recovery-4711-Ab12Cd", now - hour, everybody, false],
    ["random digits that are no process", "mdd-rar-recovery-123456", now - hour, nobody, false],
    ["another folder", "mdd-other-4711-Ab12Cd", now - 90 * hour, nobody, false]
  ])("decides about %s", (_name, folder, modifiedAt, isAlive, expected) => {
    expect(isAbandonedRecoveryFolder(folder, modifiedAt, now, isAlive)).toBe(expected);
  });

  it("recognises this process as running", () => {
    expect(isAbandonedRecoveryFolder(`mdd-rar-recovery-${process.pid}-Ab12Cd`, now, now)).toBe(false);
  });
});
