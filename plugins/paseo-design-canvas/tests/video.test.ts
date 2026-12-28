import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { placeCover } from "../client/cover-placement";
import { markSeen, readSeen, seenAt } from "../server/seen";
import * as store from "../server/store";
import { clipPaths, closeClips, locateClip, openClip, placeClips, prepareClips, readClip } from "../server/video";
import { type Artboard, commentsFileSchema, type Manifest, manifestSchema } from "../shared/design";

const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

let root: string;
const previousHome = process.env.PASEO_HOME;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "dc-video-"));
  process.env.PASEO_HOME = path.join(root, "paseo");
});

afterAll(async () => {
  await closeClips();
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(root, { recursive: true, force: true });
});

const page = (id: string, spot: Partial<Artboard> = {}): Artboard => ({ id, title: id, file: `${id}.html`, width: 1000, ...spot });

// CI has no ffmpeg; these run wherever the plugin can show videos at all.
describe.skipIf(!hasFfmpeg)("clips", () => {
  const clip = (name: string) => path.join(root, name);
  const film = (name: string, color: string, seconds = 3) =>
    execFileSync("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", `color=${color}:s=320x180:r=30:d=${seconds}`],
      ...["-f", "lavfi", "-i", `sine=d=${seconds}`, "-pix_fmt", "yuv420p", "-c:v", "libx264", "-g", "30", "-c:a", "aac", clip(name)],
    ]);

  const newDesign = async (slug: string, artboards: Artboard[] = []) => {
    const storageRoot = path.join(root, "designs");
    const manifest: Manifest = { version: 2, designId: store.generateDesignId(), title: slug, kind: "other", artboards };
    await mkdir(path.join(storageRoot, slug), { recursive: true });
    return { storageRoot, manifest };
  };

  test("the original is read where it is and gives the same frames in pieces that play while loading", async () => {
    film("whole.mp4", "red");
    const before = await readFile(clip("whole.mp4"));
    const [prepared] = await prepareClips([{ id: "whole", title: "Whole", path: clip("whole.mp4") }]);
    const { video } = prepared!.artboard;
    expect(video).toMatchObject({ width: 320, height: 180, fps: 30, fileName: "whole.mp4" });
    expect(JSON.stringify(prepared!.artboard)).not.toContain(root);

    const located = await locateClip(video);
    if (typeof located === "string") throw new Error(located);
    const source = await openClip(located, video.duration, false);
    if (source.mode !== "segments") throw new Error("not cut into segments");
    expect(source.segments.map(([time]) => Math.round(time))).toEqual([0, 1, 2]);

    const pieces = [await readClip(source.key, 0, source.initBytes)];
    for (const [, offset, length] of source.segments) pieces.push(await readClip(source.key, offset, length));
    await writeFile(clip("rejoined.mp4"), Buffer.concat(pieces));
    const frames = (name: string) =>
      execFileSync("ffmpeg", ["-v", "error", "-i", clip(name), "-map", "0:v", "-f", "framemd5", "-"], { encoding: "utf8" })
        .split("\n")
        .filter((line) => /^0,/.test(line))
        .map((line) => line.split(",").at(-1));
    expect(frames("rejoined.mp4")).toHaveLength(90);
    expect(frames("rejoined.mp4")).toEqual(frames("whole.mp4"));
    expect(await readFile(clip("whole.mp4"))).toEqual(before);
  });

  test("only a file an agent registered on this computer can be opened, and only while it is the same", async () => {
    film("moved.mp4", "blue", 1);
    const [prepared] = await prepareClips([{ id: "moved", title: "Moved", path: clip("moved.mp4") }]);
    const { video } = prepared!.artboard;
    // A design that arrives from elsewhere brings its ids, but no path that belongs to them.
    expect(await locateClip({ ...video, sourceId: `v-${"0".repeat(32)}` })).toBe("missing");

    await utimes(clip("moved.mp4"), new Date(), new Date());
    expect(await locateClip(video)).toMatchObject({ bytes: video.bytes });
    film("moved.mp4", "green", 2);
    expect(await locateClip(video)).toBe("changed");
    await rm(clip("moved.mp4"));
    expect(await locateClip(video)).toBe("missing");
  });

  test("a new cut takes the old one's place, and a new clip stands beside pages that have a fixed spot", async () => {
    film("cut.mp4", "gray", 1);
    const cut = (id: string) => prepareClips([{ id, title: id, path: clip("cut.mp4") }]);
    const { storageRoot, manifest } = await newDesign("mixed", [page("a", { x: 0, y: 40 }), page("b", { x: 1100, y: 40 })]);

    const first = await placeClips(storageRoot, "mixed", manifest, await cut("film"));
    const film1 = first.artboards[2]!;
    expect(film1).toMatchObject({ id: "film", y: 40 });
    expect(film1.x).toBeGreaterThan(2100);

    const second = await placeClips(storageRoot, "mixed", first, await cut("film"));
    expect(second.artboards.map(({ id }) => id)).toEqual(["a", "b", "film"]);
    expect(second.artboards[2]).toMatchObject({ x: film1.x, y: film1.y });
    expect(second.artboards[2]!.video!.sourceId).not.toBe(film1.video!.sourceId);
    expect(await clipPaths([second.artboards[2]!.video!.sourceId])).toEqual({
      [second.artboards[2]!.video!.sourceId]: clip("cut.mp4"),
    });

    const flowing = await newDesign("films");
    expect((await placeClips(flowing.storageRoot, "films", flowing.manifest, await cut("film"))).artboards[0]!.x).toBeUndefined();
  });
});

