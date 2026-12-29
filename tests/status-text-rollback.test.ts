import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatItemStatus, itemStatusText, parseItemStatus } from "../src/shared/status-format";
import {
  isArchiveDeletableStatus,
  isExtractedPhase,
  isExtractErrorPhase,
  isFinalExtractErrorStatus,
  isListCleanupDoneStatus,
  needsExtractionStatus,
  type ItemStatusInfo,
  type ItemStatusPhase,
  type ItemStatusReason
} from "../src/shared/status-model";
import { readPersistedItemStatus } from "../src/main/persisted-status";
import { createManagerFixture, disposeFixtures } from "./support/manager-fixture";

const PHASES: Record<ItemStatusPhase, true> = {
  queued: true, resolving: true, starting: true, starting_proxy: true, downloading: true, waiting_data: true, waiting_disk_io: true,
  waiting_disk_space: true, finishing: true, verifying: true, verify_retry: true, finished: true, paused: true, stopped: true,
  package_stopped: true, removed: true, skipped: true, offline: true, reconnect: true, redownload: true, retry: true, pause: true,
  cooldown: true, fair_use: true, slots_full: true, quota_full: true, host_down: true, start_delay: true, account_switch: true,
  error: true, extract_parts: true, extract_queued: true, extract_preparing: true, extract_password: true, extract_password_ok: true,
  extracting: true, extract_switch: true, extract_check: true, extract_repair: true, extract_retry: true, extract_publish: true,
  extract_finalize: true, extract_disk: true, extract_paused: true, extract_part_missing: true, extracted: true, extract_error: true,
  extract_error_deleted: true, text: true
};

const REASONS: Record<ItemStatusReason, true> = {
  connection: true, range_conflict: true, server: true, direct_link: true, resolve_stalled: true, resolve_failed: true,
  low_throughput: true, no_data: true, file_changed: true, resume_failed: true, resume_link: true, network: true, many_failures: true,
  host_unavailable: true, slow_link: true, generic: true, crc32: true, md5: true, sha256: true, empty_file: true, partial_file: true,
  damaged_archive: true, invalid_target: true, offline_part: true, offline_package: true, offline_related: true, daily_reset: true,
  daily_limit: true, file_too_small: true, file_in_use: true, metadata: true, source_missing: true, no_archives: true, crc_error: true,
  wrong_password: true, missing_parts: true, unsupported_format: true, timeout: true, no_extractor: true, assumed: true,
  open_archive: true, audio_tracks: true, verify_output: true, publish_wait: true, delete_sources: true, scan_nested: true, unknown: true
};

const REASON_LIST: (ItemStatusReason | undefined)[] = [undefined, ...Object.keys(REASONS) as ItemStatusReason[]];

const EXTRAS: Partial<ItemStatusInfo>[] = [
  {},
  { name: "Show.S01E01.rar" },
  { name: "[Group] Show - 01.rar" },
  { name: "Show (2020) [1080p].part1.rar", detail: "Checksum/CRC-Fehler im Archiv" },
  { detail: "Fehler: Entpacken abgebrochen (neuer Versuch möglich) [x]" },
  { detail: "Timeout", percent: 40, current: 1, total: 3 },
  { durationMs: 400 },
  { durationMs: 43_000 },
  { durationMs: 1_500_000 },
  { bytes: 20_000, seconds: 30, attempt: 1, maxAttempts: 3, provider: "Real-Debrid", host: "Rapidgator" }
];

function everyStatus(): ItemStatusInfo[] {
  return (Object.keys(PHASES) as ItemStatusPhase[])
    .filter((phase) => phase !== "text")
    .flatMap((phase) => REASON_LIST.flatMap((reason) => EXTRAS.flatMap((extra) => [undefined, true].map((retryable) => ({
      phase,
      ...(reason ? { reason } : {}),
      ...(retryable ? { retryable } : {}),
      ...extra
    })))));
}

const OLD = {
  extracted: (text: string) => /^entpackt\b/i.test(text),
  error: (text: string) => /^entpacken\b/i.test(text) && /\berror\b/i.test(text)
    || /^entpack-fehler\b/i.test(text)
    || /^entpacken\b.*\btimeout\b/i.test(text),
  deletedFailure: (text: string) => text.startsWith("Entpack-Fehler - gelöscht"),
  deletesFailedArchive: (text: string) => /^Entpack-Fehler\b/.test(text) && !text.startsWith("Entpack-Fehler - gelöscht"),
  listCleanupDone: (text: string) => /^entpackt\b/i.test(text) || text.startsWith("Entpack-Fehler - gelöscht")
};

