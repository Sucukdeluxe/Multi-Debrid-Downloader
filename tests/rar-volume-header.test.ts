import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isMultiVolumeRarFile, rarHeaderIsMultiVolume } from "../src/main/rar-volume-header";
import { createTempRoot, disposeFixtures } from "./support/manager-fixture";

const RAR_BIN = "C:\\Program Files\\WinRAR\\Rar.exe";

afterEach(disposeFixtures);

describe("the volume flag of a RAR file", () => {
  it.each<[string, string, boolean]>([
    ["RAR 4 volume", "526172211a070000007301000d00", true],
    ["RAR 4 single archive", "526172211a070000007300000d00", false],
    ["RAR 5 volume", "526172211a070100aabbccdd0a01050601018080", true],
    ["RAR 5 single archive", "526172211a070100aabbccdd0a010506008080", false],
    ["RAR 5 with encrypted headers", "526172211a070100aabbccdd2104000001", false],
    ["other content", "504b0304", false],
    ["empty file", "", false]
  ])("is read from a %s", (_name, hex, expected) => {
    expect(rarHeaderIsMultiVolume(Buffer.from(hex, "hex"))).toBe(expected);
  });

  it("is unknown for a missing file", async () => {
    expect(await isMultiVolumeRarFile(path.join(createTempRoot(), "missing.rar"))).toBeNull();
  });

  it.runIf(fs.existsSync(RAR_BIN))("is correct for archives written by WinRAR", async () => {
    const root = createTempRoot();
    const payload = path.join(root, "payload.bin");
    fs.writeFileSync(payload, Buffer.alloc(90 * 1024, 7).map((_value, index) => (index * 31) & 0xff));
    execFileSync(RAR_BIN, ["a", "-ep", "-m0", path.join(root, "single.rar"), payload], { windowsHide: true });
    execFileSync(RAR_BIN, ["a", "-ep", "-m0", "-v40k", path.join(root, "multi.rar"), payload], { windowsHide: true });

    expect(await isMultiVolumeRarFile(path.join(root, "single.rar"))).toBe(false);
    expect(await isMultiVolumeRarFile(path.join(root, "multi.part1.rar"))).toBe(true);
  });
});
