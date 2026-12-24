const LINK_ERRORS = new Set(["bytes_limit_reached", "failed_generation", "unauthorized"]);

export function readLinkError(value: unknown): string {
  const reason = String(value || "").trim().toLowerCase();
  return LINK_ERRORS.has(reason) ? reason : "";
}

export function concernsOnlyTheLink(linkError: string): boolean {
  return Boolean(linkError) && linkError !== "unauthorized";
}

export class RealDebridDownloadBackoffError extends Error {
  readonly retryAfterMs: number;

  constructor(readonly status: number, retryAfter: string | number | null, now = Date.now(), readonly linkError = "") {
    super(`Real-Debrid Downloadserver: HTTP ${status}`);
    this.name = "RealDebridDownloadBackoffError";
    let delay = 0;
    if (typeof retryAfter === "number") {
      delay = Number.isFinite(retryAfter) ? retryAfter : 0;
    } else {
      const value = retryAfter?.trim() || "";
      delay = /^\d+(?:\.\d+)?$/.test(value)
        ? Number(value) * 1000
        : value ? Date.parse(value) - now : 0;
    }
    this.retryAfterMs = Number.isFinite(delay) ? Math.min(86_400_000, Math.max(0, Math.floor(delay))) : 0;
  }
}

export const MAX_REPRESENTATION_RELINKS = 2;

export class RealDebridRepresentationChangedError extends Error {
  constructor() {
    super("Real-Debrid Downloadserver: Datei während des Downloads geändert");
    this.name = "RealDebridRepresentationChangedError";
  }
}

export function shouldRelinkAfterRepresentationChange(provider: string | null | undefined, errorCode: string | undefined, relinksUsed: number): boolean {
  return provider === "realdebrid" && errorCode === "proxy_representation_changed" && relinksUsed < MAX_REPRESENTATION_RELINKS;
}

export function getRealDebridDownloadRetryDelay(
  error: RealDebridDownloadBackoffError,
  attempt: number,
  jitterFraction = Math.random()
): number {
  const base = error.status === 429 ? 30_000 : 5_000;
  const backoff = Math.min(60_000, base * 2 ** Math.max(0, Math.min(4, attempt - 1)));
  const floorMs = Math.max(backoff, error.retryAfterMs);
  const clampedJitter = Number.isFinite(jitterFraction) ? Math.max(0, Math.min(1, jitterFraction)) : 0;
  const jitterWindowMs = Math.min(5_000, Math.floor(floorMs * 0.2));
  return floorMs + Math.floor(jitterWindowMs * clampedJitter);
}
