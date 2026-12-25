import crypto from "node:crypto";
import path from "node:path";
import type {
  CollectorEnrichmentRequest,
  CollectorInspectionResult,
  CollectorLink,
  CollectorPackage,
  CollectorTextPreparationRequest
} from "../shared/collector";
import { COLLECTOR_MAX_NAME_LENGTH, serializeCollectorPackages } from "../shared/collector";
import { extractHosterFromUrl } from "../shared/hoster";
import type { AppSettings, ParsedPackageInput } from "../shared/types";
import {
  checkDdownloadOnline,
  checkOneFichierLinks,
  checkRapidgatorOnline,
  DDOWNLOAD_CHECK_CONCURRENCY,
  DebridService,
  isDdownloadLink,
  isOneFichierLink,
  RAPIDGATOR_CHECK_CONCURRENCY,
  type OneFichierCheckResult
} from "./debrid";
import { importDlcContainers } from "./container";
import { parseCollectorQueueExport } from "./collector-import";
import { parseCollectorInput } from "./link-parser";
import { rememberOnlineLink } from "./recent-link-checks";
import { filenameFromUrl, isHttpLink, looksLikeOpaqueFilename, sanitizeFilename } from "./utils";

function normalizeCollectorName(value: string): string {
  const sanitized = sanitizeFilename(value);
  return sanitized.length <= COLLECTOR_MAX_NAME_LENGTH
    ? sanitized
    : sanitizeFilename(sanitized.slice(0, COLLECTOR_MAX_NAME_LENGTH));
}

export interface CollectorInspectionDependencies {
  checkDdownload?: typeof checkDdownloadOnline;
  checkOneFichier?: (links: string[]) => Promise<Map<string, OneFichierCheckResult>>;
  checkRapidgator?: typeof checkRapidgatorOnline;
  resolveFilenames?: (links: string[], onResolved?: (link: string, fileName: string) => void) => Promise<Map<string, string>>;
  importContainers?: typeof importDlcContainers;
}

function collectorProgressResult(packages: CollectorPackage[], urls: ReadonlySet<string>): CollectorInspectionResult {
  const fragments = packages.flatMap((pkg) => {
    const links = pkg.links.filter((link) => urls.has(link.url)).map((link) => ({ ...link }));
    return links.length > 0 ? [{ ...pkg, links }] : [];
  });
  return { packages: regroupEnrichedPackages(fragments), invalidCount: 0, duplicateCount: 0 };
}

function createCollectorProgressEmitter(
  packages: CollectorPackage[],
  onProgress?: (result: CollectorInspectionResult) => void
): { queue: (url: string) => void; flush: () => void } {
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = (): void => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!onProgress || pending.size === 0) return;
    const urls = new Set(pending);
    pending.clear();
    onProgress(collectorProgressResult(packages, urls));
  };
  return {
    queue: (url) => {
      if (!onProgress) return;
      pending.add(url);
      if (!timer) timer = setTimeout(flush, 100);
    },
    flush
  };
}

interface PreparedSourceLink {
  url: string;
  fileName: string;
  explicitFileName: boolean;
  addedAt: number;
}

function stableId(prefix: "package" | "link", value: string): string {
  return `${prefix}-${crypto.createHash("sha256").update(value).digest("hex").slice(0, 24)}`;
}

function readableHosterName(hoster: string): string {
  if (hoster === "1fichier") return "1Fichier";
  if (hoster === "rapidgator") return "RapidGator";
  if (hoster === "ddownload") return "DDownload";
  return hoster ? hoster.charAt(0).toLocaleUpperCase("de") + hoster.slice(1) : "Gesammelte Links";
}

export function inferCollectorPackageName(fileName: string, hoster: string): string {
  const safeName = normalizeCollectorName(fileName || "");
  if (!safeName || looksLikeOpaqueFilename(safeName)) return readableHosterName(hoster);
  const patterns = [
    /^(.*)\.part\d+\.rar$/i,
    /^(.*)\.pa?r?t?\.?\d+.*?\.rar$/i,
    /^(.*)\.r\d{2,3}$/i,
    /^(.*)\.(?:7z|zip)\.\d{3}$/i,
    /^(.*)\.part\d+$/i
  ];
  for (const pattern of patterns) {
    const match = safeName.match(pattern);
    if (match?.[1]?.trim()) return normalizeCollectorName(match[1]);
  }
  const stem = path.parse(safeName).name.trim();
  return normalizeCollectorName(stem || readableHosterName(hoster));
}

