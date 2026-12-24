import fs from "node:fs";
import { toWindowsLongPathIfNeeded } from "./fs-retry";

const END_RECORD_BYTES = 22;
const LOCATOR_BYTES = 20;
const MAX_COMMENT_BYTES = 0xffff;
const END_SIGNATURE = Buffer.from("504b0506", "hex");
const LOCATOR_SIGNATURE = Buffer.from("504b0607", "hex");
const LARGE_FORMAT_DISK = 0xffff;

export function zipEndIsSplit(tail: Buffer): boolean | null {
  for (let offset = tail.length - END_RECORD_BYTES; offset >= 0; offset -= 1) {
    offset = tail.lastIndexOf(END_SIGNATURE, offset);
    if (offset < 0) return null;
    if (offset + END_RECORD_BYTES + tail.readUInt16LE(offset + 20) > tail.length) continue;
    const diskNumber = tail.readUInt16LE(offset + 4);
    if (diskNumber !== LARGE_FORMAT_DISK) return diskNumber > 0;
    const locator = offset - LOCATOR_BYTES;
    return locator >= 0 && tail.subarray(locator, locator + 4).equals(LOCATOR_SIGNATURE) && tail.readUInt32LE(locator + 16) > 1;
  }
  return null;
}

export async function isSplitZipFile(filePath: string): Promise<boolean | null> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(toWindowsLongPathIfNeeded(filePath), "r");
    const { size } = await handle.stat();
    for (const length of [END_RECORD_BYTES + LOCATOR_BYTES, END_RECORD_BYTES + LOCATOR_BYTES + MAX_COMMENT_BYTES]) {
      const buffer = Buffer.alloc(Math.min(length, size));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, size - buffer.length);
      const split = zipEndIsSplit(buffer.subarray(0, bytesRead));
      if (split !== null) return split;
      if (buffer.length === size) break;
    }
    return false;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
