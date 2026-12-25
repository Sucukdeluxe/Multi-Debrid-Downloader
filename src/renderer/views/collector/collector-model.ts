import { inspectCollectorCapacity, type CollectorAvailability, type CollectorLink, type CollectorPackage } from "../../../shared/collector";
import { sortHostersByCount } from "../../download-format";

export type { CollectorAvailability, CollectorLink, CollectorPackage } from "../../../shared/collector";
export type CollectorWorkspaceFilter = "all" | CollectorAvailability;

export interface CollectorWorkspaceFilterEntry {
  id: CollectorWorkspaceFilter;
  label: string;
  count: number;
}

export interface CollectorWorkspacePackageRow {
  id: string;
  name: string;
  links: CollectorLink[];
  allLinks: CollectorLink[];
  totalBytes: number;
  unknownSizeCount: number;
  onlineCount: number;
  offlineCount: number;
  unknownCount: number;
  totalCount: number;
  selectedCount: number;
  collapsed: boolean;
  addedAt: number;
  hosters: string[];
}

export interface CollectorWorkspaceViewModel {
  packages: CollectorWorkspacePackageRow[];
  packageCount: number;
  filters: CollectorWorkspaceFilterEntry[];
  filter: CollectorWorkspaceFilter;
  query: string;
  analyzing: boolean;
  error: string;
  empty: boolean;
  totalCount: number;
  selectedCount: number;
  visibleIds: string[];
  visibleTransferableIds: string[];
  selectedIds: string[];
  selectedTransferableIds: string[];
  animationsEnabled: boolean;
}

export interface CollectorMergeResult {
  packages: CollectorPackage[];
  addedLinks: number;
  duplicateLinks: number;
  enrichedLinks: number;
  persistenceDelta: CollectorPersistenceDelta;
}

export interface CollectorPersistenceLinkDelta {
  url: string;
  previousPackageId: string | null;
  previousLink: CollectorLink | null;
  nextPackageId: string | null;
  nextLink: CollectorLink | null;
}

export interface CollectorPersistencePackageDelta {
  package: Pick<CollectorPackage, "id" | "name" | "nameSource" | "addedAt">;
  linkCount: number;
}

export interface CollectorPersistenceDelta {
  links: CollectorPersistenceLinkDelta[];
  packages: CollectorPersistencePackageDelta[];
  removedPackageIds: string[];
  packageCount: number;
}

export type CollectorCapacityMergeResult = {
  ok: true;
  value: CollectorMergeResult;
} | {
  ok: false;
  packageCount: number;
  linkCount: number;
  message: string;
};

function collectorUrlKey(url: string): string {
  return url.trim();
}

function sameCollectorMetadata(left: CollectorLink, right: CollectorLink): boolean {
  return left.fileName === right.fileName
    && left.fileSizeBytes === right.fileSizeBytes
    && left.hoster === right.hoster
    && left.availability === right.availability
    && left.status === right.status;
}

function incomingCollectorMetadataDegrades(existing: CollectorLink, incoming: CollectorLink): boolean {
  return (existing.status !== "unknown" && incoming.status === "unknown")
    || (existing.availability !== "unknown" && incoming.availability === "unknown")
    || (existing.fileSizeBytes !== null && incoming.fileSizeBytes === null);
}

function mergeCollectorLinkMetadata(existing: CollectorLink, incoming: CollectorLink): CollectorLink {
  const preserveKnownName = existing.status === "ready" && incoming.status === "unknown";
  return {
    ...existing,
    ...incoming,
    id: existing.id,
    url: existing.url,
    fileName: preserveKnownName ? existing.fileName : (incoming.fileName || existing.fileName),
    fileSizeBytes: incoming.fileSizeBytes ?? existing.fileSizeBytes,
    hoster: incoming.hoster || existing.hoster,
    availability: incoming.availability === "unknown" ? existing.availability : incoming.availability,
    status: incoming.status === "unknown" ? existing.status : incoming.status,
    addedAt: Math.min(existing.addedAt, incoming.addedAt)
  };
}

