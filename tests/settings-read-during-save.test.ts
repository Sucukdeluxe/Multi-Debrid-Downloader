import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/main/constants";
import { createStoragePaths, loadSettings, saveSettings, saveSettingsAsync } from "../src/main/storage";
import { getProviderUsageDayKey } from "../src/shared/provider-daily-limits";

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("reading the settings while they are being saved", () => {
  it("does not replace the new settings with the older backup", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-settings-read-"));
    roots.push(root);
    const paths = createStoragePaths(root);
    const usage = (bytes: number) => ({ ...defaultSettings(), providerDailyUsageDay: getProviderUsageDayKey(), providerDailyUsageBytes: { realdebrid: bytes } });
    saveSettings(paths, usage(4_096));
    const rename = fs.promises.rename.bind(fs.promises);
    const read = fs.readFileSync.bind(fs) as (...args: unknown[]) => unknown;
    let readWhileLocked = 0;
    vi.spyOn(fs.promises, "rename").mockImplementation(async (source, target) => {
      if (readWhileLocked > 0 || String(target) !== paths.configFile) return rename(source, target);
      const blockedRead = vi.spyOn(fs, "readFileSync").mockImplementation(((file: unknown, ...rest: unknown[]) => {
        if (String(file) !== paths.configFile) return read(file, ...rest);
        fs.renameSync(source, target);
        throw Object.assign(new Error("locked"), { code: "EPERM" });
      }) as never);
      readWhileLocked = loadSettings(paths, { repair: false }).providerDailyUsageBytes.realdebrid || 0;
      blockedRead.mockRestore();
    });

    await saveSettingsAsync(paths, usage(5_120));

    expect(readWhileLocked).toBe(4_096);
    expect(loadSettings(paths).providerDailyUsageBytes.realdebrid).toBe(5_120);
  });
});
