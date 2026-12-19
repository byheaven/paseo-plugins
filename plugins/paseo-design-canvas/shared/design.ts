import { z } from "zod";
import { tweaksListSchema } from "./tweaks";

/** Legacy folder name when storing designs inside a workspace. */
export const DESIGN_DIR = "design";
/** Subfolder under <PASEO_HOME> when storing designs outside repositories by default. */
export const EXTERNAL_DESIGN_DIR = "design-canvas";
/** Marks an initialized canvas storage root; its agents receive the design tools. */
export const CANVAS_FILE = "canvas.json";
export const MANIFEST_FILE = "design.json";
export const COMMENTS_FILE = "comments.json";
export const README_FILE = "README.md";
/** Deleted designs move here so deletion stays one-step undoable. */
export const TRASH_DIR = ".trash";
/** Uploaded local image assets live under <designDir>/assets/. */
export const ASSETS_DIR = "assets";

/** Artboard sizes in CSS pixels. */
export const SIZE_PRESETS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 834, height: 1194 },
  mobile: { width: 390, height: 844 },
} as const;

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const slugSchema = z
  .string()
  .regex(SLUG, "Use lowercase letters, digits and dashes, starting with a letter or digit (at most 63)");

export const storageKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, "Invalid external storage key");

export const designKindSchema = z.enum(["prototype", "wireframe", "one-pager", "slides", "other"]);
export type DesignKind = z.infer<typeof designKindSchema>;

export const artboardSchema = z.object({
  id: slugSchema,
  title: z.string().min(1).max(120),
  /** An HTML file next to design.json. */
  file: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\.html$/, "An .html file name in the design folder, without a path"),
  width: z.number().int().min(160).max(4096),
  /** A fixed screen height; omit to show the whole page at its own height. */
  height: z.number().int().min(120).max(8192).optional(),
  /** Variants of one screen share a group and sit side by side in one row. */
  group: z.string().min(1).max(120).optional(),
  /** Where the user dragged the artboard on the canvas; without these it is laid out automatically. */
  x: z.number().int().min(-1_000_000).max(1_000_000).optional(),
  y: z.number().int().min(-1_000_000).max(1_000_000).optional(),
});
export type Artboard = z.infer<typeof artboardSchema>;

export const manifestSchema = z
  .object({
    version: z.literal(1),
    title: z.string().min(1).max(200),
    kind: designKindSchema,
    description: z.string().max(4000).optional(),
    artboards: z.array(artboardSchema).min(1).max(48),
    tweaks: tweaksListSchema.optional(),
  })
  .superRefine((manifest, ctx) => {
    const ids = new Set<string>();
    const files = new Set<string>();
    manifest.artboards.forEach((artboard, index) => {
      if (ids.has(artboard.id)) {
        ctx.addIssue({ code: "custom", path: ["artboards", index, "id"], message: `Duplicate artboard id ${artboard.id}` });
      }
      if (files.has(artboard.file)) {
        ctx.addIssue({ code: "custom", path: ["artboards", index, "file"], message: `Two artboards use ${artboard.file}` });
      }
      ids.add(artboard.id);
      files.add(artboard.file);
    });
  });
export type Manifest = z.infer<typeof manifestSchema>;

export const rectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
export type Rect = z.infer<typeof rectSchema>;

export const anchorSchema = z.object({
  artboardId: slugSchema,
  dcId: z.string().max(120).optional(),
  path: z.string().max(2000),
  tag: z.string().max(40),
  text: z.string().max(200),
  html: z.string().max(1200),
  rect: rectSchema,
});
export type Anchor = z.infer<typeof anchorSchema>;

const PX = "-?\\d+(?:\\.\\d+)?px";

export const moveStyleSchema = z
  .object({
    translate: z.string().regex(new RegExp(`^(?:|${PX} ${PX})$`)),
    left: z.string().regex(new RegExp(`^(?:|${PX})$`)),
    top: z.string().regex(new RegExp(`^(?:|${PX})$`)),
  })
  .partial()
  .refine((style) => Object.keys(style).length > 0, "Nothing to change");
export type MoveStyle = z.infer<typeof moveStyleSchema>;

export const textTargetSchema = z.object({
  dcId: z.string().min(1).max(120).optional(),
  path: z.array(z.number().int().min(0).max(100_000)).max(64),
  index: z.number().int().min(0).max(100_000),
});
export type TextTarget = z.infer<typeof textTargetSchema>;

export const editTextSchema = z.string().max(20_000);

export const commentStatusSchema = z.enum(["pending", "sent", "resolved"]);
export type CommentStatus = z.infer<typeof commentStatusSchema>;

export const commentSchema = z.object({
  id: z.string().regex(/^c-[a-z0-9]{4,32}$/),
  number: z.number().int().min(1),
  body: z.string().min(1).max(4000),
  anchor: anchorSchema,
  status: commentStatusSchema,
  createdAt: z.number(),
  sentAt: z.number().optional(),
  resolvedAt: z.number().optional(),
  resolution: z.string().max(2000).optional(),
});
export type Comment = z.infer<typeof commentSchema>;

export const commentsFileSchema = z.object({
  version: z.literal(1),
  nextNumber: z.number().int().min(1),
  comments: z.array(commentSchema),
});
export type CommentsFile = z.infer<typeof commentsFileSchema>;

export const EMPTY_COMMENTS: CommentsFile = { version: 1, nextNumber: 1, comments: [] };

export const agentRecordObjectSchema = z.object({
  agentId: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
  title: z.string().max(200).optional(),
  provider: z.string().max(120).optional(),
  model: z.string().max(120).optional(),
  updatedAt: z.number().optional(),
});
export type AgentRecordObject = z.infer<typeof agentRecordObjectSchema>;

/** Backward-compatible with upstream string agent IDs while storing provenance for archived restore. */
export const agentRecordSchema = z.union([z.string().min(1), agentRecordObjectSchema]);
export type AgentRecord = z.infer<typeof agentRecordSchema>;

export function normalizeAgentRecord(record: AgentRecord | undefined): AgentRecordObject | null {
  if (!record) return null;
  if (typeof record === "string") return { agentId: record };
  return record;
}

export const canvasFileSchema = z.looseObject({
  version: z.literal(1),
  canvasId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  workspaceRoot: z.string().min(1).optional(),
  project: z.string().max(200).optional(),
  workspaceName: z.string().max(200).optional(),
  agents: z.record(z.string(), agentRecordSchema).optional(),
});
export type CanvasFile = z.infer<typeof canvasFileSchema>;

export function isOpen(comment: Comment): boolean {
  return comment.status !== "resolved";
}