function packageNameKey(name: string): string {
  return name.trim().toLocaleLowerCase("de");
}

interface CollectorPackageSummary {
  lowerName: string;
  totalBytes: number;
  unknownSizeCount: number;
  onlineCount: number;
  offlineCount: number;
  unknownCount: number;
  hosters: string[];
  linkIds: string[];
  transferableLinkIds: string[];
}

const collectorPackageSummaryCache = new WeakMap<CollectorPackage, CollectorPackageSummary>();
const collectorLinkSearchCache = new WeakMap<CollectorLink, string>();

function getCollectorPackageSummary(pkg: CollectorPackage): CollectorPackageSummary {
  const cached = collectorPackageSummaryCache.get(pkg);
  if (cached) return cached;
  let totalBytes = 0;
  let unknownSizeCount = 0;
  let onlineCount = 0;
  let offlineCount = 0;
  let unknownCount = 0;
  const hosterCounts = new Map<string, number>();
  const linkIds: string[] = [];
  const transferableLinkIds: string[] = [];
  for (let i = 0; i < pkg.links.length; i += 1) {
    const link = pkg.links[i];
    if (link.fileSizeBytes === null) unknownSizeCount += 1;
    else totalBytes += link.fileSizeBytes;
    if (link.availability === "online") onlineCount += 1;
    else if (link.availability === "offline") offlineCount += 1;
    else unknownCount += 1;
    if (link.hoster) hosterCounts.set(link.hoster, (hosterCounts.get(link.hoster) ?? 0) + 1);
    linkIds.push(link.id);
    if (link.availability !== "offline") transferableLinkIds.push(link.id);
  }
  const summary: CollectorPackageSummary = {
    lowerName: pkg.name.toLocaleLowerCase("de"),
    totalBytes,
    unknownSizeCount,
    onlineCount,
    offlineCount,
    unknownCount,
    hosters: sortHostersByCount(hosterCounts),
    linkIds,
    transferableLinkIds
  };
  collectorPackageSummaryCache.set(pkg, summary);
  return summary;
}

function getCollectorLinkSearchText(link: CollectorLink): string {
  let cached = collectorLinkSearchCache.get(link);
  if (cached === undefined) {
    cached = `${link.fileName}\n${link.url}\n${link.hoster}\n${link.status}\n${link.availability}`.toLocaleLowerCase("de");
    collectorLinkSearchCache.set(link, cached);
  }
  return cached;
}

