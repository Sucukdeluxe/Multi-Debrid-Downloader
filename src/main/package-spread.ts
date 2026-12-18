export interface PackageFocusCandidate<T> {
  packageId: string;
  item: T;
  priorityRank: number;
  hasProgress: boolean;
  completionRatio: number;
  activeCount: number;
  orderIndex: number;
}

export function choosePackageCandidate<T extends { packageId: string }>(candidates: readonly T[], activeCountByPackage: ReadonlyMap<string, number>): T | null {
  let chosen: T | null = null;
  let chosenActive = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const active = activeCountByPackage.get(candidate.packageId) || 0;
    if (active < chosenActive) {
      chosen = candidate;
      chosenActive = active;
      if (active === 0) break;
    }
  }
  return chosen;
}

function compareByProgressThenOrder<T>(a: PackageFocusCandidate<T>, b: PackageFocusCandidate<T>): number {
  if (b.completionRatio !== a.completionRatio) {
    return b.completionRatio - a.completionRatio;
  }
  return a.orderIndex - b.orderIndex;
}

function pickLeastActive<T>(candidates: readonly PackageFocusCandidate<T>[]): PackageFocusCandidate<T> | null {
  let chosen: PackageFocusCandidate<T> | null = null;
  for (const candidate of candidates) {
    if (!chosen || candidate.activeCount < chosen.activeCount) {
      chosen = candidate;
    }
  }
  return chosen;
}

export function chooseFocusedPackageCandidate<T>(
  candidates: readonly PackageFocusCandidate<T>[],
  options: {
    spread: boolean;
    maxActivePackages: number;
    activePackageIds: ReadonlySet<string>;
  }
): PackageFocusCandidate<T> | null {
  if (candidates.length === 0) {
    return null;
  }
  let topPriority = -Infinity;
  for (const candidate of candidates) {
    if (candidate.priorityRank > topPriority) {
      topPriority = candidate.priorityRank;
    }
  }
  const tier = candidates.filter((candidate) => candidate.priorityRank === topPriority);
  const windowLimit = Math.max(1, Math.floor(options.maxActivePackages) || 1);

  const started = tier.filter((candidate) => candidate.hasProgress);
  if (started.length > 0) {
    started.sort(compareByProgressThenOrder);
    if (!options.spread) {
      return started[0];
    }
    return pickLeastActive(started.slice(0, windowLimit));
  }

  const activeInTier = tier.filter((candidate) => candidate.activeCount > 0);
  if (!options.spread) {
    return activeInTier[0] || tier[0] || null;
  }

  if (options.activePackageIds.size >= windowLimit && activeInTier.length > 0) {
    return pickLeastActive(activeInTier);
  }
  return pickLeastActive(tier);
}
