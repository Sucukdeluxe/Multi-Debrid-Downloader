const REJECTION_WINDOW_MS = 60_000;
const REJECTIONS_BEFORE_PAUSE = 3;
const LINK_REJECTIONS_BEFORE_SWITCH = 2;
const LINK_AVOID_MS = 5 * 60_000;
const PAUSE_STEPS_MS = [2, 4, 8, 10].map((minutes) => minutes * 60_000);

interface AccountRejections {
  recent: Array<{ at: number; link: string }>;
  lastAt: number;
  pausedUntil: number;
  pauses: number;
}

const rejectionsByAccount = new Map<string, AccountRejections>();
const rejectionsByLink = new Map<string, { accountId: string; count: number; at: number }>();

export function isRealDebridDownloadAccountPaused(accountId: string, now = Date.now()): boolean {
  return (rejectionsByAccount.get(accountId)?.pausedUntil || 0) > now;
}

export function refusesRealDebridDownload(accountId: string, link: string, now = Date.now()): boolean {
  if (isRealDebridDownloadAccountPaused(accountId, now)) return true;
  const rejected = rejectionsByLink.get(link);
  return Boolean(rejected && rejected.accountId === accountId && rejected.count >= LINK_REJECTIONS_BEFORE_SWITCH && now - rejected.at < LINK_AVOID_MS);
}

function noteLinkRejection(accountId: string, link: string, now: number): void {
  for (const [key, entry] of rejectionsByLink) {
    if (now - entry.at >= LINK_AVOID_MS) rejectionsByLink.delete(key);
  }
  const previous = rejectionsByLink.get(link);
  rejectionsByLink.set(link, { accountId, count: previous?.accountId === accountId ? previous.count + 1 : 1, at: now });
}

export function noteRealDebridDownloadRejection(accountId: string, link: string, startedAt: number, now = Date.now()): number {
  if (!accountId) return 0;
  noteLinkRejection(accountId, link, now);
  const state = rejectionsByAccount.get(accountId) || { recent: [], lastAt: 0, pausedUntil: 0, pauses: 0 };
  rejectionsByAccount.set(accountId, state);
  state.lastAt = Math.max(state.lastAt, now);
  if (startedAt < state.pausedUntil) return 0;
  state.recent = state.recent.filter((entry) => now - entry.at < REJECTION_WINDOW_MS);
  state.recent.push({ at: now, link });
  const repeated = state.recent.length >= REJECTIONS_BEFORE_PAUSE && new Set(state.recent.map((entry) => entry.link)).size > 1;
  if (state.pauses === 0 && !repeated) return 0;
  const pauseMs = PAUSE_STEPS_MS[Math.min(state.pauses, PAUSE_STEPS_MS.length - 1)];
  state.pausedUntil = now + pauseMs;
  state.pauses += 1;
  state.recent = [];
  return pauseMs;
}

export function noteRealDebridDownloadSuccess(accountId: string, link: string, startedAt: number): void {
  rejectionsByLink.delete(link);
  const state = rejectionsByAccount.get(accountId);
  if (state && startedAt >= state.lastAt) rejectionsByAccount.delete(accountId);
}

export function resetRealDebridDownloadRejections(): void {
  rejectionsByAccount.clear();
  rejectionsByLink.clear();
}

export function pruneRealDebridDownloadRejections(activeAccountIds: Set<string>): void {
  for (const accountId of rejectionsByAccount.keys()) {
    if (!activeAccountIds.has(accountId)) rejectionsByAccount.delete(accountId);
  }
}