export function mergeCollectorPackages(current: CollectorPackage[], incoming: CollectorPackage[]): CollectorMergeResult {
  const packages: CollectorPackage[] = current.slice();
  const clonedPackages = new Set<CollectorPackage>();
  const packageByName = new Map<string, CollectorPackage>();
  const existingByUrl = new Map<string, { pkg: CollectorPackage; link: CollectorLink }>();
  for (let i = 0; i < packages.length; i += 1) {
    const pkg = packages[i];
    packageByName.set(packageNameKey(pkg.name), pkg);
    for (let j = 0; j < pkg.links.length; j += 1) {
      const link = pkg.links[j];
      existingByUrl.set(collectorUrlKey(link.url), { pkg, link });
    }
  }
  const packageIndexByRef = new Map<CollectorPackage, number>();
  for (let i = 0; i < packages.length; i += 1) packageIndexByRef.set(packages[i], i);

  const ensureMutablePackage = (pkg: CollectorPackage): CollectorPackage => {
    if (clonedPackages.has(pkg)) return pkg;
    const clone: CollectorPackage = { ...pkg };
    const idx = packageIndexByRef.get(pkg);
    if (idx !== undefined) {
      packages[idx] = clone;
      packageIndexByRef.set(clone, idx);
    }
    packageByName.set(packageNameKey(clone.name), clone);
    clonedPackages.add(clone);
    return clone;
  };

  const replacements = new Map<CollectorLink, CollectorLink>();
  const movedLinks = new Set<CollectorLink>();
  const appendedLinks = new Map<CollectorPackage, CollectorLink[]>();
  const affectedPackages = new Set<CollectorPackage>();
  const packageAliases = new Map<CollectorPackage, CollectorPackage>();
  const resolvePackageRef = (pkg: CollectorPackage): CollectorPackage => packageAliases.get(pkg) ?? pkg;
  const mutablePackage = (pkg: CollectorPackage): CollectorPackage => {
    const resolved = resolvePackageRef(pkg);
    if (clonedPackages.has(resolved)) return resolved;
    const clone = ensureMutablePackage(resolved);
    packageAliases.set(pkg, clone);
    packageAliases.set(resolved, clone);
    const pending = appendedLinks.get(resolved);
    if (pending) {
      appendedLinks.delete(resolved);
      appendedLinks.set(clone, pending);
    }
    if (affectedPackages.has(resolved)) {
      affectedPackages.delete(resolved);
      affectedPackages.add(clone);
    }
    return clone;
  };
  const appendToPackage = (pkg: CollectorPackage, link: CollectorLink): void => {
    const links = appendedLinks.get(pkg);
    if (links) links.push(link);
    else appendedLinks.set(pkg, [link]);
  };
  const persistenceLinkDeltas = new Map<string, CollectorPersistenceLinkDelta>();
  const incomingUrls = new Set<string>();
  let addedLinks = 0;
  let duplicateLinks = 0;
  let enrichedLinks = 0;

  for (const incomingPackage of incoming) {
    for (const incomingLink of incomingPackage.links) {
      const urlKey = collectorUrlKey(incomingLink.url);
      if (!urlKey || incomingUrls.has(urlKey)) {
        duplicateLinks += 1;
        continue;
      }
      incomingUrls.add(urlKey);
      const existingRaw = existingByUrl.get(urlKey);
      const existing = existingRaw ? { pkg: resolvePackageRef(existingRaw.pkg), link: existingRaw.link } : undefined;
      const preserveExplicitPackage = existing?.pkg.nameSource === "explicit" && incomingPackage.nameSource === "inferred";
      const preserveRicherPackage = Boolean(existing
        && incomingPackage.nameSource === "inferred"
        && incomingCollectorMetadataDegrades(existing.link, incomingLink));
      const preserveExistingPackage = preserveExplicitPackage || preserveRicherPackage;
      const incomingPackageKey = packageNameKey(preserveExistingPackage && existing ? existing.pkg.name : incomingPackage.name);
      const upgradePackageIdentity = existing?.pkg.nameSource === "inferred" && incomingPackage.nameSource === "explicit";
      if (existing
        && packageNameKey(existing.pkg.name) === incomingPackageKey
        && !upgradePackageIdentity
        && sameCollectorMetadata(existing.link, incomingLink)) {
        duplicateLinks += 1;
        continue;
      }

      let target = packageByName.get(incomingPackageKey);
      if (!target) {
        target = {
          ...incomingPackage,
          name: preserveExistingPackage && existing ? existing.pkg.name : incomingPackage.name,
          nameSource: preserveExistingPackage && existing ? existing.pkg.nameSource : incomingPackage.nameSource,
          links: [],
          addedAt: incomingPackage.addedAt
        };
        packageIndexByRef.set(target, packages.length);
        packages.push(target);
        clonedPackages.add(target);
        packageByName.set(incomingPackageKey, target);
        affectedPackages.add(target);
      } else {
        target = mutablePackage(target);
      }
      if (incomingPackage.nameSource === "explicit" && target.nameSource !== "explicit") {
        target.nameSource = "explicit";
        affectedPackages.add(target);
      }

      if (existing) {
        const existingPkg = resolvePackageRef(existing.pkg);
        const enriched = mergeCollectorLinkMetadata(existing.link, incomingLink);
        if (target === existingPkg) replacements.set(existing.link, enriched);
        else {
          const mutableExistingPkg = mutablePackage(existingPkg);
          movedLinks.add(existing.link);
          appendToPackage(target, enriched);
          affectedPackages.add(mutableExistingPkg);
        }
        affectedPackages.add(target);
        target.addedAt = Math.min(target.addedAt, enriched.addedAt);
        existingByUrl.set(urlKey, { pkg: target, link: enriched });
        persistenceLinkDeltas.set(urlKey, {
          url: urlKey,
          previousPackageId: existingPkg.id,
          previousLink: existing.link,
          nextPackageId: target.id,
          nextLink: enriched
        });
        enrichedLinks += 1;
        continue;
      }

      const added = { ...incomingLink };
      appendToPackage(target, added);
      affectedPackages.add(target);
      target.addedAt = Math.min(target.addedAt, added.addedAt);
      existingByUrl.set(urlKey, { pkg: target, link: added });
      persistenceLinkDeltas.set(urlKey, {
        url: urlKey,
        previousPackageId: null,
        previousLink: null,
        nextPackageId: target.id,
        nextLink: added
      });
      addedLinks += 1;
    }
  }

  const finalPackages: CollectorPackage[] = [];
  const persistencePackages: CollectorPersistencePackageDelta[] = [];
  const removedPackageIds: string[] = [];
  for (let i = 0; i < packages.length; i += 1) {
    const pkg = packages[i];
    if (!affectedPackages.has(pkg)) {
      if (pkg.links.length > 0) finalPackages.push(pkg);
      continue;
    }
    const links: CollectorLink[] = [];
    for (let j = 0; j < pkg.links.length; j += 1) {
      const link = pkg.links[j];
      if (!movedLinks.has(link)) links.push(replacements.get(link) ?? link);
    }
    const appended = appendedLinks.get(pkg);
    if (appended) {
      for (let j = 0; j < appended.length; j += 1) links.push(appended[j]);
    }
    if (links.length === 0) {
      removedPackageIds.push(pkg.id);
      continue;
    }
    const finalPackage: CollectorPackage = { ...pkg, links };
    finalPackages.push(finalPackage);
    persistencePackages.push({
      package: {
        id: finalPackage.id,
        name: finalPackage.name,
        nameSource: finalPackage.nameSource,
        addedAt: finalPackage.addedAt
      },
      linkCount: finalPackage.links.length
    });
    for (let j = 0; j < links.length; j += 1) {
      const link = links[j];
      const delta = persistenceLinkDeltas.get(collectorUrlKey(link.url));
      if (!delta) continue;
      delta.nextPackageId = finalPackage.id;
      delta.nextLink = link;
    }
  }

  return {
    packages: finalPackages,
    addedLinks,
    duplicateLinks,
    enrichedLinks,
    persistenceDelta: {
      links: [...persistenceLinkDeltas.values()],
      packages: persistencePackages,
      removedPackageIds,
      packageCount: finalPackages.length
    }
  };
}

