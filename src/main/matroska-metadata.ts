import fs from "node:fs/promises";
import { crc32Buffer } from "./integrity";
import { toWindowsLongPathIfNeeded } from "./fs-retry";

const ID = {
  ebml: 0x1a45dfa3,
  segment: 0x18538067,
  seekHead: 0x114d9b74,
  seek: 0x4dbb,
  seekId: 0x53ab,
  seekPosition: 0x53ac,
  info: 0x1549a966,
  tracks: 0x1654ae6b,
  trackEntry: 0xae,
  trackUid: 0x73c5,
  trackType: 0x83,
  chapters: 0x1043a770,
  tags: 0x1254c367,
  tag: 0x7373,
  simpleTag: 0x67c8,
  tagName: 0x45a3,
  tagString: 0x4487,
  targets: 0x63c0,
  targetTrackUid: 0x63c5,
  targetEditionUid: 0x63c9,
  targetChapterUid: 0x63c4,
  targetAttachmentUid: 0x63c6,
  cluster: 0x1f43b675,
  void: 0xec,
  crc32: 0xbf
} as const;
const VIDEO_TRACK = 1;
const AUDIO_TRACK = 2;
const OUTPUT_HEAD_BYTES = 1024 * 1024;
export const MATROSKA_MAX_TAIL_BYTES = 16 * 1024 * 1024;

type Element = { id: number; start: number; payload: number; size: number; end: number };
type Track = { uid: bigint; type: number };
type Head = {
  segmentStart: number;
  segmentSizeAt: number;
  segmentSizeLength: number;
  segmentSize: number;
  elements: Element[];
  firstCluster: number | null;
  tracks: Track[];
  seek: Array<{ id: number; position: number }>;
};

function readElement(buffer: Buffer, start: number): (Element & { sizeAt: number }) | null {
  const vintLength = (offset: number): number => offset < buffer.length ? Math.clz32(buffer[offset]) - 23 : 9;
  const idLength = vintLength(start);
  const sizeAt = start + idLength;
  if (idLength > 4) return null;
  const sizeLength = vintLength(sizeAt);
  const payload = sizeAt + sizeLength;
  if (sizeLength > 8 || payload > buffer.length) return null;
  let size = buffer[sizeAt] & (0xff >> sizeLength);
  let unknown = size === (0xff >> sizeLength);
  for (let offset = sizeAt + 1; offset < payload; offset += 1) {
    size = size * 256 + buffer[offset];
    unknown = unknown && buffer[offset] === 0xff;
  }
  if (unknown || !Number.isSafeInteger(size)) size = Infinity;
  return { id: buffer.readUIntBE(start, idLength), start, sizeAt, payload, size, end: payload + size };
}

function readChildren(buffer: Buffer, parent: Element): Element[] {
  if (parent.end > buffer.length) throw new Error("Matroska-Element ist unvollständig");
  const children: Element[] = [];
  for (let offset = parent.payload; offset < parent.end;) {
    const child = readElement(buffer, offset);
    if (!child || child.end > parent.end) throw new Error("Matroska-Element ist ungültig");
    children.push(child);
    offset = child.end;
  }
  return children;
}

function readUnsigned(buffer: Buffer, element: Element): bigint {
  return element.size === 0 ? 0n : BigInt(`0x${buffer.toString("hex", element.payload, element.end)}`);
}

function readSeekEntries(buffer: Buffer, seekHead: Element): Array<{ id: number; position: number }> {
  const entries: Array<{ id: number; position: number }> = [];
  for (const seek of readChildren(buffer, seekHead).filter(child => child.id === ID.seek)) {
    const parts = readChildren(buffer, seek);
    const id = parts.find(part => part.id === ID.seekId);
    const position = parts.find(part => part.id === ID.seekPosition);
    if (id && position) entries.push({ id: Number(readUnsigned(buffer, id)), position: Number(readUnsigned(buffer, position)) });
  }
  return entries;
}

function readTopLevelElements(buffer: Buffer): Element[] {
  const elements: Element[] = [];
  for (let offset = 0; offset < buffer.length;) {
    const element = readElement(buffer, offset);
    if (!element || element.end > buffer.length) break;
    elements.push(element);
    offset = element.end;
  }
  return elements;
}

