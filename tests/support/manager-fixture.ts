import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultSettings } from "../../src/main/constants";
import { DownloadManager } from "../../src/main/download-manager";
import { cancelPendingAsyncSaves, createStoragePaths, emptySession } from "../../src/main/storage";
import type { AppSettings, DownloadItem, PackageEntry, SessionState } from "../../src/shared/types";

export interface ItemSpec extends Partial<DownloadItem> {
  id: string;
}

export interface PackageSpec extends Partial<PackageEntry> {
  id: string;
  items: ItemSpec[];
}

export interface ManagerFixture {
  root: string;
  outputDir: string;
  extractDir: string;
  session: SessionState;
  manager: DownloadManager;
  internal: any;
  item: (id: string) => DownloadItem;
  pkg: (id: string) => PackageEntry;
  file: (relativePath: string, content?: string | Buffer) => string;
}

const roots: string[] = [];
const managers: DownloadManager[] = [];

export function createTempRoot(prefix = "mdd-fixture-"): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

export async function disposeFixtures(): Promise<void> {
  for (const manager of managers.splice(0)) {
    manager.prepareForShutdown();
    await (manager as unknown as { cleanupQueue: Promise<unknown> }).cleanupQueue;
  }
  cancelPendingAsyncSaves();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

export async function waitUntil(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Bedingung wurde nicht rechtzeitig erfüllt");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

export function createManagerFixture(options: {
  packages?: PackageSpec[];
  settings?: Partial<AppSettings>;
  files?: Record<string, string | Buffer>;
  root?: string;
} = {}): ManagerFixture {
  const root = options.root || createTempRoot();
  const outputDir = path.join(root, "downloads");
  const extractDir = path.join(root, "extract");
  const now = Date.now();
  const session = emptySession();
  const file = (relativePath: string, content: string | Buffer = relativePath): string => {
    const target = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    return target;
  };
  for (const [relativePath, content] of Object.entries(options.files || {})) {
    file(relativePath, content);
  }
  for (const { items, ...spec } of options.packages || []) {
    const packageDir = spec.outputDir || path.join(outputDir, spec.id);
    session.packageOrder.push(spec.id);
    session.packages[spec.id] = {
      name: spec.id,
      outputDir: packageDir,
      extractDir: path.join(extractDir, spec.id),
      status: "queued",
      cancelled: false,
      enabled: true,
      createdAt: now,
      updatedAt: now,
      ...spec,
      itemIds: items.map((entry) => entry.id)
    };
    for (const entry of items) {
      const status = entry.status || "queued";
      const fileName = entry.fileName || `${entry.id}.rar`;
      const targetPath = entry.targetPath ?? (status === "completed" ? path.join(packageDir, fileName) : "");
      const bytes = targetPath && fs.existsSync(targetPath) ? fs.statSync(targetPath).size : 10;
      session.items[entry.id] = {
        packageId: spec.id,
        url: `https://hoster.example/${entry.id}`,
        provider: null,
        status,
        retries: 0,
        speedBps: 0,
        downloadedBytes: status === "completed" ? bytes : 0,
        totalBytes: bytes,
        progressPercent: status === "completed" ? 100 : 0,
        fileName,
        targetPath,
        resumable: true,
        attempts: 0,
        lastError: "",
        fullStatus: "Wartet",
        createdAt: now,
        updatedAt: now,
        ...entry
      };
    }
  }
  const manager = new DownloadManager(
    { ...defaultSettings(), token: "test-token", outputDir, extractDir, autoExtract: false, cleanupMode: "none", ...options.settings },
    session,
    createStoragePaths(path.join(root, "state"))
  );
  managers.push(manager);
  const internal = manager as unknown as { session: SessionState };
  return {
    root,
    outputDir,
    extractDir,
    session: internal.session,
    manager,
    internal,
    item: (id) => internal.session.items[id],
    pkg: (id) => internal.session.packages[id],
    file
  };
}
