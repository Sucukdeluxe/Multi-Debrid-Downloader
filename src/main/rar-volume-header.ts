import fs from "node:fs";
import { toWindowsLongPathIfNeeded } from "./fs-retry";

const HEADER_BYTES = 256;
const RAR4_SIGNATURE = Buffer.from("526172211a0700", "hex");
const RAR5_SIGNATURE = Buffer.from("526172211a070100", "hex");
const RAR4_MAIN_HEADER = 0x73;
const RAR5_MAIN_HEADER = 1;
const VOLUME_FLAG = 1;

export function rarHeaderIsMultiVolume(header: Buffer): boolean {
  if (header.subarray(0, RAR5_SIGNATURE.length).equals(RAR5_SIGNATURE)) {
    let offset = RAR5_SIGNATURE.length + 4;
    const readNumber = (): number => {
      let value = 0;
      for (let shift = 0; shift < 35 && offset < header.length; shift += 7) {
        const byte = header[offset];
        offset += 1;
        value += (byte & 0x7f) * 2 ** shift;
        if ((byte & 0x80) === 0) return value;
      }
      return 0;
    };
    readNumber();
    if (readNumber() !== RAR5_MAIN_HEADER) return false;
    const headerFlags = readNumber();
    if (headerFlags & 1) readNumber();
    if (headerFlags & 2) readNumber();
    return (readNumber() & VOLUME_FLAG) !== 0;
  }
  return header.length >= 12
    && header.subarray(0, RAR4_SIGNATURE.length).equals(RAR4_SIGNATURE)
    && header[9] === RAR4_MAIN_HEADER
    && (header.readUInt16LE(10) & VOLUME_FLAG) !== 0;
}

export async function isMultiVolumeRarFile(filePath: string): Promise<boolean | null> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(toWindowsLongPathIfNeeded(filePath), "r");
    const buffer = Buffer.alloc(HEADER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEADER_BYTES, 0);
    return rarHeaderIsMultiVolume(buffer.subarray(0, bytesRead));
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