function readHead(buffer: Buffer): Head | null {
  const header = readElement(buffer, 0);
  if (!header || header.id !== ID.ebml || header.end >= buffer.length) return null;
  const segment = readElement(buffer, header.end);
  if (!segment || segment.id !== ID.segment) return null;
  const head: Head = {
    segmentStart: segment.payload,
    segmentSizeAt: segment.sizeAt,
    segmentSizeLength: segment.payload - segment.sizeAt,
    segmentSize: segment.size,
    elements: [],
    firstCluster: null,
    tracks: [],
    seek: []
  };
  for (let offset = segment.payload; offset < buffer.length;) {
    const element = readElement(buffer, offset);
    if (!element) break;
    if (element.id === ID.cluster) {
      head.firstCluster = element.start;
      break;
    }
    if (element.end > buffer.length) break;
    head.elements.push(element);
    if (element.id === ID.seekHead) {
      head.seek.push(...readSeekEntries(buffer, element));
    } else if (element.id === ID.tracks) {
      for (const entry of readChildren(buffer, element).filter(child => child.id === ID.trackEntry)) {
        const parts = readChildren(buffer, entry);
        const uid = parts.find(part => part.id === ID.trackUid);
        const type = parts.find(part => part.id === ID.trackType);
        if (uid && type) head.tracks.push({ uid: readUnsigned(buffer, uid), type: Number(readUnsigned(buffer, type)) });
      }
    }
    offset = element.end;
  }
  return head;
}

export type MatroskaStreamPlan =
  | {
    ok: true;
    tailBytes: number;
    hasTrailingTags: boolean;
    hasTrailingChapters: boolean;
    expectTrailingChapters: boolean;
    expectTrailingSeekHead: boolean;
    tagsTailBytes: number;
  }
  | { ok: false; reason: string; code?: "trailing_metadata" };

export function planMatroskaStream(
  sourceHead: Buffer,
  fileBytes: number,
  options?: { preserveTrailingTags?: boolean }
): MatroskaStreamPlan {
  try {
    const head = readHead(sourceHead);
    if (!head || head.firstCluster === null || head.tracks.length === 0) {
      return { ok: false, reason: "Aufbau der Videodatei nicht am Anfang lesbar" };
    }
    const preserveTrailingTags = options?.preserveTrailingTags ?? (process.env.MDD_PRESERVE_TRAILING_MKV_TAGS === "1");
    const hasFrontInfo = head.elements.some(element => element.id === ID.info);
    const hasFrontTracks = head.elements.some(element => element.id === ID.tracks);
    const hasFrontChapters = head.elements.some(element => element.id === ID.chapters);
    let requiredTailBytes = 0;
    let tagsTailBytes = 0;
    let hasTrailingTags = false;
    let hasTrailingChapters = false;
    let expectTrailingChapters = false;
    let expectTrailingSeekHead = false;
    for (const { id, position } of head.seek) {
      const offset = head.segmentStart + position;
      if (offset < head.firstCluster) continue;
      const span = fileBytes - offset;
      if (id === ID.tags) {
        if (span < 0) {
          return { ok: false, reason: "Angaben am Ende der Videodatei sind nicht zwischenspeicherbar", code: "trailing_metadata" };
        }
        hasTrailingTags = true;
        tagsTailBytes = Math.max(tagsTailBytes, span);
        if (preserveTrailingTags) {
          requiredTailBytes = Math.max(requiredTailBytes, span);
        }
      } else if (id === ID.chapters) {
        if (span < 0 || span > MATROSKA_MAX_TAIL_BYTES) {
          return { ok: false, reason: "Kapitel am Ende der Videodatei sind nicht zwischenspeicherbar", code: "trailing_metadata" };
        }
        hasTrailingChapters = true;
        expectTrailingChapters = true;
        requiredTailBytes = Math.max(requiredTailBytes, span);
      } else if (id === ID.seekHead) {
        if (preserveTrailingTags) {
          return { ok: false, reason: "Kapitel oder Verzeichnis stehen am Ende der Videodatei", code: "trailing_metadata" };
        }
        if (hasFrontInfo && hasFrontTracks && hasFrontChapters) {
          continue;
        }
        if (!hasFrontInfo || !hasFrontTracks || span < 0 || span > MATROSKA_MAX_TAIL_BYTES) {
          return { ok: false, reason: "Kapitel oder Verzeichnis stehen am Ende der Videodatei", code: "trailing_metadata" };
        }
        hasTrailingChapters = true;
        expectTrailingSeekHead = true;
        requiredTailBytes = Math.max(requiredTailBytes, span);
      } else if ((id === ID.info && !hasFrontInfo) || (id === ID.tracks && !hasFrontTracks)) {
        return { ok: false, reason: "Kapitel oder Verzeichnis stehen am Ende der Videodatei", code: "trailing_metadata" };
      }
    }
    if (requiredTailBytes < 0 || requiredTailBytes > MATROSKA_MAX_TAIL_BYTES) {
      return { ok: false, reason: "Angaben am Ende der Videodatei sind nicht zwischenspeicherbar", code: "trailing_metadata" };
    }
    return {
      ok: true,
      tailBytes: requiredTailBytes,
      hasTrailingTags,
      hasTrailingChapters,
      expectTrailingChapters,
      expectTrailingSeekHead,
      tagsTailBytes
    };
  } catch (error) {
    return { ok: false, reason: String((error as Error).message || error) };
  }
}