function violations(check: (info: ItemStatusInfo, text: string) => boolean): string[] {
  return [...new Set(everyStatus()
    .map((info) => ({ info, text: itemStatusText(info) }))
    .filter(({ info, text }) => !check(info, text))
    .map(({ info, text }) => `${info.phase}/${info.reason || "-"}${info.retryable ? "/retryable" : ""}: ${text}`))].slice(0, 10);
}

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeFixtures();
});

describe("a saved status text without its typed data", () => {
  it("is never more deletable than the typed state", () => {
    expect(violations((info, text) => isArchiveDeletableStatus(info) || !isArchiveDeletableStatus(parseItemStatus(text)))).toEqual([]);
  });

  it("is never a more final extraction error than the typed state", () => {
    expect(violations((info, text) => isFinalExtractErrorStatus(info) || !isFinalExtractErrorStatus(parseItemStatus(text)))).toEqual([]);
    expect(violations((info, text) => isListCleanupDoneStatus(info) || !isListCleanupDoneStatus(parseItemStatus(text)))).toEqual([]);
    expect(violations((info, text) => !needsExtractionStatus(info) || needsExtractionStatus(parseItemStatus(text)))).toEqual([]);
  });

  it("keeps a proven extraction, a failure and a deleted archive what they are", () => {
    expect(violations((info, text) => isArchiveDeletableStatus(info) === isArchiveDeletableStatus(parseItemStatus(text)))).toEqual([]);
    expect(violations((info, text) => isExtractedPhase(info.phase) === isExtractedPhase(parseItemStatus(text).phase))).toEqual([]);
    expect(violations((info, text) => !isExtractErrorPhase(info.phase) || parseItemStatus(text).phase === info.phase)).toEqual([]);
    expect(violations((info, text) => info.phase !== "extract_error" || (info.retryable === true) === (parseItemStatus(text).retryable === true))).toEqual([]);
  });

  it.each<[ItemStatusInfo, string]>([
    [{ phase: "extracted", reason: "assumed" }, "Entpackt (angenommen)"],
    [{ phase: "extracted", reason: "assumed", durationMs: 43_000 }, "Entpackt (angenommen, 43 s)"],
    [{ phase: "extracted", reason: "assumed", durationMs: 1_500_000 }, "Entpackt (angenommen, 25 min)"],
    [{ phase: "extracted", reason: "unknown" }, "Entpackt (unbekannt)"],
    [{ phase: "extracted" }, "Entpackt"],
    [{ phase: "extracted", durationMs: 43_000 }, "Entpackt (43 s)"],
    [{ phase: "extract_error", retryable: true, name: "a.rar", reason: "crc_error", detail: "Checksum/CRC-Fehler im Archiv" }, "Entpacken - Error (neuer Versuch möglich) [a.rar]: Checksum/CRC-Fehler im Archiv"],
    [{ phase: "extract_error", name: "[Group] Show - 01.rar", reason: "crc_error", detail: "Checksum/CRC-Fehler im Archiv" }, "Entpack-Fehler [[Group] Show - 01.rar]: Checksum/CRC-Fehler im Archiv"],
    [{ phase: "extract_error", retryable: true, name: "Show [1080p].part1.rar", detail: "Unbekannt [x]: y" }, "Entpacken - Error (neuer Versuch möglich) [Show [1080p].part1.rar]: Unbekannt [x]: y"],
    [{ phase: "extract_error_deleted", name: "[Group] Show - 01.rar", reason: "wrong_password", detail: "Falsches Passwort" }, "Entpack-Fehler - gelöscht [[Group] Show - 01.rar]: Falsches Passwort"]
  ])("reads %o back completely", (info, text) => {
    expect(itemStatusText(info)).toBe(text);
    expect(parseItemStatus(text)).toEqual(info);
    expect(readPersistedItemStatus(info, text)).toEqual(info);
  });

  it("does not take a mark inside the error detail as a promise of another attempt", () => {
    const text = "Entpack-Fehler [a.rar]: Abbruch (neuer Versuch möglich) erst nach Neustart";

    expect(parseItemStatus(text)).toEqual({ phase: "extract_error", name: "a.rar", detail: "Abbruch (neuer Versuch möglich) erst nach Neustart" });
  });

  it("still reads the retryable text that was saved before", () => {
    expect(parseItemStatus("Entpack-Fehler (neuer Versuch möglich) [a.rar]: Checksum/CRC-Fehler im Archiv")).toEqual({
      phase: "extract_error", retryable: true, name: "a.rar", reason: "crc_error", detail: "Checksum/CRC-Fehler im Archiv"
    });
  });

  it.each(["Entpackt", "entpackt", "Entpackt - Done", "Entpackt - Done (<1s)", "Entpackt - Done (1.5s)", "Entpackt - Done (43s)", "Entpackt - Fertig", "Entpackt (< 1 s)", "Entpackt (43 s)", "Entpackt (12 min)"])("reads '%s' as a proven extraction", (text) => {
    expect(isArchiveDeletableStatus(parseItemStatus(text))).toBe(true);
  });

  it.each(["Entpackt (Metadaten)", "Entpackt (Quelle fehlt)", "Entpackt (keine Archive)", "Entpackt (etwas Neues)", "Entpackt (teilweise, 43 s)", "Entpackt - Ausstehend"])("never deletes archives because of '%s'", (text) => {
    expect(parseItemStatus(text).phase).toBe("extracted");
    expect(isArchiveDeletableStatus(parseItemStatus(text))).toBe(false);
  });

  it("does not read an English error text as final", () => {
    expect(isFinalExtractErrorStatus(parseItemStatus("Extraction error [archive.part1.rar]: Unexpected end of file"))).toBe(false);
  });

  it("shows an assumed extraction like a normal one", () => {
    const info: ItemStatusInfo = { phase: "extracted", reason: "assumed", durationMs: 43_000 };

    expect(formatItemStatus({ status: "completed", fullStatus: itemStatusText(info), statusInfo: info }, "de").label).toBe("Entpackt (43 s)");
    expect(formatItemStatus({ status: "completed", fullStatus: itemStatusText(info) }, "de").label).toBe("Entpackt (43 s)");
  });
});

