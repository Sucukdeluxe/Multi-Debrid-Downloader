import type { Dispatcher } from "undici";
import { API_BASE_URL, APP_VERSION, REQUEST_RETRIES } from "./constants";
import { fetchWithOptionalDispatcher } from "./network-proxy";
import { compactErrorText, isProxyConnectionFailureText, sleep } from "./utils";

const DEBRID_USER_AGENT = `MDD-Node-Downloader/${APP_VERSION}`;

export interface UnrestrictedLink {
  fileName: string;
  directUrl: string;
  fileSize: number | null;
  retriesUsed: number;
  skipTlsVerify?: boolean;
  bypassProxySegments?: boolean;
  sourceLabel?: string;
  sourceAccountId?: string;
  sourceAccountLabel?: string;
  sourceProxyIndex?: number;
  unlockedFromFairUse?: boolean;
}

const NON_RETRYABLE_API_ERRORS = new Set([
  "fair_usage_limit",
  "bandwidth_limit",
  "bandwidth_exceeded",
  "traffic_exhausted",
  "file_unavailable",
  "invalid_link",
  "bad_link",
  "unsupported_hoster",
  "hoster_unsupported",
  "hoster_not_supported",
  "hoster_unavailable",
  "hoster_maintenance",
  "hoster_temporarily_unavailable"
]);

function shouldRetryStatus(status: number, apiError = ""): boolean {
  if (status === 509) {
    return false;
  }
  if (apiError && NON_RETRYABLE_API_ERRORS.has(apiError.toLowerCase())) {
    return false;
  }
  return status === 429 || status >= 500;
}

function retryDelay(attempt: number): number {
  const base = Math.min(5000, 400 * 2 ** attempt);
  return Math.floor(base * (0.75 + Math.random() * 0.5));
}

function parseRetryAfterMs(value: string | null): number {
  const text = String(value || "").trim();
  if (!text) {
    return 0;
  }

  const asSeconds = Number(text);
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.min(120000, Math.floor(asSeconds * 1000));
  }

  const asDate = Date.parse(text);
  if (Number.isFinite(asDate)) {
    return Math.min(120000, Math.max(0, asDate - Date.now()));
  }

  return 0;
}

function retryDelayForResponse(response: Response, attempt: number): number {
  if (response.status !== 429) {
    return retryDelay(attempt);
  }
  const fromHeader = parseRetryAfterMs(response.headers.get("retry-after"));
  if (fromHeader > 0) {
    return fromHeader + Math.floor(Math.random() * Math.min(1000, Math.max(100, Math.floor(fromHeader * 0.15))));
  }
  return retryDelay(attempt);
}

function readHttpStatusFromErrorText(text: string): number {
  const match = String(text || "").match(/HTTP\s+(\d{3})/i);
  return match ? Number(match[1]) : 0;
}

function isRetryableErrorText(text: string): boolean {
  const status = readHttpStatusFromErrorText(text);
  if (status === 509) {
    return false;
  }
  if (status === 429 || status >= 500) {
    return true;
  }
  const lower = String(text || "").toLowerCase();
  return lower.includes("timeout")
    || isProxyConnectionFailureText(lower)
    || lower.includes("network")
    || lower.includes("fetch failed")
    || lower.includes("aborted")
    || lower.includes("econnreset")
    || lower.includes("enotfound")
    || lower.includes("etimedout")
    || lower.includes("html statt json");
}

function withTimeoutSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  if (!signal) {
    return AbortSignal.timeout(timeoutMs);
  }
  return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
}