export function mergeCollectorEnrichment(current: CollectorPackage[], incoming: CollectorPackage[]): CollectorMergeResult {
  const currentUrls = new Set<string>();
  for (let i = 0; i < current.length; i += 1) {
    const links = current[i].links;
    for (let j = 0; j < links.length; j += 1) {
      currentUrls.add(collectorUrlKey(links[j].url));
    }
  }
  const retained: CollectorPackage[] = [];
  for (let i = 0; i < incoming.length; i += 1) {
    const pkg = incoming[i];
    const links = pkg.links.filter((link) => currentUrls.has(collectorUrlKey(link.url)));
    if (links.length > 0) retained.push({ ...pkg, links });
  }
  return mergeCollectorPackages(current, retained);
}

export function mergeCollectorPackagesWithinCapacity(
  current: CollectorPackage[],
  incoming: CollectorPackage[],
  enrichment = false
): CollectorCapacityMergeResult {
  const value = enrichment
    ? mergeCollectorEnrichment(current, incoming)
    : mergeCollectorPackages(current, incoming);
  const capacity = inspectCollectorCapacity(value.packages);
  return capacity.ok ? { ok: true, value } : capacity;
}

function retainAvailableCollectorIds(current: ReadonlySet<string>, availableIds: Iterable<string>): Set<string> {
  const available = new Set(availableIds);
  return new Set([...current].filter((id) => available.has(id)));
}

