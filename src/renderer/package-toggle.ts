import { itemStatusText, resolveItemStatus } from "../shared/status-format";
import type { ItemStatusInfo } from "../shared/status-model";
import type { DownloadItem, PackageEntry, UiSnapshot } from "../shared/types";

const PACKAGE_STOPPED: ItemStatusInfo = { phase: "package_stopped" };
const QUEUED: ItemStatusInfo = { phase: "queued" };

function togglePackageItem(item: DownloadItem, enabled: boolean, now: number): DownloadItem {
  if (enabled) {
    return item.status === "queued" && resolveItemStatus(item).phase === "package_stopped"
      ? { ...item, statusInfo: QUEUED, fullStatus: itemStatusText(QUEUED), updatedAt: now }
      : item;
  }
  return item.status === "queued" || item.status === "reconnect_wait"
    ? { ...item, status: "queued", speedBps: 0, statusInfo: PACKAGE_STOPPED, fullStatus: itemStatusText(PACKAGE_STOPPED), updatedAt: now }
    : item;
}

function togglePackageEntry(pkg: PackageEntry, now: number): PackageEntry {
  if (pkg.enabled) {
    const status = pkg.status === "downloading" || pkg.status === "extracting" ? "paused" : pkg.status;
    return { ...pkg, enabled: false, status, postProcess: undefined, postProcessLabel: undefined, updatedAt: now };
  }
  return { ...pkg, enabled: true, status: pkg.status === "paused" ? "queued" : pkg.status, updatedAt: now };
}

export function togglePackageInSnapshot(snapshot: UiSnapshot, packageId: string, now = Date.now()): UiSnapshot {
  const pkg = snapshot.session.packages[packageId];
  if (!pkg) return snapshot;
  const nextPackage = togglePackageEntry(pkg, now);
  const items = { ...snapshot.session.items };
  for (const itemId of pkg.itemIds) {
    if (items[itemId]) items[itemId] = togglePackageItem(items[itemId], nextPackage.enabled, now);
  }
  return {
    ...snapshot,
    session: { ...snapshot.session, items, packages: { ...snapshot.session.packages, [packageId]: nextPackage }, updatedAt: now }
  };
}

export function restorePackageInSnapshot(snapshot: UiSnapshot, confirmed: UiSnapshot | null, packageId: string): UiSnapshot {
  const pkg = confirmed?.session.packages[packageId];
  if (!confirmed || !pkg || !snapshot.session.packages[packageId]) return snapshot;
  const items = { ...snapshot.session.items };
  for (const itemId of pkg.itemIds) {
    const item = confirmed.session.items[itemId];
    if (item && items[itemId]) items[itemId] = item;
  }
  return {
    ...snapshot,
    session: { ...snapshot.session, items, packages: { ...snapshot.session.packages, [packageId]: pkg } }
  };
}

const CONFIRMED_TOGGLE_LIFETIME_MS = 2_000;

interface PendingToggle {
  id: number;
  enabled: boolean;
  confirmedAt: number | null;
}

export function createPackageToggleState(now: () => number = Date.now) {
  let requestId = 0;
  const pending = new Map<string, PendingToggle>();

  const isSettled = (toggle: PendingToggle, enabled: boolean): boolean => toggle.confirmedAt !== null
    && (toggle.enabled === enabled || now() - toggle.confirmedAt > CONFIRMED_TOGGLE_LIFETIME_MS);

  const project = (snapshot: UiSnapshot): UiSnapshot => {
    let projected = snapshot;
    for (const [packageId, toggle] of pending) {
      const pkg = projected.session.packages[packageId];
      if (pkg && pkg.enabled !== toggle.enabled) projected = togglePackageInSnapshot(projected, packageId);
    }
    return projected;
  };

  return {
    begin(packageId: string, enabled: boolean): number {
      requestId += 1;
      pending.set(packageId, { id: requestId, enabled, confirmedAt: null });
      return requestId;
    },
    confirm(packageId: string, id: number): void {
      const toggle = pending.get(packageId);
      if (toggle?.id === id) toggle.confirmedAt = now();
    },
    reject(packageId: string, id: number): boolean {
      return pending.get(packageId)?.id === id && pending.delete(packageId);
    },
    project,
    accept(snapshot: UiSnapshot): UiSnapshot {
      for (const [packageId, toggle] of pending) {
        const pkg = snapshot.session.packages[packageId];
        if (!pkg || isSettled(toggle, pkg.enabled)) pending.delete(packageId);
      }
      return project(snapshot);
    }
  };
}
