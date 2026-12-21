import { UnrestrictedLink } from "./realdebrid";
import { filenameFromUrl, looksLikeOpaqueFilename, sanitizeFilename } from "./utils";

export const DIRECT_HTTP_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MAX_DIRECT_REDIRECTS = 6;
const DIRECT_PROBE_TIMEOUT_MS = 15_000;

const RATE_LIMIT_OR_QUOTA_ERROR_RE = /fair[_\s-]*(?:usage|use)|real_debrid_file_cooldown|bandwidth[_\s-]*(?:limit|exceeded)|traffic[_\s-]*exhausted|tageslimit|daily[_\s-]*limit|quota|http\s*(?:429|440|503|509)\b|error[_\s-]*code[\s:=]*36\b|\bcooldown\b|aborted/i;

const DIRECT_BINARY_MIME_TYPES = new Set([
  "application/octet-stream",
  "binary/octet-stream",
  "application/force-download",
  "application/download",
  "application/x-download",
  "application/x-rar",
  "application/x-rar-compressed",
  "application/vnd.rar",
  "application/zip",
  "application/x-zip-compressed",
  "application/x-7z-compressed",
  "application/gzip",
  "application/x-gzip",
  "application/x-tar",
  "application/x-bzip2",
  "application/x-xz",
  "application/x-iso9660-image",
  "application/x-msdownload"
]);

export function shouldTryDirectHttpFallback(errorText: string): boolean {
  const text = String(errorText || "").trim();
  if (!text) {
    return true;
  }
  return !RATE_LIMIT_OR_QUOTA_ERROR_RE.test(text);
}

function parseDirectContentDispositionFilename(contentDisposition: string | null): string {
  if (!contentDisposition) {
    return "";
  }
  const encodedMatch = contentDisposition.match(/filename\*\s*=\s*([^;]+)/i);
  if (encodedMatch?.[1]) {
    let value = encodedMatch[1].trim();
    value = value.replace(/^[A-Za-z0-9._-]+(?:'[^']*)?'/, "");
    value = value.replace(/^['"]+|['"]+$/g, "");
    try {
      const decoded = decodeURIComponent(value).trim();
      if (decoded) {
        return decoded;
      }
    } catch {
      if (value) {
        return value;
      }
    }
  }
  const plainMatch = contentDisposition.match(/filename\s*=\s*([^;]+)/i);
  if (!plainMatch?.[1]) {
    return "";
  }
  return plainMatch[1].trim().replace(/^['"]+|['"]+$/g, "").trim();
}

function parseDirectContentRangeTotal(contentRange: string | null): number | null {
  if (!contentRange) {
    return null;
  }
  const match = contentRange.match(/bytes\s+\d+-\d+\/(\d+)/i);
  if (!match?.[1]) {
    return null;
  }
  const total = Number(match[1]);
  return Number.isFinite(total) && total > 0 ? Math.floor(total) : null;
}

function isDirectDownloadMimeType(baseMime: string): boolean {
  if (!baseMime || baseMime === "text/html" || baseMime === "application/xhtml+xml") {
    return false;
  }
  if (DIRECT_BINARY_MIME_TYPES.has(baseMime)) {
    return true;
  }
  return baseMime.startsWith("video/") || baseMime.startsWith("audio/");
}

function createProbeSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

export async function resolveDirectHttpDownload(
  link: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<UnrestrictedLink | null> {
  let initialParsed: URL;
  try {
    initialParsed = new URL(link);
  } catch {
    return null;
  }
  if (initialParsed.protocol !== "http:" && initialParsed.protocol !== "https:") {
    return null;
  }

  let currentUrl = initialParsed.toString();
  const visited = new Set<string>([currentUrl]);

  try {
    for (let redirectCount = 0; redirectCount <= MAX_DIRECT_REDIRECTS; redirectCount += 1) {
      if (signal?.aborted) {
        throw new Error("aborted:direct_http_probe");
      }
      const response = await fetchImpl(currentUrl, {
        method: "GET",
        redirect: "manual",
        headers: {
          "User-Agent": DIRECT_HTTP_USER_AGENT,
          Accept: "*/*",
          Range: "bytes=0-0"
        },
        signal: createProbeSignal(signal, DIRECT_PROBE_TIMEOUT_MS)
      });

      if (response.status >= 300 && response.status < 400) {
        const location = String(response.headers.get("location") || "").trim();
        await response.body?.cancel().catch(() => undefined);
        if (!location || redirectCount >= MAX_DIRECT_REDIRECTS) {
          return null;
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          return null;
        }
        if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
          return null;
        }
        const nextHref = nextUrl.toString();
        if (visited.has(nextHref)) {
          return null;
        }
        visited.add(nextHref);
        currentUrl = nextHref;
        continue;
      }

      const contentType = String(response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      const contentDisposition = response.headers.get("content-disposition");
      const contentRange = response.headers.get("content-range");
      const rawContentLength = Number(response.headers.get("content-length") || 0);
      await response.body?.cancel().catch(() => undefined);

      if (response.status !== 200 && response.status !== 206) {
        return null;
      }
      if (contentType === "text/html" || contentType === "application/xhtml+xml") {
        return null;
      }

      const fileSize = response.status === 206
        ? parseDirectContentRangeTotal(contentRange)
        : (Number.isFinite(rawContentLength) && rawContentLength > 0 ? Math.floor(rawContentLength) : null);
      if (fileSize === 0) {
        return null;
      }

      const hasAttachment = /(?:^|;)\s*attachment\b/i.test(String(contentDisposition || ""));
      const downloadable = hasAttachment
        || (isDirectDownloadMimeType(contentType) && ((fileSize !== null && fileSize > 0) || redirectCount > 0));
      if (!downloadable) {
        return null;
      }

      const rawDisposition = parseDirectContentDispositionFilename(contentDisposition).trim();
      const rawCurrent = filenameFromUrl(currentUrl).trim();
      const rawOriginal = filenameFromUrl(link).trim();
      const fromDisposition = rawDisposition ? sanitizeFilename(rawDisposition) : "";
      const fromCurrent = rawCurrent ? sanitizeFilename(rawCurrent) : "";
      const fromOriginal = rawOriginal ? sanitizeFilename(rawOriginal) : "";
      const candidates = [fromDisposition, fromCurrent, fromOriginal].filter(Boolean);
      const preferredName = candidates.find((candidate) => !looksLikeOpaqueFilename(candidate))
        || fromDisposition
        || fromOriginal
        || fromCurrent
        || "download.bin";
      const sourceHost = initialParsed.hostname.replace(/^www\./i, "");

      return {
        fileName: preferredName,
        directUrl: currentUrl,
        fileSize,
        retriesUsed: 0,
        bypassProxySegments: true,
        sourceLabel: sourceHost
      };
    }
    return null;
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    return null;
  }
}
