import { planArchiveSets, type ArchivePlan, type ArchivePlanItem } from "./archive-set-planner";

export type ArchivePlanner = (items: readonly ArchivePlanItem[], multiVolumeArchives?: ReadonlyMap<string, boolean>) => ArchivePlan;

interface PlannedPackage {
  items: readonly ArchivePlanItem[];
  headers: string;
  plan: ArchivePlan;
}

function isSameItem(left: ArchivePlanItem, right: ArchivePlanItem): boolean {
  return left.id === right.id
    && left.name === right.name
    && left.status === right.status
    && left.bytes === right.bytes
    && left.unclaimed === right.unclaimed
    && left.numberedByApp === right.numberedByApp
    && left.occupiesName === right.occupiesName;
}

function describeHeaders(multiVolumeArchives?: ReadonlyMap<string, boolean>): string {
  return multiVolumeArchives?.size ? JSON.stringify([...multiVolumeArchives]) : "";
}

export function createArchivePlanner(): ArchivePlanner {
  let planned: PlannedPackage | undefined;
  return (items, multiVolumeArchives) => {
    const headers = describeHeaders(multiVolumeArchives);
    const isUnchanged = planned !== undefined
      && planned.headers === headers
      && planned.items.length === items.length
      && planned.items.every((item, position) => isSameItem(item, items[position]));
    if (!isUnchanged) planned = { items: items.map((item) => ({ ...item })), headers, plan: planArchiveSets(items, { multiVolumeArchives }) };
    return planned!.plan;
  };
}
