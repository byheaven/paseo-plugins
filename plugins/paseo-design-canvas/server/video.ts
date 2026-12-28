import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  type Artboard,
  type ArtboardVideo,
  artboardVideoSchema,
  ASSETS_DIR,
  type Manifest,
} from "../shared/design";
import type { ArtboardView } from "../shared/rpc";
import { posterOf, type VideoSource } from "../shared/video";
import { noteOwnWrite } from "./own-writes";
import { assertSafeDesignDir, resolveInsideForCreate, resolvePaseoHome } from "./paths";
import { readFragment, readMovieHeader, topLevelBoxes } from "./video-boxes";

const CLIP_GAP = 96;
const execFileAsync = promisify(execFile);

/** Outside every design folder: a path on this computer must not travel with a design, nor arrive with one. */
const sourcesDir = () => path.join(resolvePaseoHome(), "design-canvas", ".video-sources");

const MIME_BY_EXTENSION: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
};
export const VIDEO_EXTENSIONS = Object.keys(MIME_BY_EXTENSION);

const PROCESS_TIMEOUT_MS = 60_000;
/** A clip somebody is still looking at is read far more often than this. */
const SEGMENTS_IDLE_MS = 10 * 60_000;
const POSTER_SIDE = 1280;

const sourceSchema = z.object({ path: z.string().min(1), bytes: z.number(), mtimeMs: z.number() });
type Source = z.infer<typeof sourceSchema>;

const EXTRA_BIN_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/snap/bin"];

/** Paseo can start without the shell's PATH, where Homebrew lives. */
async function findBinary(name: "ffmpeg" | "ffprobe"): Promise<string> {
  const dirs = [...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean), ...EXTRA_BIN_DIRS];
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    if (
      await access(candidate, constants.X_OK).then(
        () => true,
        () => false,
      )
    ) {
      return candidate;
    }
  }
  throw new Error(`${name} is not installed on this computer. Install FFmpeg, which includes it, and try again.`);
}

/** `file` keeps a playlist disguised as a clip from reaching the network. */
const INPUT_GUARD = ["-protocol_whitelist", "file"];

async function ffmpeg(args: string[]): Promise<void> {
  const binary = await findBinary("ffmpeg");
  await execFileAsync(binary, ["-nostdin", "-v", "error", "-y", ...args], { timeout: PROCESS_TIMEOUT_MS });
}

const probeSchema = z.object({
  streams: z.array(
    z.object({
      codec_type: z.string().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      avg_frame_rate: z.string().optional(),
      disposition: z.object({ attached_pic: z.number().optional() }).optional(),
      side_data_list: z.array(z.object({ rotation: z.number().optional() })).optional(),
    }),
  ),
  format: z.object({ duration: z.string().optional() }),
});

/** Reads what the canvas needs to know about a clip; refuses anything that is not one. */
async function probe(file: string): Promise<ArtboardVideo> {
  const binary = await findBinary("ffprobe");
  const { stdout } = await execFileAsync(
    binary,
    [
      ...["-v", "error", ...INPUT_GUARD, "-of", "json"],
      ...["-show_entries", "format=duration:stream=codec_type,width,height,avg_frame_rate:stream_disposition=attached_pic"],
      ...["-show_entries", "stream_side_data=rotation", file],
    ],
    { timeout: PROCESS_TIMEOUT_MS },
  ).catch(() => {
    throw new Error(`${file} cannot be read as a video. It may still be exporting.`);
  });
  const { streams, format } = probeSchema.parse(JSON.parse(stdout));
  const picture = streams.find((stream) => stream.codec_type === "video" && !stream.disposition?.attached_pic);
  const [frames = 0, seconds = 1] = (picture?.avg_frame_rate ?? "").split("/").map(Number);
  const isSideways = Math.abs(picture?.side_data_list?.find((data) => data.rotation)?.rotation ?? 0) % 180 === 90;
  const { size } = await stat(file);
  const checked = artboardVideoSchema.safeParse({
    sourceId: `v-${randomBytes(16).toString("hex")}`,
    fileName: path.basename(file),
    duration: Number(format.duration),
    width: isSideways ? picture?.height : picture?.width,
    height: isSideways ? picture?.width : picture?.height,
    fps: frames / seconds || 30,
    bytes: size,
  });
  if (!checked.success) throw new Error(`${file} has no picture or no length, so it cannot be played.`);
  return checked.data;
}

