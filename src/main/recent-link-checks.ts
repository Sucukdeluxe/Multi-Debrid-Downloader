const MAX_AGE_MS = 10 * 60_000;
const MAX_ENTRIES = 20_000;

export interface RecentOnlineLink {
  online: true;
  fileName: string;
  fileSizeBytes: number;
}

const recentOnlineLinks = new Map<string, RecentOnlineLink & { checkedAt: number }>();

export function rememberOnlineLink(url: string, fileName: string, fileSizeBytes: number | null, now = Date.now()): void {
  recentOnlineLinks.delete(url);
  if (!fileName || fileSizeBytes === null || fileSizeBytes <= 0) return;
  recentOnlineLinks.set(url, { online: true, fileName, fileSizeBytes, checkedAt: now });
  if (recentOnlineLinks.size > MAX_ENTRIES) {
    recentOnlineLinks.delete(recentOnlineLinks.keys().next().value!);
  }
}

export function recallOnlineLink(url: string, now = Date.now()): RecentOnlineLink | null {
  const known = recentOnlineLinks.get(url);
  if (!known) return null;
  if (now - known.checkedAt > MAX_AGE_MS) {
    recentOnlineLinks.delete(url);
    return null;
  }
  return { online: true, fileName: known.fileName, fileSizeBytes: known.fileSizeBytes };
}

export function clearRecentLinkChecks(): void {
  recentOnlineLinks.clear();
}