describe("an older app version that only knows the texts", () => {
  it("deletes failed archives only for final errors", () => {
    expect(violations((info, text) => !OLD.deletesFailedArchive(text) || isFinalExtractErrorStatus(info))).toEqual([]);
  });

  it("takes only extracted links as extracted and clears only finished ones from the list", () => {
    expect(violations((info, text) => OLD.extracted(text) === isExtractedPhase(info.phase))).toEqual([]);
    expect(violations((info, text) => OLD.listCleanupDone(text) === isListCleanupDoneStatus(info))).toEqual([]);
  });

  it("recognises every extraction error, so no archive of the package is deleted after a restart", () => {
    expect(violations((info, text) => !isExtractErrorPhase(info.phase) || OLD.error(text))).toEqual([]);
    expect(violations((info, text) => (info.phase === "extract_error_deleted") === OLD.deletedFailure(text))).toEqual([]);
  });
});

describe("archives after the typed data was lost", () => {
  async function archiveSurvives(info: ItemStatusInfo): Promise<boolean> {
    const fixture = createManagerFixture({
      settings: { cleanupMode: "delete", failedExtractionCleanupMinutes: 10 },
      files: { "downloads/show/Show.E02.rar": "2" },
      packages: [{
        id: "show",
        status: "completed",
        items: [{ id: "e2", fileName: "Show.E02.rar", status: "completed", fullStatus: itemStatusText(info), updatedAt: Date.now() - 60 * 60_000 }]
      }]
    });
    await fixture.internal.cleanupExistingExtractedArchives();
    await fixture.internal.cleanupFailedExtractionArchives();
    await fixture.internal.cleanupQueue;
    return fs.existsSync(path.join(fixture.outputDir, "show", "Show.E02.rar"));
  }

  it("stay on the disk while nobody proved the extraction", async () => {
    expect(await archiveSurvives({ phase: "extracted", reason: "assumed", durationMs: 43_000 })).toBe(true);
  });

  it("stay on the disk while another attempt is possible", async () => {
    expect(await archiveSurvives({ phase: "extract_error", retryable: true, name: "Show.E02.rar", reason: "crc_error", detail: "Checksum/CRC-Fehler im Archiv" })).toBe(true);
  });

  it("are deleted after a proven extraction and after a final failure", async () => {
    expect(await archiveSurvives({ phase: "extracted", durationMs: 43_000 })).toBe(false);
    expect(await archiveSurvives({ phase: "extract_error", name: "Show.E02.rar", reason: "crc_error", detail: "Checksum/CRC-Fehler im Archiv" })).toBe(false);
  });
});
