import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/main/constants";
import {
  cancelPendingAsyncSaves,
  createStoragePaths,
  emptySession,
  loadSession,
  loadSettings,
  saveSession,
  saveSessionAsync,
  saveSettings,
  saveSettingsAsync,
  type StoragePaths
} from "../src/main/storage";
import type { AppSettings, SessionState } from "../src/shared/types";

const roots: string[] = [];

function createPaths(): StoragePaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-saves-per-file-"));
  roots.push(root);
  return createStoragePaths(path.join(root, "state"));
}

function settingsWith(maxParallel: number): AppSettings {
  return { ...defaultSettings(), maxParallel };
}

function sessionWith(summaryText: string): SessionState {
  return { ...emptySession(), summaryText };
}

afterEach(() => {
  vi.restoreAllMocks();
  cancelPendingAsyncSaves();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("saves of different files", () => {
  it("writes the settings of every file although their saves overlap", async () => {
    const files = [createPaths(), createPaths(), createPaths(), createPaths()];
    await Promise.all(files.map((paths, index) => saveSettingsAsync(paths, settingsWith(index + 2))));
    expect(files.map((paths) => loadSettings(paths).maxParallel)).toEqual([2, 3, 4, 5]);
  });

  it("writes the session of every file although their saves overlap", async () => {
    const files = [createPaths(), createPaths(), createPaths(), createPaths()];
    await Promise.all(files.map((paths, index) => saveSessionAsync(paths, sessionWith(`Lauf ${index}`))));
    expect(files.map((paths) => loadSession(paths).summaryText)).toEqual(["Lauf 0", "Lauf 1", "Lauf 2", "Lauf 3"]);
  });

  it("keeps a running save when another file is saved right away", async () => {
    const waiting = createPaths();
    const other = createPaths();
    const settingsSave = saveSettingsAsync(waiting, settingsWith(7));
    const sessionSave = saveSessionAsync(waiting, sessionWith("wartet"));
    saveSettings(other, settingsWith(3));
    saveSession(other, sessionWith("sofort"));
    await Promise.all([settingsSave, sessionSave]);
    expect(loadSettings(waiting).maxParallel).toBe(7);
    expect(loadSession(waiting).summaryText).toBe("wartet");
    expect(loadSettings(other).maxParallel).toBe(3);
    expect(loadSession(other).summaryText).toBe("sofort");
  });

  it("does not take a waiting save down with the failed save of another file", async () => {
    const broken = createPaths();
    const healthy = createPaths();
    const renameFile = fs.promises.rename.bind(fs.promises);
    vi.spyOn(fs.promises, "rename").mockImplementation(async (source, target) => {
      if (String(target).startsWith(broken.baseDir)) throw Object.assign(new Error("Datenträgerfehler"), { code: "EIO" });
      return renameFile(source, target);
    });
    const results = await Promise.allSettled([
      saveSettingsAsync(broken, settingsWith(4)),
      saveSettingsAsync(healthy, settingsWith(6))
    ]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled"]);
    expect(loadSettings(healthy).maxParallel).toBe(6);
  });
});

describe("saves of the same file", () => {
  it("still ends with the newest settings and session", async () => {
    const paths = createPaths();
    await Promise.all([
      ...[2, 3, 4, 5].map((value) => saveSettingsAsync(paths, settingsWith(value))),
      ...["a", "b", "c"].map((value) => saveSessionAsync(paths, sessionWith(value)))
    ]);
    expect(loadSettings(paths).maxParallel).toBe(5);
    expect(loadSession(paths).summaryText).toBe("c");
  });

  it("never lets an older waiting save overwrite an immediate one", async () => {
    const paths = createPaths();
    const pending = [
      saveSettingsAsync(paths, settingsWith(2)),
      saveSettingsAsync(paths, settingsWith(3)),
      saveSessionAsync(paths, sessionWith("alt")),
      saveSessionAsync(paths, sessionWith("älter"))
    ];
    saveSettings(paths, settingsWith(9));
    saveSession(paths, sessionWith("neu"));
    await Promise.all(pending);
    expect(loadSettings(paths).maxParallel).toBe(9);
    expect(loadSession(paths).summaryText).toBe("neu");
  });

  it("drops the waiting saves of every file on request", async () => {
    const files = [createPaths(), createPaths()];
    for (const paths of files) saveSettings(paths, settingsWith(2));
    const pending = files.map((paths) => saveSettingsAsync(paths, settingsWith(8)));
    cancelPendingAsyncSaves();
    await Promise.all(pending);
    expect(files.map((paths) => loadSettings(paths).maxParallel)).toEqual([2, 2]);
  });
});
