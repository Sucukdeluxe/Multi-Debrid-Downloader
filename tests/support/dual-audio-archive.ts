import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const rarCommand = ["C:\\Program Files\\WinRAR\\Rar.exe", "C:\\Program Files (x86)\\WinRAR\\Rar.exe"].find(file => fs.existsSync(file)) || "";
export const mediaToolsAvailable = Boolean(rarCommand)
  && spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status === 0
  && spawnSync("ffprobe", ["-version"], { windowsHide: true }).status === 0;

export type MovieOptions = {
  seconds?: number;
  audioLanguages?: string[];
  layout?:
    | "ffmpeg"
    | "tags-at-end"
    | "chapters-at-end"
    | "tags-before-chapters-at-end"
    | "secondary-seekhead-front-chapters"
    | "secondary-seekhead-no-chapters"
    | "secondary-seekhead-chapters-before-tail"
    | "info-at-end";
  bitrate?: string;
  foreignSeconds?: number;
  taggedDuration?: string;
};

export function createMovie(filePath: string, options: MovieOptions = {}): void {
  const { seconds = 6, audioLanguages = ["eng", "ger"], layout = "ffmpeg", bitrate = "2M", foreignSeconds = seconds, taggedDuration = "" } = options;
  const directory = path.dirname(filePath);
  const chapters = path.join(directory, "chapters.txt");
  const subtitles = path.join(directory, "subtitles.srt");
  const includeChapters = layout !== "secondary-seekhead-no-chapters";
  fs.writeFileSync(chapters, [
    ";FFMETADATA1", "title=Testfilm",
    ...(includeChapters
      ? [
        "[CHAPTER]", "TIMEBASE=1/1000", "START=0", `END=${seconds * 500}`, "title=Kapitel 1",
        "[CHAPTER]", "TIMEBASE=1/1000", `START=${seconds * 500}`, `END=${seconds * 1000}`, "title=Kapitel 2", ""
      ]
      : [""])
  ].join("\n"));
  fs.writeFileSync(subtitles, "1\n00:00:01,000 --> 00:00:02,000\nText\n");
  const inputs = audioLanguages.flatMap((_, index) => ["-f", "lavfi", "-i", `sine=f=${440 * (index + 1)}:d=${index === 0 ? foreignSeconds : seconds}`]);
  const maps = audioLanguages.flatMap((language, index) => ["-map", `${index + 1}:a`, `-metadata:s:a:${index}`, `language=${language}`, `-metadata:s:a:${index}`, `title=Ton ${language}`]);
  const chapterInput = audioLanguages.length + 1;
  execFileSync("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", `testsrc2=s=640x360:r=25:d=${seconds},noise=alls=30:allf=t`,
    ...inputs, "-i", chapters, "-i", subtitles,
    "-map", "0:v", ...maps, "-map", `${chapterInput + 1}:s`, "-map_metadata", String(chapterInput), "-map_chapters", String(chapterInput),
    "-c:v", "libx264", "-preset", "ultrafast", "-bf", "2", "-g", "50", "-b:v", bitrate, "-c:a", "aac", "-c:s", "srt",
    filePath
  ], { windowsHide: true });
  fs.rmSync(chapters);
  fs.rmSync(subtitles);
  if (layout !== "ffmpeg") moveMetadataToEnd(filePath, layout, taggedDuration);
}

type Element = { id: number; start: number; payload: number; end: number };

function elements(buffer: Buffer, start: number, end: number): Element[] {
  const result: Element[] = [];
  for (let offset = start; offset < end;) {
    const idLength = Math.clz32(buffer[offset]) - 23;
    const sizeAt = offset + idLength;
    const sizeLength = Math.clz32(buffer[sizeAt]) - 23;
    let size = buffer[sizeAt] & (0xff >> sizeLength);
    for (let index = 1; index < sizeLength; index += 1) size = size * 256 + buffer[sizeAt + index];
    const payload = sizeAt + sizeLength;
    result.push({ id: buffer.readUIntBE(offset, idLength), start: offset, payload, end: payload + size });
    offset = payload + size;
  }
  return result;
}

function element(id: string, payload: Buffer): Buffer {
  const size = Buffer.alloc(8);
  size.writeUIntBE(payload.length, 2, 6);
  size[0] = 1;
  return Buffer.concat([Buffer.from(id, "hex"), size, payload]);
}

function text(id: string, value: string): Buffer {
  return element(id, Buffer.from(value));
}

function unsigned(id: string, value: number): Buffer {
  const payload = Buffer.alloc(6);
  payload.writeUIntBE(value, 0, 6);
  return element(id, payload);
}

