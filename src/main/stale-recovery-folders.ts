export const RAR_RECOVERY_FOLDER_PREFIX = "mdd-rar-recovery-";
const MAX_RECOVERY_FOLDER_AGE_MS = 24 * 60 * 60 * 1000;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function isAbandonedRecoveryFolder(
  folderName: string,
  modifiedAt: number,
  now: number,
  isAlive: (pid: number) => boolean = isProcessAlive
): boolean {
  if (!folderName.startsWith(RAR_RECOVERY_FOLDER_PREFIX)) return false;
  if (now - modifiedAt > MAX_RECOVERY_FOLDER_AGE_MS) return true;
  const owner = Number(folderName.slice(RAR_RECOVERY_FOLDER_PREFIX.length).match(/^(\d+)-/)?.[1]);
  return owner > 0 && !isAlive(owner);
}