function countInputLines(rawText: string): { invalidCount: number; duplicateCount: number } {
  const seen = new Set<string>();
  let invalidCount = 0;
  let duplicateCount = 0;
  for (const rawLine of String(rawText || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^#\s*(?:package|file)\s*:/i.test(line)) continue;
    if (!isHttpLink(line)) {
      invalidCount += 1;
      continue;
    }
    if (seen.has(line)) duplicateCount += 1;
    else seen.add(line);
  }
  return { invalidCount, duplicateCount };
}

function packageId(links: CollectorLink[]): string {
  return stableId("package", links.map((link) => link.url).sort().join("\n"));
}

function preparePackages(packages: ParsedPackageInput[], addedAt: number, nameSource: CollectorPackage["nameSource"]): CollectorPackage[] {
  const seen = new Set<string>();
  const prepared: CollectorPackage[] = [];
  for (const pkg of packages) {
    const links: CollectorLink[] = [];
    for (let index = 0; index < pkg.links.length; index += 1) {
      const url = String(pkg.links[index] || "").trim();
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const explicitFileName = normalizeCollectorName(String(pkg.fileNames?.[index] || "").trim());
      const fileName = explicitFileName || normalizeCollectorName(filenameFromUrl(url));
      links.push({
        id: stableId("link", url),
        url,
        fileName,
        fileSizeBytes: null,
        hoster: extractHosterFromUrl(url),
        availability: "unknown",
        status: explicitFileName || (fileName && !looksLikeOpaqueFilename(fileName)) ? "ready" : "unknown",
        addedAt
      });
    }
    if (links.length === 0) continue;
    const name = normalizeCollectorName(pkg.name || inferCollectorPackageName(links[0].fileName, links[0].hoster));
    prepared.push({ id: packageId(links), name, nameSource, links, addedAt });
  }
  return prepared;
}

export function prepareCollectorText(request: CollectorTextPreparationRequest): CollectorInspectionResult {
  const queueExport = parseCollectorQueueExport(request.rawText);
  if (queueExport) {
    return {
      packages: preparePackages(queueExport, request.addedAt, "explicit"),
      invalidCount: 0,
      duplicateCount: 0
    };
  }
  const parsed = parseCollectorInput(request.rawText, "");
  const nameSource = /^#\s*package\s*:/im.test(request.rawText) ? "explicit" : "inferred";
  return {
    packages: preparePackages(parsed, request.addedAt, nameSource),
    ...countInputLines(request.rawText)
  };
}

export async function prepareCollectorContainers(
  filePaths: string[],
  addedAt: number,
  dependencies: Pick<CollectorInspectionDependencies, "importContainers"> = {}
): Promise<CollectorInspectionResult> {
  const importContainers = dependencies.importContainers ?? importDlcContainers;
  const packages = await importContainers(filePaths);
  return { packages: preparePackages(packages, addedAt, "explicit"), invalidCount: 0, duplicateCount: 0 };
}

async function runWithConcurrency<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let index = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (index < items.length) {
      const current = items[index];
      index += 1;
      await worker(current);
    }
  });
  await Promise.all(runners);
}

function regroupEnrichedPackages(packages: CollectorPackage[]): CollectorPackage[] {
  const explicit = packages.filter((pkg) => pkg.nameSource === "explicit").map((pkg) => ({
    ...pkg,
    links: pkg.links.map((link) => ({ ...link }))
  }));
  const groups = new Map<string, CollectorLink[]>();
  for (const link of packages.filter((pkg) => pkg.nameSource === "inferred").flatMap((pkg) => pkg.links)) {
    const name = inferCollectorPackageName(link.fileName, link.hoster);
    const key = name.toLocaleLowerCase("de");
    const links = groups.get(key) ?? [];
    links.push({ ...link });
    groups.set(key, links);
  }
  const inferred = Array.from(groups.entries()).map(([key, links]) => {
    const name = inferCollectorPackageName(links[0].fileName, links[0].hoster);
    return {
      id: packageId(links),
      name: name || key,
      nameSource: "inferred" as const,
      links,
      addedAt: Math.min(...links.map((link) => link.addedAt))
    };
  });
  return [...explicit, ...inferred];
}