function moveMetadataToEnd(filePath: string, layout: NonNullable<MovieOptions["layout"]>, taggedDuration: string): void {
  const buffer = fs.readFileSync(filePath);
  const [header, segment] = elements(buffer, 0, buffer.length);
  const parts = elements(buffer, segment.payload, segment.end);
  const raw = (id: number): Buffer[] => parts.filter(part => part.id === id).map(part => buffer.subarray(part.start, part.end));
  const tracks = parts.find(part => part.id === 0x1654ae6b)!;
  const uids = elements(buffer, tracks.payload, tracks.end).filter(entry => entry.id === 0xae)
    .map(entry => elements(buffer, entry.payload, entry.end).find(child => child.id === 0x73c5)!)
    .map(uid => buffer.subarray(uid.payload, uid.end));
  const statistic = (name: string, value: string): Buffer => element("67c8", Buffer.concat([text("45a3", name), text("447a", "eng"), text("4487", value)]));
  const tags = element("1254c367", Buffer.concat(uids.map((uid, index) => element("7373", Buffer.concat([
    element("63c0", element("63c5", uid)),
    statistic("BPS", String(1000 + index)),
    ...(taggedDuration ? [statistic("DURATION", taggedDuration)] : []),
    statistic("NUMBER_OF_FRAMES", String(2000 + index)),
    statistic("_STATISTICS_WRITING_APP", "mkvmerge v90.0")
  ])))));
  const info = raw(0x1549a966)[0];
  const tracksRaw = raw(0x1654ae6b)[0];
  const chapters = raw(0x1043a770);
  const clusters = raw(0x1f43b675);
  const reserved = 1024;
  let position = reserved;
  const seeks: Buffer[] = [];
  const place = ([id, value]: [string, Buffer], recordSeek = true): Buffer => {
    if (recordSeek) {
      seeks.push(element("4dbb", Buffer.concat([element("53ab", Buffer.from(id, "hex")), unsigned("53ac", position)])));
    }
    position += value.length;
    return value;
  };
  const infoAtEnd = layout === "info-at-end";
  const chaptersAtEnd = layout === "chapters-at-end" || layout === "tags-before-chapters-at-end" || layout === "secondary-seekhead-chapters-before-tail";
  const front: Array<[string, Buffer]> = [
    ...(infoAtEnd ? [] : [["1549a966", info] as [string, Buffer]]),
    ["1654ae6b", tracksRaw],
    ...(chaptersAtEnd ? [] : chapters.map(value => ["1043a770", value] as [string, Buffer]))
  ];
  const body = [...front.map(entry => place(entry))];
  for (const cluster of clusters) {
    body.push(cluster);
    position += cluster.length;
  }
  if (layout === "secondary-seekhead-front-chapters" || layout === "secondary-seekhead-no-chapters") {
    const secondaryEntries = [element("4dbb", Buffer.concat([element("53ab", Buffer.from("1254c367", "hex")), unsigned("53ac", position)]))];
    const secondarySeekHead = element("114d9b74", Buffer.concat(secondaryEntries));
    const secondaryOffset = position;
    const tagsOffset = secondaryOffset + secondarySeekHead.length;
    const finalSecondary = element("114d9b74", Buffer.concat([
      element("4dbb", Buffer.concat([element("53ab", Buffer.from("1254c367", "hex")), unsigned("53ac", tagsOffset)]))
    ]));
    body.push(place(["114d9b74", finalSecondary]));
    body.push(place(["1254c367", tags], false));
  } else if (layout === "secondary-seekhead-chapters-before-tail") {
    const chapterPositions: number[] = [];
    for (const chapter of chapters) {
      chapterPositions.push(position);
      body.push(place(["1043a770", chapter], false));
    }
    body.push(place(["ec", element("ec", Buffer.alloc(4096))], false));
    const secondarySeekHead = element("114d9b74", Buffer.concat([
      ...chapterPositions.map(pos => element("4dbb", Buffer.concat([element("53ab", Buffer.from("1043a770", "hex")), unsigned("53ac", pos)]))),
      element("4dbb", Buffer.concat([element("53ab", Buffer.from("1254c367", "hex")), unsigned("53ac", position + 256)]))
    ]));
    body.push(place(["114d9b74", secondarySeekHead]));
    body.push(place(["1254c367", tags], false));
  } else if (layout === "tags-before-chapters-at-end") {
    const back: Array<[string, Buffer]> = [
      ["1254c367", tags],
      ["ec", element("ec", Buffer.alloc(12 * 1024))],
      ...chapters.map(value => ["1043a770", value] as [string, Buffer])
    ];
    body.push(...back.map(([id, value]) => place([id, value], id !== "ec")));
  } else {
    const back: Array<[string, Buffer]> = [
      ...(infoAtEnd ? [["1549a966", info] as [string, Buffer]] : []),
      ...(chaptersAtEnd ? chapters.map(value => ["1043a770", value] as [string, Buffer]) : []),
      ["1254c367", tags]
    ];
    body.push(...back.map(entry => place(entry)));
  }
  const seekHead = element("114d9b74", Buffer.concat(seeks));
  const content = Buffer.concat([seekHead, element("ec", Buffer.alloc(reserved - seekHead.length - 9)), ...body]);
  fs.writeFileSync(filePath, Buffer.concat([buffer.subarray(header.start, header.end), element("18538067", content)]));
}

export function createArchive(archivePath: string, workingDir: string, files: string[], switches: string[] = []): void {
  execFileSync(rarCommand, ["a", "-idq", ...switches, archivePath, ...files], { cwd: workingDir, windowsHide: true });
}

export function describeMovie(filePath: string): { streams: any[]; chapters: any[]; format: any } {
  return JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_chapters", "-show_format", "-of", "json", filePath], { windowsHide: true, encoding: "utf8" }));
}

export function packetHash(filePath: string, seekSeconds = 0): string {
  return execFileSync("ffmpeg", [
    "-v", "error", ...(seekSeconds > 0 ? ["-ss", String(seekSeconds)] : []), "-i", filePath,
    "-map", "0", "-c", "copy", "-f", "framehash", "-"
  ], { windowsHide: true, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}