function readText(buffer: Buffer, element: Element | undefined): string {
  return element ? buffer.toString("utf8", element.payload, element.end).replace(/\0+$/, "") : "";
}

function readTaggedDurations(buffer: Buffer, tags: Element): Map<bigint, number> {
  const durations = new Map<bigint, number>();
  for (const tag of readChildren(buffer, tags).filter(child => child.id === ID.tag)) {
    const parts = readChildren(buffer, tag);
    const uids = parts.filter(part => part.id === ID.targets)
      .flatMap(targets => readChildren(buffer, targets).filter(target => target.id === ID.targetTrackUid))
      .map(target => readUnsigned(buffer, target));
    for (const simple of parts.filter(part => part.id === ID.simpleTag)) {
      const values = readChildren(buffer, simple);
      if (readText(buffer, values.find(value => value.id === ID.tagName)) !== "DURATION") continue;
      const time = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(readText(buffer, values.find(value => value.id === ID.tagString)));
      if (!time) continue;
      for (const uid of uids) durations.set(uid, Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]));
    }
  }
  return durations;
}

export function readKeptTracksDuration(sourceHead: Buffer, sourceTail: Buffer, audioRelIndex: number): number {
  try {
    const head = readHead(sourceHead);
    if (!head) return Number.NaN;
    const kept = [
      head.tracks.find(track => track.type === VIDEO_TRACK),
      head.tracks.filter(track => track.type === AUDIO_TRACK)[audioRelIndex]
    ];
    const tailElements = sourceTail.length > 0 ? readTopLevelElements(sourceTail) : [];
    const durations = new Map([
      ...head.elements.filter(element => element.id === ID.tags).flatMap(tags => [...readTaggedDurations(sourceHead, tags)]),
      ...tailElements.filter(element => element.id === ID.tags).flatMap(tags => [...readTaggedDurations(sourceTail, tags)])
    ]);
    return Math.max(...kept.map(track => track ? durations.get(track.uid) ?? Number.NaN : Number.NaN));
  } catch {
    return Number.NaN;
  }
}

function encodeId(id: number): Buffer {
  const hex = id.toString(16);
  return Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex");
}

function maxVintSize(length: number): number {
  if (!Number.isInteger(length) || length < 1 || length > 8) return -1;
  return length === 8 ? Number.MAX_SAFE_INTEGER : (2 ** (7 * length)) - 2;
}

