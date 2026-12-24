const NUMBERED_VOLUME_COPY_RE = /^(.+\.(?:part\d+|zip|7z)) \((\d+)\)(\.[^.]+)$/i;

export function withoutVolumeCopyNumber(fileName: string): string {
  return String(fileName || "").replace(NUMBERED_VOLUME_COPY_RE, "$1$3");
}

export function volumeCopyNumber(fileName: string): string {
  return NUMBERED_VOLUME_COPY_RE.exec(String(fileName || ""))?.[2] ?? "";
}

export function volumeCopyRank(copyNumber: string, entryCopyNumber: string): number {
  if (copyNumber === entryCopyNumber) return -2;
  return copyNumber === "" ? -1 : Number(copyNumber);
}

export function isNumberedByApp(item: { fileName?: string; targetPath?: string }): boolean {
  const targetPath = String(item.targetPath || "");
  const nameStart = Math.max(targetPath.lastIndexOf("/"), targetPath.lastIndexOf("\\")) + 1;
  if (!targetPath.includes(" (", nameStart)) return false;
  const targetName = targetPath.slice(nameStart);
  return volumeCopyNumber(targetName) !== ""
    && withoutVolumeCopyNumber(targetName).toLowerCase() === String(item.fileName || "").toLowerCase();
}