export function reconcileCollectorCollapsedPackageIds(
  current: Set<string>,
  previousPackages: CollectorPackage[],
  packages: CollectorPackage[],
  incoming: CollectorPackage[],
  collapseImported: boolean
): Set<string> {
  const incomingUrls = new Set(incoming.flatMap((pkg) => pkg.links.map((link) => collectorUrlKey(link.url))));
  const previousPackageByUrl = new Map<string, string>();
  const collapsedUrls = new Set<string>();
  for (const pkg of previousPackages) {
    for (const link of pkg.links) {
      const key = collectorUrlKey(link.url);
      previousPackageByUrl.set(key, pkg.id);
      if (current.has(pkg.id)) collapsedUrls.add(key);
    }
  }
  const next = new Set<string>();
  for (const pkg of packages) {
    const keys = pkg.links.map((link) => collectorUrlKey(link.url));
    const preservesCollapsedState = current.has(pkg.id) || keys.some((key) => collapsedUrls.has(key));
    const receivesImportedContent = collapseImported && keys.some((key) => {
      if (!incomingUrls.has(key)) return false;
      const previousPackageId = previousPackageByUrl.get(key);
      return !previousPackageId || previousPackageId !== pkg.id;
    });
    if (preservesCollapsedState || receivesImportedContent) next.add(pkg.id);
  }
  return next;
}

export function reconcileCollectorCollapsedPackageIdsWithPackages(
  current: ReadonlySet<string>,
  packages: readonly Pick<CollectorPackage, "id">[]
): Set<string> {
  return retainAvailableCollectorIds(current, packages.map((pkg) => pkg.id));
}

export function selectCollectorPackageLinks(current: Set<string>, pkg: Pick<CollectorPackage, "links">, selected: boolean): Set<string> {
  const next = new Set(current);
  for (const link of pkg.links) {
    if (selected) next.add(link.id);
    else next.delete(link.id);
  }
  return next;
}

export function setCollectorVisibleSelection(current: ReadonlySet<string>, visibleIds: readonly string[], selected: boolean): Set<string> {
  const next = new Set(current);
  for (const id of visibleIds) {
    if (selected) next.add(id);
    else next.delete(id);
  }
  return next;
}

export function reconcileCollectorSelectionWithPackages(
  current: ReadonlySet<string>,
  packages: readonly Pick<CollectorPackage, "links">[]
): Set<string> {
  return retainAvailableCollectorIds(current, packages.flatMap((pkg) => pkg.links.map((link) => link.id)));
}

export function buildCollectorTransferPackages(packages: CollectorPackage[], selectedIds: Set<string>): CollectorPackage[] {
  return packages.flatMap((pkg) => {
    const links = pkg.links.filter((link) => selectedIds.has(link.id));
    return links.length > 0 ? [{ ...pkg, links }] : [];
  });
}

export function removeCollectorLinks(packages: CollectorPackage[], removedIds: Set<string>): CollectorPackage[] {
  return packages.flatMap((pkg) => {
    const links = pkg.links.filter((link) => !removedIds.has(link.id));
    return links.length > 0 ? [{ ...pkg, links }] : [];
  });
}

export function reconcileCollectorSelectionAfterRemoval(
  selectedIds: ReadonlySet<string>,
  removedIds: ReadonlySet<string>
): Set<string> {
  return new Set([...selectedIds].filter((id) => !removedIds.has(id)));
}

function filterCollectorLink(link: CollectorLink, filter: CollectorWorkspaceFilter): boolean {
  return filter === "all" || link.availability === filter;
}

function collectorLinkMatchesQuery(link: CollectorLink, query: string): boolean {
  if (!query) return true;
  return getCollectorLinkSearchText(link).includes(query);
}