function encodeSize(size: number, length: number): Buffer {
  const max = maxVintSize(length);
  if (!Number.isSafeInteger(size) || size < 0 || size > max) {
    throw new Error("Dateigröße passt nicht in den Matroska-Header");
  }
  const bytes = Buffer.alloc(length);
  let remaining = BigInt(size);
  for (let index = length - 1; index >= 0; index -= 1) {
    bytes[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  bytes[0] |= 0x100 >> length;
  return bytes;
}

function encodeElement(id: number, payload: Buffer): Buffer {
  return Buffer.concat([encodeId(id), encodeSize(payload.length, payload.length < 127 ? 1 : 8), payload]);
}

function encodePadding(bytes: number): Buffer {
  if (bytes === 0) return Buffer.alloc(0);
  const sizeLength = bytes - 2 < 127 ? 1 : 8;
  if (bytes < 1 + sizeLength) throw new Error("Kein Platz im Verzeichnis der Ausgabedatei");
  return Buffer.concat([encodeId(ID.void), encodeSize(bytes - 1 - sizeLength, sizeLength), Buffer.alloc(bytes - 1 - sizeLength)]);
}

function encodeUnsigned(id: number, value: bigint): Buffer {
  const hex = value.toString(16);
  return encodeElement(id, Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex"));
}

function rebuildTags(tail: Buffer, tailElements: Element[], uids: Map<bigint, bigint>): Buffer | null {
  const tagContainers = tailElements.filter(element => element.id === ID.tags);
  if (tagContainers.length === 0) throw new Error("Angaben am Ende der Videodatei nicht gefunden");
  const kept: Buffer[] = [];
  for (const tags of tagContainers) {
    for (const tag of readChildren(tail, tags)) {
      if (tag.id !== ID.tag) continue;
      let foreignTarget = false;
      let trackTargets = 0;
      let mappedTargets = 0;
      const parts = readChildren(tail, tag).map((part) => {
        if (part.id !== ID.targets) return tail.subarray(part.start, part.end);
        const targets = readChildren(tail, part).flatMap((target) => {
          if (target.id === ID.targetTrackUid) {
            const uid = readUnsigned(tail, target);
            if (uid === 0n) return [];
            trackTargets += 1;
            const mapped = uids.get(uid);
            if (mapped === undefined) return [];
            mappedTargets += 1;
            return [encodeUnsigned(ID.targetTrackUid, mapped)];
          }
          if (target.id === ID.targetEditionUid || target.id === ID.targetChapterUid || target.id === ID.targetAttachmentUid) {
            foreignTarget = foreignTarget || readUnsigned(tail, target) !== 0n;
          }
          return [tail.subarray(target.start, target.end)];
        });
        return encodeElement(ID.targets, Buffer.concat(targets));
      });
      if (!foreignTarget && (trackTargets === 0 || mappedTargets > 0)) kept.push(encodeElement(ID.tag, Buffer.concat(parts)));
    }
  }
  return kept.length > 0 ? encodeElement(ID.tags, Buffer.concat(kept)) : null;
}

function rebuildSeekHead(buffer: Buffer, head: Head, additions: Array<{ id: number; position: number }>): { offset: number; bytes: Buffer } {
  const index = head.elements.findIndex(element => element.id === ID.seekHead);
  const seekHead = head.elements[index];
  const padding = head.elements[index + 1];
  if (!seekHead || padding?.id !== ID.void) throw new Error("Kein Platz im Verzeichnis der Ausgabedatei");
  const children = readChildren(buffer, seekHead);
  const checksum = children.find(child => child.id === ID.crc32);
  const entries = children.filter(child => child !== checksum).map(child => buffer.subarray(child.start, child.end));
  if (checksum && buffer.readUInt32LE(checksum.payload) !== crc32Buffer(Buffer.concat(entries)) >>> 0) {
    throw new Error("Prüfsumme im Verzeichnis der Ausgabedatei ist ungültig");
  }
  for (const addition of additions) {
    entries.push(encodeElement(ID.seek, Buffer.concat([
      encodeElement(ID.seekId, encodeId(addition.id)),
      encodeUnsigned(ID.seekPosition, BigInt(addition.position))
    ])));
  }
  let payload = Buffer.concat(entries);
  if (checksum) {
    const value = Buffer.alloc(4);
    value.writeUInt32LE(crc32Buffer(payload) >>> 0);
    payload = Buffer.concat([encodeElement(ID.crc32, value), payload]);
  }
  const rebuilt = encodeElement(ID.seekHead, payload);
  return {
    offset: seekHead.start,
    bytes: Buffer.concat([rebuilt, encodePadding(padding.end - seekHead.start - rebuilt.length)])
  };
}

export interface RestoreTrailingMatroskaOptions {
  restoreTags?: boolean;
  restoreChapters?: boolean;
  expectChapters?: boolean;
  expectSeekHead?: boolean;
}

export async function restoreTrailingMatroskaMetadata(
  outputPath: string,
  sourceHead: Buffer,
  sourceTail: Buffer,
  audioRelIndex: number,
  options: RestoreTrailingMatroskaOptions = {}
): Promise<void> {
  const restoreTags = options.restoreTags === true;
  const restoreChapters = options.restoreChapters === true;
  const expectSeekHead = options.expectSeekHead === true;
  if (!restoreTags && !restoreChapters && !expectSeekHead) return;
  const source = readHead(sourceHead);
  if (!source) throw new Error("Aufbau der Videodatei nicht lesbar");
  const tailElements = readTopLevelElements(sourceTail);
  const sourceHasFrontInfo = source.elements.some(element => element.id === ID.info);
  const sourceHasFrontTracks = source.elements.some(element => element.id === ID.tracks);
  const sourceHasFrontChapters = source.elements.some(element => element.id === ID.chapters);
  const chapterElements = restoreChapters ? tailElements.filter(element => element.id === ID.chapters) : [];
  if (restoreChapters || expectSeekHead) {
    if (options.expectChapters && chapterElements.length === 0) {
      throw new Error("Kapitel am Ende der Videodatei nicht gefunden");
    }
    const trailingSeekHeads = tailElements.filter(element => element.id === ID.seekHead);
    if (expectSeekHead && trailingSeekHeads.length === 0) {
      throw new Error("Verzeichnis am Ende der Videodatei nicht gefunden");
    }
    for (const trailingSeekHead of trailingSeekHeads) {
      for (const entry of readSeekEntries(sourceTail, trailingSeekHead)) {
        if (entry.id === ID.chapters && chapterElements.length === 0 && !sourceHasFrontChapters) {
          throw new Error("Kapitel am Ende der Videodatei liegen vor dem Pufferbereich");
        }
        if (entry.id === ID.seekHead && !sourceHasFrontChapters) {
          throw new Error("Verkettetes Verzeichnis am Ende der Videodatei nicht prüfbar");
        }
        if ((entry.id === ID.info && !sourceHasFrontInfo) || (entry.id === ID.tracks && !sourceHasFrontTracks)) {
          throw new Error("Angaben am Ende der Videodatei liegen vor dem Pufferbereich");
        }
      }
    }
  }
  const file = await fs.open(toWindowsLongPathIfNeeded(outputPath), "r+");
  try {
    const fileBytes = (await file.stat()).size;
    const buffer = Buffer.alloc(Math.min(OUTPUT_HEAD_BYTES, fileBytes));
    await file.read(buffer, 0, buffer.length, 0);
    const output = readHead(buffer);
    if (!output || output.segmentStart + output.segmentSize !== fileBytes) throw new Error("Aufbau der Ausgabedatei ist unerwartet");
    const appended: Buffer[] = [];
    const additions: Array<{ id: number; position: number }> = [];
    let writeOffset = fileBytes;
    const outputHasChapters = output.elements.some(element => element.id === ID.chapters)
      || output.seek.some(entry => entry.id === ID.chapters);
    if (restoreChapters && chapterElements.length > 0 && !outputHasChapters) {
      for (const chapters of chapterElements) {
        const rawChapters = sourceTail.subarray(chapters.start, chapters.end);
        additions.push({ id: ID.chapters, position: writeOffset - output.segmentStart });
        appended.push(rawChapters);
        writeOffset += rawChapters.length;
      }
    }
    if (restoreTags) {
      const uids = new Map<bigint, bigint>();
      const pair = (from: Track | undefined, to: Track | undefined): void => {
        if (!from || !to) throw new Error("Spuren der Ausgabedatei passen nicht zur Quelle");
        uids.set(from.uid, to.uid);
      };
      pair(source.tracks.find(track => track.type === VIDEO_TRACK), output.tracks.find(track => track.type === VIDEO_TRACK));
      pair(source.tracks.filter(track => track.type === AUDIO_TRACK)[audioRelIndex], output.tracks.find(track => track.type === AUDIO_TRACK));
      const tags = rebuildTags(sourceTail, tailElements, uids);
      if (tags) {
        additions.push({ id: ID.tags, position: writeOffset - output.segmentStart });
        appended.push(tags);
        writeOffset += tags.length;
      }
    }
    if (appended.length === 0) return;
    const seekHead = rebuildSeekHead(buffer, output, additions);
    const payload = Buffer.concat(appended);
    const segmentSize = encodeSize(output.segmentSize + payload.length, output.segmentSizeLength);
    await file.write(payload, 0, payload.length, fileBytes);
    await file.write(seekHead.bytes, 0, seekHead.bytes.length, seekHead.offset);
    await file.write(segmentSize, 0, segmentSize.length, output.segmentSizeAt);
  } finally {
    await file.close();
  }
}

export async function restoreTrailingMatroskaTags(
  outputPath: string,
  sourceHead: Buffer,
  sourceTail: Buffer,
  audioRelIndex: number
): Promise<void> {
  await restoreTrailingMatroskaMetadata(outputPath, sourceHead, sourceTail, audioRelIndex, {
    restoreTags: true,
    restoreChapters: false
  });
}