/** A picture from early on, past a fade-in, and the most typical one of that moment. */
async function writePoster(file: string, video: ArtboardVideo, target: string): Promise<void> {
  const scale = `scale='min(${POSTER_SIDE},iw)':'min(${POSTER_SIDE},ih)':force_original_aspect_ratio=decrease`;
  await ffmpeg([
    ...["-ss", String(Math.min(1, video.duration / 4)), ...INPUT_GUARD, "-i", file],
    ...["-vf", `thumbnail=30,${scale}`, "-frames:v", "1", "-q:v", "4", "-f", "mjpeg", target],
  ]);
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]!);
}

/** What stands for the clip wherever only pages are shown, such as a picture export. */
function posterPage(title: string, poster: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<style>html, body { margin: 0; height: 100%; background: #000 } img { display: block; width: 100%; height: 100%; object-fit: contain }</style>
</head>
<body><img data-dc-id="video" src="${poster}" alt="${escapeHtml(title)}"></body>
</html>
`;
}

/** The artboard limits are for pages; a clip keeps its shape within them. */
function artboardSize({ width, height }: ArtboardVideo): { width: number; height: number } {
  const scale = Math.min(1, 4096 / width, 8192 / height);
  const grow = Math.max(1, 160 / width, 120 / height);
  return { width: Math.round(width * scale * grow), height: Math.round(height * scale * grow) };
}

export interface ClipRequest {
  id: string;
  title: string;
  path: string;
}

export interface PreparedClip {
  artboard: Artboard & { video: ArtboardVideo };
  /** Relative to the design folder. */
  files: Map<string, string | Buffer>;
}

async function checkedFile(file: string): Promise<{ bytes: number; mtimeMs: number }> {
  if (!path.isAbsolute(file)) throw new Error(`${file} is not an absolute path.`);
  if (!MIME_BY_EXTENSION[path.extname(file).toLowerCase()]) {
    throw new Error(`${file} is not a video the canvas plays. Use ${VIDEO_EXTENSIONS.join(", ")}.`);
  }
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) throw new Error(`${file} does not exist on this computer.`);
  return { bytes: info.size, mtimeMs: info.mtimeMs };
}

/** Remembers where a clip is and makes its poster. The clip itself is not copied. */
async function prepareClip(clip: ClipRequest): Promise<PreparedClip> {
  const file = path.normalize(clip.path);
  const { bytes, mtimeMs } = await checkedFile(file);
  const video = await probe(file);
  const temporary = path.join(os.tmpdir(), `paseo-design-canvas-poster-${randomBytes(6).toString("hex")}.jpg`);
  try {
    await writePoster(file, video, temporary);
    // A new name for new content, so nothing shows the poster of the clip it replaced.
    const poster = `${ASSETS_DIR}/${clip.id}-${video.sourceId.slice(2, 10)}.jpg`;
    await writeSource(video.sourceId, { path: file, bytes, mtimeMs });
    return {
      artboard: { id: clip.id, title: clip.title, file: `${clip.id}.html`, ...artboardSize(video), video },
      files: new Map<string, string | Buffer>([
        [poster, await readFile(temporary)],
        [`${clip.id}.html`, posterPage(clip.title, poster)],
      ]),
    };
  } finally {
    await rm(temporary, { force: true });
  }
}

const PREPARED_AT_ONCE = 4;

export async function prepareClips(requests: readonly ClipRequest[]): Promise<PreparedClip[]> {
  const ready: PreparedClip[] = [];
  for (let at = 0; at < requests.length; at += PREPARED_AT_ONCE) {
    ready.push(...(await Promise.all(requests.slice(at, at + PREPARED_AT_ONCE).map(prepareClip))));
  }
  return ready;
}

async function writeSource(sourceId: string, source: Source): Promise<void> {
  await mkdir(sourcesDir(), { recursive: true, mode: 0o700 });
  await writeFile(path.join(sourcesDir(), `${sourceId}.json`), `${JSON.stringify(source)}\n`, { flag: "wx", mode: 0o600 });
}

async function readSource(sourceId: string): Promise<Source | null> {
  const text = await readFile(path.join(sourcesDir(), `${sourceId}.json`), "utf8").catch(() => null);
  return text ? sourceSchema.parse(JSON.parse(text)) : null;
}

async function writeInside(dir: string, name: string, content: string | Buffer): Promise<void> {
  const segments = name.split("/");
  const { filePath } = await resolveInsideForCreate(dir, segments.slice(0, -1), segments.at(-1)!);
  const temporary = `${filePath}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temporary, content);
  noteOwnWrite(filePath);
  await rename(temporary, filePath);
}

