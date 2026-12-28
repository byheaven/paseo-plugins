/** Reads the few MP4 boxes a player needs to start a fragmented file at any keyframe. */

interface Box {
  type: string;
  start: number;
  body: number;
  end: number;
}

function* boxes(buf: Buffer, from: number, to: number): Generator<Box> {
  let at = from;
  while (at + 8 <= to) {
    let size = buf.readUInt32BE(at);
    const type = buf.toString("latin1", at + 4, at + 8);
    let body = at + 8;
    if (size === 1 && at + 16 <= to) {
      size = Number(buf.readBigUInt64BE(at + 8));
      body = at + 16;
    }
    if (size === 0) size = to - at;
    if (size < body - at || at + size > to) return;
    yield { type, start: at, body, end: at + size };
    at += size;
  }
}

function find(buf: Buffer, parent: { body: number; end: number }, ...path: string[]): Box | null {
  let scope: { body: number; end: number } = parent;
  let found: Box | null = null;
  for (const type of path) {
    found = null;
    for (const box of boxes(buf, scope.body, scope.end)) {
      if (box.type === type) {
        found = box;
        break;
      }
    }
    if (!found) return null;
    scope = found;
  }
  return found;
}

export interface VideoTrack {
  id: number;
  timescale: number;
  codec: string;
}

export interface MovieHeader {
  video: VideoTrack;
  audioCodec: string | null;
}

const hex = (value: number) => value.toString(16).padStart(2, "0");

/** The `hvc1.…` string of ISO/IEC 14496-15 Annex E, from an HEVCDecoderConfigurationRecord. */
function hevcCodec(buf: Buffer, at: number): string {
  const first = buf[at + 1]!;
  const space = ["", "A", "B", "C"][first >> 6]!;
  const tier = first & 0x20 ? "H" : "L";
  let compat = buf.readUInt32BE(at + 2);
  let reversed = 0;
  for (let bit = 0; bit < 32; bit++) {
    reversed = ((reversed << 1) | (compat & 1)) >>> 0;
    compat >>>= 1;
  }
  const constraints = [...buf.subarray(at + 6, at + 12)];
  while (constraints.length > 0 && constraints.at(-1) === 0) constraints.pop();
  return ["hvc1", `${space}${first & 0x1f}`, reversed.toString(16), `${tier}${buf[at + 12]!}`, ...constraints.map(hex)].join(".");
}

/** Visual sample entries have 78 bytes of fields before their own boxes, audio ones 28. */
function videoCodec(buf: Buffer, entry: Box): string | null {
  const inner = { body: entry.body + 78, end: entry.end };
  const avc = find(buf, inner, "avcC");
  if (avc) return `avc1.${hex(buf[avc.body + 1]!)}${hex(buf[avc.body + 2]!)}${hex(buf[avc.body + 3]!)}`;
  const hevc = find(buf, inner, "hvcC");
  return hevc ? hevcCodec(buf, hevc.body) : null;
}

/** The AAC object type sits in the decoder's own configuration, behind descriptors of varying length. */
function audioCodec(buf: Buffer, entry: Box): string | null {
  const esds = find(buf, { body: entry.body + 28, end: entry.end }, "esds");
  if (!esds) return null;
  let at = esds.body + 4;
  const descriptor = (tag: number): boolean => {
    if (buf[at++] !== tag) return false;
    while (buf[at++]! & 0x80);
    return true;
  };
  if (!descriptor(3)) return null;
  at += 3;
  if (!descriptor(4)) return null;
  if (buf[at] !== 0x40) return null;
  at += 13;
  if (!descriptor(5)) return null;
  return `mp4a.40.${buf[at]! >> 3}`;
}