export function buildCollectorWorkspaceViewModel(
  packages: CollectorPackage[],
  filter: CollectorWorkspaceFilter,
  query: string,
  analyzing: boolean,
  selectedIds: string[],
  collapsedPackageIds: string[],
  error = "",
  animationsEnabled = true
): CollectorWorkspaceViewModel {
  const selected = selectedIds.length > 0 ? new Set(selectedIds) : null;
  const collapsed = collapsedPackageIds.length > 0 ? new Set(collapsedPackageIds) : null;
  const normalizedQuery = query.trim().toLocaleLowerCase("de");
  const isAllFilter = filter === "all";
  const hasQuery = normalizedQuery.length > 0;
  let totalCount = 0;
  let onlineTotal = 0;
  let unknownTotal = 0;
  let offlineTotal = 0;
  const rows: CollectorWorkspacePackageRow[] = [];
  const visibleIds: string[] = [];
  const visibleSelectedIds: string[] = [];
  const visibleTransferableIds: string[] = [];
  const selectedTransferableIds: string[] = [];

  for (let i = 0; i < packages.length; i += 1) {
    const pkg = packages[i];
    const summary = getCollectorPackageSummary(pkg);
    totalCount += pkg.links.length;
    onlineTotal += summary.onlineCount;
    unknownTotal += summary.unknownCount;
    offlineTotal += summary.offlineCount;

    const packageMatches = !hasQuery || summary.lowerName.includes(normalizedQuery);
    let visibleLinks: CollectorLink[];
    if (isAllFilter && packageMatches) {
      visibleLinks = pkg.links;
    } else {
      visibleLinks = [];
      for (let j = 0; j < pkg.links.length; j += 1) {
        const link = pkg.links[j];
        if (filterCollectorLink(link, filter) && (packageMatches || collectorLinkMatchesQuery(link, normalizedQuery))) {
          visibleLinks.push(link);
        }
      }
    }
    if (visibleLinks.length === 0) continue;

    let selectedCount = 0;
    if (visibleLinks === pkg.links && selected === null) {
      for (let j = 0; j < summary.linkIds.length; j += 1) visibleIds.push(summary.linkIds[j]);
      for (let j = 0; j < summary.transferableLinkIds.length; j += 1) visibleTransferableIds.push(summary.transferableLinkIds[j]);
    } else {
      for (let j = 0; j < visibleLinks.length; j += 1) {
        const link = visibleLinks[j];
        const id = link.id;
        visibleIds.push(id);
        const isSelected = selected !== null && selected.has(id);
        if (isSelected) {
          selectedCount += 1;
          visibleSelectedIds.push(id);
        }
        if (link.availability !== "offline") {
          visibleTransferableIds.push(id);
          if (isSelected) selectedTransferableIds.push(id);
        }
      }
    }

    rows.push({
      id: pkg.id,
      name: pkg.name,
      links: visibleLinks,
      allLinks: pkg.links,
      totalBytes: summary.totalBytes,
      unknownSizeCount: summary.unknownSizeCount,
      onlineCount: summary.onlineCount,
      offlineCount: summary.offlineCount,
      unknownCount: summary.unknownCount,
      totalCount: pkg.links.length,
      selectedCount,
      collapsed: collapsed !== null && collapsed.has(pkg.id),
      addedAt: pkg.addedAt,
      hosters: summary.hosters
    });
  }

  return {
    packages: rows,
    packageCount: packages.length,
    filters: [
      { id: "all", label: "Alle", count: totalCount },
      { id: "online", label: "Online", count: onlineTotal },
      { id: "unknown", label: "Ungeprüft", count: unknownTotal },
      { id: "offline", label: "Offline", count: offlineTotal }
    ],
    filter,
    query,
    analyzing,
    error,
    empty: rows.length === 0,
    totalCount,
    selectedCount: visibleSelectedIds.length,
    visibleIds,
    visibleTransferableIds,
    selectedIds: visibleSelectedIds,
    selectedTransferableIds,
    animationsEnabled
  };
}