/** Adds clips to a design that has some, or replaces the ones with the same id. The caller holds the design's lock. */
export async function placeClips(
  storageRoot: string,
  slug: string,
  manifest: Manifest,
  clips: readonly PreparedClip[],
): Promise<Manifest> {
  const dir = await assertSafeDesignDir(storageRoot, slug);
  for (const [name, content] of clips.flatMap((clip) => [...clip.files])) await writeInside(dir, name, content);
  const added = new Map<string, Artboard>(clips.map((clip) => [clip.artboard.id, clip.artboard]));
  const artboards = manifest.artboards.map((artboard) => {
    const next = added.get(artboard.id);
    added.delete(artboard.id);
    return next ? { ...next, x: artboard.x, y: artboard.y, group: artboard.group } : artboard;
  });
  return { ...manifest, artboards: [...artboards, ...besidePlaced(artboards, [...added.values()])] };
}

/** Pages with a fixed spot take no room in the canvas's rows, so new clips next to them need a spot too. */
function besidePlaced(existing: readonly Artboard[], added: readonly Artboard[]): readonly Artboard[] {
  const placed = existing.filter(({ x, y }) => x !== undefined && y !== undefined);
  if (placed.length === 0) return added;
  const flowing = existing.filter(({ x, y }) => x === undefined || y === undefined);
  let x = Math.max(
    flowing.reduce((width, artboard) => width + artboard.width + CLIP_GAP, 0),
    ...placed.map((artboard) => artboard.x! + artboard.width + CLIP_GAP),
  );
  const y = Math.min(...placed.map((artboard) => artboard.y!));
  return added.map((artboard) => {
    const spot = { ...artboard, x, y };
    x += artboard.width + CLIP_GAP;
    return spot;
  });
}

function clipKey(file: string, bytes: number, mtimeMs: number): string {
  return createHash("sha1").update([file, bytes, mtimeMs].join("\0")).digest("hex").slice(0, 24);
}

export interface LocatedClip {
  file: string;
  bytes: number;
  key: string;
}

/** The original behind an artboard, or why this computer cannot show it. */
export async function locateClip({ sourceId }: ArtboardVideo): Promise<LocatedClip | "missing" | "changed"> {
  const source = await readSource(sourceId);
  if (!source) return "missing";
  const info = await stat(source.path).catch(() => null);
  if (!info?.isFile()) return "missing";
  // A copy or a backup touches the time only; an export over the old file changes its length.
  if (info.size !== source.bytes) return "changed";
  return { file: await realpath(source.path), bytes: info.size, key: clipKey(source.path, info.size, info.mtimeMs) };
}

/** Where the originals are, for the agent that revises them. */
export async function clipPaths(sourceIds: Iterable<string>): Promise<Record<string, string>> {
  const found = await Promise.all([...new Set(sourceIds)].map(async (id) => [id, (await readSource(id))?.path] as const));
  return Object.fromEntries(found.filter((entry): entry is readonly [string, string] => Boolean(entry[1])));
}