/** Null when the file holds something no player here takes in pieces. */
export function readMovieHeader(moov: Buffer): MovieHeader | null {
  const movie = find(moov, { body: 0, end: moov.length }, "moov");
  if (!movie) return null;
  let video: VideoTrack | null = null;
  let audio: string | null = null;
  for (const trak of boxes(moov, movie.body, movie.end)) {
    if (trak.type !== "trak") continue;
    const tkhd = find(moov, trak, "tkhd");
    const mdhd = find(moov, trak, "mdia", "mdhd");
    const stsd = find(moov, trak, "mdia", "minf", "stbl", "stsd");
    if (!tkhd || !mdhd || !stsd) return null;
    const [entry] = boxes(moov, stsd.body + 8, stsd.end);
    if (!entry) return null;
    if (find(moov, trak, "mdia", "minf", "vmhd")) {
      const codec = videoCodec(moov, entry);
      if (!codec) return null;
      video = {
        id: moov.readUInt32BE(tkhd.body + (moov[tkhd.body] === 1 ? 20 : 12)),
        timescale: moov.readUInt32BE(mdhd.body + (moov[mdhd.body] === 1 ? 20 : 12)),
        codec,
      };
    } else {
      audio = audioCodec(moov, entry);
      if (!audio) return null;
    }
  }
  return video && { video, audioCodec: audio };
}

const NOT_A_KEYFRAME = 0x00010000;

/** When a fragment's first picture shows, and whether playback can start there. */
export function readFragment(moof: Buffer, track: VideoTrack): { time: number; isKey: boolean } | null {
  const fragment = find(moof, { body: 0, end: moof.length }, "moof");
  if (!fragment) return null;
  for (const traf of boxes(moof, fragment.body, fragment.end)) {
    if (traf.type !== "traf") continue;
    const tfhd = find(moof, traf, "tfhd");
    const tfdt = find(moof, traf, "tfdt");
    const trun = find(moof, traf, "trun");
    if (!tfhd || !tfdt || !trun || moof.readUInt32BE(tfhd.body + 4) !== track.id) continue;

    const headerFlags = moof.readUInt32BE(tfhd.body) & 0xffffff;
    let at = tfhd.body + 8;
    if (headerFlags & 0x1) at += 8;
    if (headerFlags & 0x2) at += 4;
    if (headerFlags & 0x8) at += 4;
    if (headerFlags & 0x10) at += 4;
    let sampleFlags = headerFlags & 0x20 ? moof.readUInt32BE(at) : 0;

    const runFlags = moof.readUInt32BE(trun.body) & 0xffffff;
    at = trun.body + 8;
    if (runFlags & 0x1) at += 4;
    if (runFlags & 0x4) {
      sampleFlags = moof.readUInt32BE(at);
      at += 4;
    }
    if (runFlags & 0x100) at += 4;
    if (runFlags & 0x200) at += 4;
    if (runFlags & 0x400) {
      if (!(runFlags & 0x4)) sampleFlags = moof.readUInt32BE(at);
      at += 4;
    }
    const compositionOffset = runFlags & 0x800 ? moof.readInt32BE(at) : 0;
    const decodeTime = moof[tfdt.body] === 1 ? Number(moof.readBigUInt64BE(tfdt.body + 4)) : moof.readUInt32BE(tfdt.body + 4);
    return { time: (decodeTime + compositionOffset) / track.timescale, isKey: (sampleFlags & NOT_A_KEYFRAME) === 0 };
  }
  return null;
}

/** Top-level boxes, read through `read` so that the media itself never has to be in memory. */
export async function* topLevelBoxes(
  size: number,
  read: (offset: number, length: number) => Promise<Buffer>,
): AsyncGenerator<{ type: string; offset: number; size: number }> {
  let offset = 0;
  while (offset + 8 <= size) {
    const head = await read(offset, 16);
    let boxSize = head.readUInt32BE(0);
    if (boxSize === 1) boxSize = Number(head.readBigUInt64BE(8));
    if (boxSize === 0) boxSize = size - offset;
    if (boxSize < 8 || offset + boxSize > size) return;
    yield { type: head.toString("latin1", 4, 8), offset, size: boxSize };
    offset += boxSize;
  }
}
