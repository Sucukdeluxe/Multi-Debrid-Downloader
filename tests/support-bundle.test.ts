import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, describe, expect, it } from "vitest";
import { buildSupportBundle } from "../src/main/support-bundle";
import { createStoragePaths, emptySession, loadSession } from "../src/main/storage";
import type { DownloadManager } from "../src/main/download-manager";
import type { NotificationSupportPayload } from "../src/main/support-data";
import type { SessionState } from "../src/shared/types";

const tempDirs: string[] = [];
const legacyManifestFile = ["debug_", "a", "i", "_manifest.json"].join("");

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {  }
  }
});

function fakeManager(session: SessionState = emptySession()): DownloadManager {
  const snapshot = {
    stats: {},
    session,
    speedText: "",
    etaText: "",
    canStart: false,
    canStop: false,
    canPause: false
  };
  return {
    getSnapshot: () => snapshot,
    getPackageLogPath: () => null,
    getItemLogPath: () => null
  } as unknown as DownloadManager;
}

describe("buildSupportBundle (async, non-blocking)", () => {
  it("returns a Promise and produces a valid zip with overview + a real on-disk file", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-bundle-"));
    tempDirs.push(root);
    fs.writeFileSync(path.join(root, "debug_host.txt"), "host-info-test", "utf8");
    fs.writeFileSync(path.join(root, "debug_support_manifest.json"), JSON.stringify({ purpose: "support" }), "utf8");
    fs.writeFileSync(path.join(root, legacyManifestFile), JSON.stringify({ purpose: "legacy" }), "utf8");

    const promise = buildSupportBundle(fakeManager(), root, { hostDiagnosticsMode: "none" });
    expect(promise).toBeInstanceOf(Promise);

    const buffer = await promise;
    expect(Buffer.isBuffer(buffer)).toBe(true);
    expect(buffer.length).toBeGreaterThan(0);

    const entries = new AdmZip(buffer).getEntries().map((e) => e.entryName);
    expect(entries).toContain("overview/meta.json");
    expect(entries).toContain("overview/settings.json");
    expect(entries).toContain("runtime/debug_host.txt");
    expect(entries).toContain("runtime/debug_support_manifest.json");
    expect(entries).toContain("overview/support-manifest.json");
    expect(entries).not.toContain(`runtime/${legacyManifestFile}`);
    expect(entries).not.toContain(["overview/", "a", "i-manifest.json"].join(""));

    const hostEntry = new AdmZip(buffer).getEntry("runtime/debug_host.txt");
    expect(hostEntry?.getData().toString("utf8")).toBe("host-info-test");
  });

  it("contains the typed status of links and the progress of packages", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-bundle-typed-"));
    tempDirs.push(root);
    const session = emptySession();
    session.packageOrder = ["show"];
    session.packages.show = {
      id: "show", name: "Show", outputDir: root, extractDir: root, status: "extracting", itemIds: ["a"], cancelled: false, enabled: true,
      postProcess: { phase: "extracting", percent: 40 }, postProcessLabel: "Entpacken - 40%", extractProgress: { percent: 40, completed: 2, active: 1, total: 5 }, createdAt: 1, updatedAt: 1
    };
    session.items.a = {
      id: "a", packageId: "show", url: "https://hoster.example/a", provider: null, status: "completed", retries: 0, speedBps: 0, downloadedBytes: 1, totalBytes: 1,
      progressPercent: 100, fileName: "a.rar", targetPath: "", resumable: true, attempts: 1, lastError: "", fullStatus: "Entpacken wartet", statusInfo: { phase: "extract_queued" }, completedAt: 5, createdAt: 1, updatedAt: 1
    };

    const zip = new AdmZip(await buildSupportBundle(fakeManager(session), root, { hostDiagnosticsMode: "none" }));
    const content = zip.getEntries().filter((entry) => entry.entryName.startsWith("overview/")).map((entry) => entry.getData().toString("utf8").replace(/\s+/g, "")).join("");

    expect(content).toContain('"statusInfo":{"phase":"extract_queued"}');
    expect(content).toContain('"postProcess":{"phase":"extracting","percent":40}');
    expect(content).toContain('"extractProgress":{"percent":40,"completed":2,"active":1,"total":5}');
  });

  it("does not block the event loop while building (a concurrent timer still fires)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-bundle-"));
    tempDirs.push(root);

    let timerFired = false;
    const timer = setTimeout(() => { timerFired = true; }, 0);
    await buildSupportBundle(fakeManager(), root, { hostDiagnosticsMode: "none" });
    clearTimeout(timer);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(timerFired).toBe(true);
  });

  it("writes only the safe notification aggregate and excludes its runtime files", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-bundle-notifications-"));
    tempDirs.push(root);
    const paths = createStoragePaths(root);
    fs.writeFileSync(paths.notificationOutboxFile, "PRIVATE_OUTBOX_RUNTIME_PAYLOAD", "utf8");
    fs.writeFileSync(paths.notificationHealthFile, "PRIVATE_HEALTH_RUNTIME_PAYLOAD", "utf8");
    const notificationStatus: NotificationSupportPayload & Record<string, unknown> = {
      queued: 7,
      lastSuccessAt: 1_700_000_000_000,
      incidentType: "scheduler",
      incidentAgeMs: 45_000,
      events: [{ payload: "PRIVATE_EVENT_PAYLOAD" }],
      url: "https://private.example.test/webhook",
      mention: "@private"
    };

    const buffer = await buildSupportBundle(fakeManager(), root, { hostDiagnosticsMode: "none", notificationStatus });
    const zip = new AdmZip(buffer);
    const entry = zip.getEntry("overview/notifications.json");
    const payload = JSON.parse(entry?.getData().toString("utf8") || "null");
    const serializedEntries = zip.getEntries().map((item) => item.getData().toString("utf8")).join("\n");

    expect(payload).toEqual({
      queued: 7,
      lastSuccessAt: 1_700_000_000_000,
      incidentType: "scheduler",
      incidentAgeMs: 45_000
    });
    expect(zip.getEntries().map((item) => item.entryName)).not.toContain(path.basename(paths.notificationOutboxFile));
    expect(zip.getEntries().map((item) => item.entryName)).not.toContain(path.basename(paths.notificationHealthFile));
    expect(serializedEntries).not.toMatch(/PRIVATE_|https:\/\/private|@private/);
  });

  it("excludes legacy raw package failure details after loading persisted sessions", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rd-bundle-package-telemetry-"));
    tempDirs.push(root);
    const paths = createStoragePaths(root);
    const legacySession = emptySession();
    legacySession.packageOrder = ["pkg-private"];
    legacySession.packages["pkg-private"] = {
      id: "pkg-private",
      name: "Support diagnostics",
      outputDir: path.join(root, "downloads"),
      extractDir: path.join(root, "extract"),
      status: "failed",
      itemIds: [],
      cancelled: false,
      enabled: true,
      archiveOperations: [{
        id: "archive-private",
        name: "private.rar",
        itemIds: [],
        partCount: 1,
        startedAt: 1_000,
        completedAt: 2_000,
        durationMs: 1_000,
        status: "failed",
        errorCategory: "ARCHIVE_PRIVATE C:\\Users\\Alice\\private.rar https://private.example.test/archive"
      }],
      remuxOperations: [{
        id: "remux-private",
        fileName: "private.mkv",
        startedAt: 2_000,
        completedAt: 3_000,
        durationMs: 1_000,
        status: "failed",
        errorCategory: "REMUX_PRIVATE C:\\Users\\Alice\\private.mkv https://private.example.test/remux"
      }],
      cleanupErrorCategory: "CLEANUP_PRIVATE C:\\Users\\Alice\\private.rar https://private.example.test/cleanup",
      outputCount: 7,
      createdAt: 1_000,
      updatedAt: 3_000
    };
    fs.writeFileSync(paths.sessionFile, JSON.stringify(legacySession), "utf8");

    const buffer = await buildSupportBundle(fakeManager(loadSession(paths)), root, { hostDiagnosticsMode: "none" });
    const zip = new AdmZip(buffer);
    const payload = JSON.parse(zip.getEntry("overview/packages.json")?.getData().toString("utf8") || "null");
    const serializedEntries = zip.getEntries().map((entry) => entry.getData().toString("utf8")).join("\n");

    expect(payload).toEqual({
      count: 1,
      packages: [expect.objectContaining({
        name: "Support diagnostics",
        outputCount: 7,
        archiveOperations: [expect.objectContaining({ errorCategory: "Entpacken" })],
        remuxOperations: [expect.objectContaining({ errorCategory: "Remux" })],
        cleanupErrorCategory: "Cleanup"
      })]
    });
    expect(serializedEntries).not.toMatch(/ARCHIVE_PRIVATE|REMUX_PRIVATE|CLEANUP_PRIVATE|private\.example\.test/);
  });
});