async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await sleep(ms);
    return;
  }
  if (signal.aborted) {
    throw new Error("aborted");
  }
  await new Promise<void>((resolve, reject) => {
    let timer: NodeJS.Timeout | null = setTimeout(() => {
      timer = null;
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));

    const onAbort = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      signal.removeEventListener("abort", onAbort);
      reject(new Error("aborted"));
    };

    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function looksLikeHtmlResponse(contentType: string, body: string): boolean {
  const type = String(contentType || "").toLowerCase();
  if (type.includes("text/html") || type.includes("application/xhtml+xml")) {
    return true;
  }
  return /^\s*<(!doctype\s+html|html\b)/i.test(String(body || ""));
}

function parseErrorBody(status: number, body: string, contentType: string): RealDebridApiError {
  if (looksLikeHtmlResponse(contentType, body)) {
    return new RealDebridApiError(status, "html_response", null, "Real-Debrid lieferte HTML statt JSON");
  }
  if (String(contentType || "").toLowerCase().includes("json") || /^\s*\{/.test(body)) {
    try {
      const payload = JSON.parse(body) as Record<string, unknown>;
      const apiError = String(payload.error || "").trim();
      const codeValue = Number(payload.error_code ?? NaN);
      const apiErrorCode = Number.isFinite(codeValue) ? Math.floor(codeValue) : null;
      if (apiError || apiErrorCode !== null) {
        return new RealDebridApiError(status, apiError, apiErrorCode);
      }
    } catch {
    }
  }
  const clean = compactErrorText(body);
  return new RealDebridApiError(status, "", null, clean || `HTTP ${status}`);
}

export class RealDebridApiError extends Error {
  public readonly status: number;
  public readonly apiError: string;
  public readonly apiErrorCode: number | null;

  public constructor(status: number, apiError: string, apiErrorCode: number | null, fallbackMessage = "") {
    const normalizedError = String(apiError || "").trim();
    const codeText = apiErrorCode === null ? "" : ` (${apiErrorCode})`;
    super(fallbackMessage || `Real-Debrid HTTP ${status}: ${normalizedError || "API-Fehler"}${codeText}`);
    this.name = "RealDebridApiError";
    this.status = status;
    this.apiError = normalizedError;
    this.apiErrorCode = apiErrorCode;
  }
}

export class RealDebridClient {
  private token: string;
  private dispatcher: Dispatcher | null;
  private apiBaseUrl: string;

  public constructor(token: string, dispatcher: Dispatcher | null = null, apiBaseUrl = API_BASE_URL) {
    this.token = token;
    this.dispatcher = dispatcher;
    this.apiBaseUrl = apiBaseUrl;
  }

  public async unrestrictLink(link: string, signal?: AbortSignal): Promise<UnrestrictedLink> {
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= REQUEST_RETRIES; attempt += 1) {
      try {
        const body = new URLSearchParams({ link });
        const response = await fetchWithOptionalDispatcher(`${this.apiBaseUrl}/unrestrict/link`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.token}`,
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": DEBRID_USER_AGENT
          },
          body,
          signal: withTimeoutSignal(signal, 30000)
        }, this.dispatcher);

        const text = await response.text();
        const contentType = String(response.headers.get("content-type") || "");
        if (!response.ok) {
          const parsed = parseErrorBody(response.status, text, contentType);
          if (shouldRetryStatus(response.status, parsed.apiError) && attempt < REQUEST_RETRIES) {
            await sleepWithSignal(retryDelayForResponse(response, attempt), signal);
            continue;
          }
          throw parsed;
        }

        if (looksLikeHtmlResponse(contentType, text)) {
          throw new Error("Real-Debrid lieferte HTML statt JSON");
        }

        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(text) as Record<string, unknown>;
        } catch {
          throw new Error("Ungültige JSON-Antwort von Real-Debrid");
        }
        const directUrl = String(payload.download || payload.link || "").trim();
        if (!directUrl) {
          throw new Error("Unrestrict ohne Download-URL");
        }
        try {
          const parsedUrl = new URL(directUrl);
          if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
            throw new Error(`Ungültiges Download-URL-Protokoll (${parsedUrl.protocol})`);
          }
        } catch (urlError) {
          if (urlError instanceof Error && urlError.message.includes("Protokoll")) throw urlError;
          throw new Error("Real-Debrid Antwort enthält keine gültige Download-URL");
        }

        const fileName = String(payload.filename || "download.bin").trim() || "download.bin";
        const fileSizeRaw = Number(payload.filesize ?? NaN);
        return {
          fileName,
          directUrl,
          fileSize: Number.isFinite(fileSizeRaw) && fileSizeRaw > 0 ? Math.floor(fileSizeRaw) : null,
          retriesUsed: attempt - 1
        };
      } catch (error) {
        lastError = error;
        const lastErrorText = compactErrorText(error);
        if (signal?.aborted || (/aborted/i.test(lastErrorText) && !/timeout/i.test(lastErrorText))) {
          break;
        }
        if (error instanceof RealDebridApiError && !shouldRetryStatus(error.status, error.apiError)) {
          break;
        }
        if (attempt >= REQUEST_RETRIES || !isRetryableErrorText(lastErrorText)) {
          break;
        }
        await sleepWithSignal(retryDelay(attempt), signal);
      }
    }

    if (lastError instanceof Error) {
      throw lastError;
    }
    throw new Error(compactErrorText(lastError) || "Unrestrict fehlgeschlagen");
  }
}