interface Segments {
  file: string;
  mime: string;
  bytes: number;
  initBytes: number;
  shift: number;
  segments: [number, number, number][];
}

interface OpenedClip {
  clip: LocatedClip;
  segments: Promise<Segments | null>;
  idle: ReturnType<typeof setTimeout> | null;
}

const opened = new Map<string, OpenedClip>();
let workDir: Promise<string> | null = null;
const WORK_ROOT = path.join(os.tmpdir(), "paseo-design-canvas-video");

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** This process's own folder; those of processes that are gone are removed on the way. */
function openWorkDir(): Promise<string> {
  workDir ??= (async () => {
    await mkdir(WORK_ROOT, { recursive: true, mode: 0o700 });
    for (const name of await readdir(WORK_ROOT)) {
      const pid = Number(name.split("-")[0]);
      if (!isRunning(pid)) await rm(path.join(WORK_ROOT, name), { recursive: true, force: true });
    }
    const own = path.join(WORK_ROOT, `${process.pid}-${randomBytes(4).toString("hex")}`);
    await mkdir(own, { mode: 0o700 });
    return own;
  })();
  return workDir;
}

async function readRange(file: string, offset: number, length: number): Promise<Buffer> {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * The same audio and video, not re-encoded, in the fragmented layout browsers can play while it loads. The original
 * keeps its index in one piece, often at its end. Null when there is no such layout for this clip.
 */
async function cutIntoSegments(clip: LocatedClip): Promise<Segments | null> {
  const file = path.join(await openWorkDir(), `${clip.key}-${randomBytes(3).toString("hex")}.mp4`);
  try {
    await ffmpeg([
      ...[...INPUT_GUARD, "-i", clip.file, "-map", "0:V:0", "-map", "0:a:0?", "-c", "copy", "-tag:v:0"],
      ...[await videoTag(clip.file), "-movflags", "empty_moov+default_base_moof+frag_keyframe"],
      ...["-frag_duration", "500000", "-f", "mp4", file],
    ]);
    const { size } = await stat(file);
    const read = (offset: number, length: number) => readRange(file, offset, length);
    let header: ReturnType<typeof readMovieHeader> = null;
    let initBytes = 0;
    let shift = 0;
    const segments: [number, number, number][] = [];
    for await (const box of topLevelBoxes(size, read)) {
      if (box.type === "moov") {
        header = readMovieHeader(await read(box.offset, box.size));
        initBytes = box.offset + box.size;
        if (!header) break;
      } else if (box.type === "moof" && header) {
        const fragment = readFragment(await read(box.offset, box.size), header.video);
        if (!fragment) continue;
        if (segments.length === 0) shift = fragment.time;
        if (fragment.isKey) segments.push([Math.max(0, fragment.time - shift), box.offset, 0]);
      }
    }
    if (!header || segments.length === 0) throw new Error("no segments");
    segments[0]![1] = initBytes;
    segments.forEach((segment, index) => {
      segment[2] = (segments[index + 1]?.[1] ?? size) - segment[1];
    });
    const codecs = [header.video.codec, header.audioCodec].filter(Boolean).join(", ");
    return { file, mime: `video/mp4; codecs="${codecs}"`, bytes: size, initBytes, shift, segments };
  } catch {
    await rm(file, { force: true });
    return null;
  }
}

/** Browsers want HEVC tagged `hvc1`; other codecs keep their own tag. */
async function videoTag(file: string): Promise<string> {
  const { stdout } = await execFileAsync(
    await findBinary("ffprobe"),
    ["-v", "error", ...INPUT_GUARD, "-select_streams", "V:0", "-show_entries", "stream=codec_name", "-of", "csv=p=0", file],
    { timeout: PROCESS_TIMEOUT_MS },
  );
  const codec = stdout.trim();
  if (codec === "hevc") return "hvc1";
  if (codec === "h264") return "avc1";
  throw new Error(`${codec} is played from the whole file`);
}

function openedClip(clip: LocatedClip): OpenedClip {
  let entry = opened.get(clip.key);
  if (!entry) {
    entry = { clip, segments: cutIntoSegments(clip), idle: null };
    opened.set(clip.key, entry);
  }
  return entry;
}

/** Every read puts off the moment its temporary file goes. */
function keepOpen(entry: OpenedClip): void {
  if (entry.idle) clearTimeout(entry.idle);
  entry.idle = setTimeout(() => {
    opened.delete(entry.clip.key);
    void entry.segments.then((segments) => segments && rm(segments.file, { force: true }));
  }, SEGMENTS_IDLE_MS);
  entry.idle.unref();
}

const WHOLE_FILE = "-file";

export async function openClip(clip: LocatedClip, duration: number, wholeFile: boolean): Promise<VideoSource> {
  const entry = openedClip(clip);
  keepOpen(entry);
  const segments = wholeFile ? null : await entry.segments;
  if (!segments) {
    const mime = MIME_BY_EXTENSION[path.extname(clip.file).toLowerCase()] ?? "video/mp4";
    return { mode: "file", key: clip.key + WHOLE_FILE, mime, bytes: clip.bytes, duration };
  }
  const { mime, bytes, initBytes, shift } = segments;
  return { mode: "segments", key: clip.key, mime, bytes, duration, initBytes, shift, segments: segments.segments };
}

export async function readClip(key: string, offset: number, length: number): Promise<Uint8Array> {
  const isWhole = key.endsWith(WHOLE_FILE);
  const entry = opened.get(isWhole ? key.slice(0, -WHOLE_FILE.length) : key);
  if (!entry) return new Uint8Array();
  keepOpen(entry);
  const file = isWhole ? entry.clip.file : (await entry.segments)?.file;
  const total = isWhole ? entry.clip.bytes : (await entry.segments)?.bytes;
  const info = file ? await stat(file).catch(() => null) : null;
  if (!file || info?.size !== total) return new Uint8Array();
  return new Uint8Array(await readRange(file, offset, length));
}

/** Removes what playing left in the temporary folder. */
export async function closeClips(): Promise<void> {
  for (const { idle } of opened.values()) if (idle) clearTimeout(idle);
  opened.clear();
  const dir = await workDir?.catch(() => null);
  workDir = null;
  if (dir) await rm(dir, { recursive: true, force: true });
}

export const COVER_POSTERS = 8;

/** The clips next to each other, each as wide as its shape asks for. */
export function videoCover(clips: readonly Pick<ArtboardView, "html" | "width" | "height">[]) {
  const cells = clips.map(({ html, width, height }) => {
    const poster = posterOf(html);
    const background = poster ? `;background-image:url(${poster})` : "";
    return `<i style="flex:${(width / (height ?? width)).toFixed(4)} 1 0${background}"></i>`;
  });
  return {
    html: `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#0d0e10}body{display:flex;gap:8px}i{background:#1a1b1e center/cover}</style></head><body>${cells.join("")}</body></html>`,
    width: 1600,
    height: 1000,
  };
}

const SMALL_WIDTH = 480;

/** Null where this computer has nothing to shrink a picture with. */
export async function shrinkImage(dataUrl: string): Promise<string | null> {
  const name = path.join(os.tmpdir(), `paseo-design-canvas-small-${randomBytes(6).toString("hex")}`);
  try {
    await writeFile(`${name}.png`, Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"));
    await ffmpeg([...INPUT_GUARD, "-i", `${name}.png`, "-vf", `scale=${SMALL_WIDTH}:-2`, "-q:v", "6", "-f", "mjpeg", `${name}.jpg`]);
    return `data:image/jpeg;base64,${(await readFile(`${name}.jpg`)).toString("base64")}`;
  } catch {
    return null;
  } finally {
    await rm(`${name}.png`, { force: true });
    await rm(`${name}.jpg`, { force: true });
  }
}