test("files with video or a moment in one are refused by hosts that would drop it", () => {
  const video = { sourceId: `v-${"a".repeat(32)}`, fileName: "a.mp4", duration: 1, width: 320, height: 180, fps: 30, bytes: 1 };
  const manifest = { designId: store.generateDesignId(), title: "Films", kind: "other", artboards: [{ ...page("film"), video }] };
  expect(manifestSchema.safeParse({ ...manifest, version: 1 }).success).toBe(false);
  expect(manifestSchema.safeParse({ ...manifest, version: 2 }).success).toBe(true);

  const comment = {
    id: "c-000000000001",
    number: 1,
    body: "Brighter",
    anchor: {
      ...{ artboardId: "film", path: "video", tag: "video", text: "", html: "", rect: { x: 0, y: 0, width: 320, height: 180 } },
      clip: { sourceId: video.sourceId, time: 0.5 },
    },
    status: "pending",
    createdAt: 1,
  };
  const file = { nextNumber: 2, comments: [comment] };
  expect(commentsFileSchema.safeParse({ ...file, version: 2 }).success).toBe(false);
  expect(commentsFileSchema.safeParse({ ...file, version: 3 }).success).toBe(true);
});

test("the first look at Home has no dots; later changes do until the design was opened", async () => {
  const home = path.join(root, "seen");
  const design = { designId: "d-000000000001", storageRoot: "/designs", slug: "films" };
  const first = await readSeen(home, () => 100);
  expect(seenAt(first, design)).toBe(100);
  await markSeen(design, 250, home);
  const later = await readSeen(home, () => 900);
  expect(seenAt(later, design)).toBe(250);
  expect(seenAt(later, { ...design, designId: "d-000000000002" })).toBe(100);
});

test("a cover fills the card from its top left, except for phone screens and very wide pages", () => {
  const card = { width: 320, height: 200 };
  const desktop = placeCover({ width: 1440, height: 4000 }, card);
  expect(desktop).toMatchObject({ left: 0, top: 0 });
  expect(desktop.scale * 1440).toBeCloseTo(320);
  const phone = placeCover({ width: 390, height: 844 }, card);
  expect(phone.scale * 844).toBeCloseTo(200);
  expect(phone.left).toBeCloseTo((320 - phone.scale * 390) / 2);
  const strip = placeCover({ width: 3000, height: 600 }, card);
  expect(strip.scale * 3000).toBeCloseTo(320);
  expect(strip.top).toBeGreaterThan(0);
});