export async function enrichCollectorPackages(
  request: CollectorEnrichmentRequest,
  settings: AppSettings,
  dependencies: CollectorInspectionDependencies = {},
  onProgress?: (result: CollectorInspectionResult) => void
): Promise<CollectorInspectionResult> {
  const packages = request.packages.map((pkg) => ({ ...pkg, links: pkg.links.map((link) => ({ ...link })) }));
  const linksByUrl = new Map(packages.flatMap((pkg) => pkg.links).map((link) => [link.url, link]));
  const urls = [...linksByUrl.keys()];
  const oneFichierLinks = urls.filter(isOneFichierLink);
  const rapidgatorLinks = urls.filter((url) => extractHosterFromUrl(url) === "rapidgator");
  const ddownloadLinks = urls.filter(isDdownloadLink);
  const genericLinks = urls.filter((url) => {
    const link = linksByUrl.get(url);
    return Boolean(link && looksLikeOpaqueFilename(link.fileName)
      && !oneFichierLinks.includes(url)
      && !rapidgatorLinks.includes(url)
      && !ddownloadLinks.includes(url));
  });
  const checkOneFichier = dependencies.checkOneFichier ?? checkOneFichierLinks;
  const checkRapidgator = dependencies.checkRapidgator ?? checkRapidgatorOnline;
  const checkDdownload = dependencies.checkDdownload ?? checkDdownloadOnline;
  const resolveFilenames = dependencies.resolveFilenames ?? ((links, onResolved) => new DebridService(settings).resolveFilenames(links, onResolved));
  const progress = createCollectorProgressEmitter(packages, onProgress);
  const oneFichierPromise = oneFichierLinks.length > 0
    ? checkOneFichier(oneFichierLinks).then((results) => {
      for (const [url, result] of results) {
        const link = linksByUrl.get(url);
        if (!link) continue;
        const fileName = result.fileName ? normalizeCollectorName(result.fileName) : "";
        link.availability = result.online ? "online" : "offline";
        link.status = result.online ? (fileName ? "ready" : "unknown") : "offline";
        if (fileName) link.fileName = fileName;
        if (result.fileSizeBytes !== null && result.fileSizeBytes >= 0) link.fileSizeBytes = result.fileSizeBytes;
        if (result.online && !result.accessRestricted) rememberOnlineLink(url, result.fileName, result.fileSizeBytes);
        progress.queue(url);
      }
      return results;
    }).catch(() => new Map<string, OneFichierCheckResult>())
    : Promise.resolve(new Map<string, OneFichierCheckResult>());
  const rapidgatorPromise = runWithConcurrency(rapidgatorLinks, RAPIDGATOR_CHECK_CONCURRENCY, async (url) => {
    const result = await checkRapidgator(url).catch(() => null);
    const link = linksByUrl.get(url);
    if (!link || !result) return;
    const fileName = result.fileName ? normalizeCollectorName(result.fileName) : "";
    link.availability = result.online ? "online" : "offline";
    link.status = result.online ? (fileName ? "ready" : "unknown") : "offline";
    if (fileName) link.fileName = fileName;
    if (result.fileSizeBytes !== null && result.fileSizeBytes >= 0) link.fileSizeBytes = result.fileSizeBytes;
    if (result.online) rememberOnlineLink(url, result.fileName, result.fileSizeBytes);
    progress.queue(url);
  });
  const ddownloadPromise = runWithConcurrency(ddownloadLinks, DDOWNLOAD_CHECK_CONCURRENCY, async (url) => {
    const result = await checkDdownload(url).catch(() => null);
    const link = linksByUrl.get(url);
    if (!link || !result) return;
    const fileName = result.fileName ? normalizeCollectorName(result.fileName) : "";
    link.availability = result.online ? "online" : "offline";
    link.status = result.online ? (fileName ? "ready" : "unknown") : "offline";
    if (fileName) link.fileName = fileName;
    if (result.fileSizeBytes !== null && result.fileSizeBytes >= 0) link.fileSizeBytes = result.fileSizeBytes;
    if (result.online) rememberOnlineLink(url, result.fileName, result.fileSizeBytes);
    progress.queue(url);
  });
  const genericPromise = genericLinks.length > 0
    ? resolveFilenames(genericLinks, (url, fileName) => {
      const link = linksByUrl.get(url);
      if (!link || !fileName) return;
      link.fileName = normalizeCollectorName(fileName);
      link.status = "ready";
      progress.queue(url);
    }).catch(() => new Map<string, string>())
    : Promise.resolve(new Map<string, string>());
  const [oneFichierResults, genericResults] = await Promise.all([
    oneFichierPromise,
    genericPromise,
    rapidgatorPromise,
    ddownloadPromise
  ]).then(([oneFichier, generic]) => [oneFichier, generic] as const);
  void oneFichierResults;
  for (const [url, fileName] of genericResults) {
    const link = linksByUrl.get(url);
    if (!link || !fileName) continue;
    link.fileName = normalizeCollectorName(fileName);
    link.status = "ready";
    progress.queue(url);
  }
  progress.flush();
  return { packages: regroupEnrichedPackages(packages), invalidCount: 0, duplicateCount: 0 };
}

export { serializeCollectorPackages };
