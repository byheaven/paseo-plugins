import { defineRpc, type RpcOutput } from "@getpaseo/plugin";
import { z } from "zod";
import { type ArtboardVideo, artboardVideoSchema, slugSchema, storageKeySchema } from "./design";

type HasVideos = { artboards: readonly { video?: ArtboardVideo | undefined }[] };

export function hasVideo(manifest: HasVideos | null | undefined): boolean {
  return Boolean(manifest?.artboards.some((artboard) => artboard.video));
}

/** A design that is only clips opens in the player; one that mixes them with pages opens on the canvas. */
export function isVideoDesign(manifest: HasVideos | null | undefined): boolean {
  return Boolean(manifest?.artboards.length && manifest.artboards.every((artboard) => artboard.video));
}

export function clipTotals(manifest: HasVideos): { clips?: number; clipSeconds?: number } {
  const videos = manifest.artboards.flatMap(({ video }) => video ?? []);
  return videos.length ? { clips: videos.length, clipSeconds: videos.reduce((sum, { duration }) => sum + duration, 0) } : {};
}

/** The same as `isVideoDesign`, for a design that was only listed. */
export function isOnlyClips(summary: { artboards: number; clips?: number | undefined } | undefined): boolean {
  return Boolean(summary?.clips) && summary!.clips === summary!.artboards;
}

/** The picture in the page that stands for a clip, as a data URL. */
export function posterOf(html: string | null): string | null {
  return /\ssrc="(data:image\/jpeg;base64,[A-Za-z0-9+/=]+)"/.exec(html ?? "")?.[1] ?? null;
}

/** The most one read returns; several run at once, so a slow link still stays busy. */
export const MAX_VIDEO_READ_BYTES = 512 * 1024;

const clipInput = z
  .object({
    workspaceId: z.string().min(1).optional(),
    storageKey: storageKeySchema.optional(),
    slug: slugSchema,
    artboardId: slugSchema,
  })
  .refine((v) => Boolean(v.workspaceId || v.storageKey), "Either workspaceId or storageKey is required");

/**
 * How to read a clip. `segments` is the original audio and video without re-encoding, cut so that playback can
 * start anywhere; `file` is the original file, for formats the player can only take whole.
 */
export const videoSourceSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("segments"),
    key: z.string(),
    mime: z.string(),
    bytes: z.number().int(),
    duration: z.number(),
    /** Bytes before the first segment, which every segment needs. */
    initBytes: z.number().int(),
    /** How much later the first picture is in these bytes than in the original. */
    shift: z.number(),
    /** One entry per keyframe: its time in the original, its offset and its length. */
    segments: z.array(z.tuple([z.number(), z.number().int(), z.number().int()])),
  }),
  z.object({
    mode: z.literal("file"),
    key: z.string(),
    mime: z.string(),
    bytes: z.number().int(),
    duration: z.number(),
  }),
]);
export type VideoSource = z.infer<typeof videoSourceSchema>;

export const openVideo = defineRpc({
  name: "open_video",
  input: clipInput.extend({
    /** Set after the player refused the segments. */
    wholeFile: z.boolean().optional(),
  }),
  output: z.discriminatedUnion("status", [
    z.object({ status: z.literal("ready"), source: videoSourceSchema, video: artboardVideoSchema }),
    /** `missing`: moved, deleted, or the design came from another computer. `changed`: another cut took its place. */
    z.object({ status: z.enum(["missing", "changed"]), fileName: z.string() }),
  ]),
});

export type OpenVideoOutput = RpcOutput<typeof openVideo>;

export const readVideo = defineRpc({
  name: "read_video",
  input: z.object({
    key: z.string().min(1).max(64),
    offset: z.number().int().min(0),
    length: z.number().int().min(1).max(MAX_VIDEO_READ_BYTES),
  }),
  /** Empty when the clip has to be opened again: nobody read it for a while, or its file changed. */
  output: z.instanceof(Uint8Array),
});

/** 1:05 for a badge; 1:05.3 with tenths, where a comment points at a moment. */
export function formatClock(seconds: number, tenths = false): string {
  const unit = tenths ? 10 : 1;
  const whole = Math.max(0, Math.floor(seconds * unit + 1e-6)) / unit;
  const minutes = Math.floor(whole / 60);
  const rest = whole - minutes * 60;
  return `${minutes}:${tenths ? rest.toFixed(1).padStart(4, "0") : String(Math.floor(rest)).padStart(2, "0")}`;
}
