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
export const HISTORY_DIR = ".history";
/** Uploaded local image assets live under <designDir>/assets/. */
export const ASSETS_DIR = "assets";
/** Local host mirror of Design Home organization state (pin, archive, category override). */
export const HOME_CATALOG_FILE = "home-catalog.json";
/** Portable repo-scoped organization catalog stored on the orphan design-canvas branch. */
export const REMOTE_CATALOG_PATH = "catalog/home.json";
/** Verified repository authorization cache stored under <PASEO_HOME>/design-canvas/. */
export const REPO_AUTH_CACHE_FILE = "repo-auth-cache.json";

/** Maximum allowed Lamport sequence / timestamp in home catalog LWW stamps (leaves room before MAX_SAFE_INTEGER). */
export const MAX_CATALOG_SEQ = Number.MAX_SAFE_INTEGER - 1;
export const MAX_CATALOG_TS = Number.MAX_SAFE_INTEGER - 1;

export const designCategorySchema = z.enum(["live", "new"]);
export type DesignCategory = z.infer<typeof designCategorySchema>;

export const lwwStampSchema = z
  .object({
    ts: z.number().int().min(0).max(MAX_CATALOG_TS),
    seq: z.number().int().min(0).max(MAX_CATALOG_SEQ),
    deviceId: z.string().min(1).max(64),
  })
  .strict();
export type LwwStamp = z.infer<typeof lwwStampSchema>;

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

export const designIdSchema = z
  .string()
  .regex(/^d-[a-z0-9]{6,32}$/, "Design ID must match d-<alphanumeric>");

export const idCatalogKeySchema = z
  .string()
  .regex(/^id:d-[a-z0-9]{6,32}$/, "Catalog ID key must match id:d-<alphanumeric>");

export const slugCatalogKeySchema = z
  .string()
  .regex(/^slug:[a-z0-9][a-z0-9-]{0,62}$/, "Catalog slug key must match slug:<slug>");

export const catalogEntryKeySchema = z.union([idCatalogKeySchema, slugCatalogKeySchema]);

export const catalogScopeKeySchema = z
  .string()
  .max(206)
  .regex(
    /^(?:repo:[a-z0-9_.-]+\/[a-z0-9_.-]+|local:[A-Za-z0-9._-]+)$/,
    "Catalog scope key must match repo:<owner/repo> or local:<scopeId>",
  )
  .refine((value) => {
    if (value.startsWith("repo:")) {
      const [owner, repo] = value.slice(5).split("/");
      return owner !== "." && owner !== ".." && repo !== "." && repo !== "..";
    }
    const id = value.slice(6);
    return id !== "." && id !== "..";
  }, "Catalog scope key must not use '.' or '..' segments");

export function formatCatalogScopeKey(scopeType: "repo" | "local", scopeId: string): string {
  const normalized = scopeType === "repo" ? scopeId.trim().toLowerCase() : scopeId.trim();
  return `${scopeType}:${normalized}`;
}

export const homeCatalogEntrySchema = z
  .object({
    pinned: z.boolean().optional(),
    pinnedStamp: lwwStampSchema.optional(),
    archived: z.boolean().optional(),
    archivedStamp: lwwStampSchema.optional(),
    category: designCategorySchema.nullable().optional(),
    categoryStamp: lwwStampSchema.optional(),
    slug: slugSchema.optional(),
    designId: designIdSchema.optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    if ((entry.pinned !== undefined) !== (entry.pinnedStamp !== undefined)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "pinned and pinnedStamp must be paired" });
    }
    if ((entry.archived !== undefined) !== (entry.archivedStamp !== undefined)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "archived and archivedStamp must be paired" });
    }
    if ((entry.category !== undefined) !== (entry.categoryStamp !== undefined)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "category and categoryStamp must be paired" });
    }
  });
export type HomeCatalogEntry = z.infer<typeof homeCatalogEntrySchema>;

/** Portable catalog stored at `catalog/home.json` on the orphan `design-canvas` branch (zero local paths/IDs). */
export const remoteCatalogFileSchema = z
  .object({
    version: z.literal(1),
    entries: z.record(catalogEntryKeySchema, homeCatalogEntrySchema),
    /** Maps legacy `slug:<slug>` keys to canonical `id:<designId>` keys so older devices never resurrect old state. */
    migratedSlugs: z.record(slugCatalogKeySchema, idCatalogKeySchema),
  })
  .strict();
export type RemoteCatalogFile = z.infer<typeof remoteCatalogFileSchema>;

export const localHomeCatalogFileSchema = z
  .object({
    version: z.literal(1),
    deviceId: z.string().min(1).max(64),
    seq: z.number().int().min(0).max(MAX_CATALOG_SEQ),
    /** Keyed by `repo:<owner/repo>` (lowercased) or `local:<storageKey>`. */
    scopes: z.record(catalogScopeKeySchema, remoteCatalogFileSchema),
    /** Optional immutable GitHub repoNodeId bound to each repo scope to prevent cross-repo state leaks. */
    scopeRepoNodeIds: z.record(catalogScopeKeySchema, z.string().min(1).max(128)).optional(),
  })
  .strict();
export type LocalHomeCatalogFile = z.infer<typeof localHomeCatalogFileSchema>;

/** Returns a typed canonical catalog key (`id:<designId>` or `slug:<slug>`) to prevent ID/slug collisions. */
export function canonicalCatalogKey(input: { designId?: string | null; slug: string }): string {
  if (input.designId && designIdSchema.safeParse(input.designId).success) {
    return `id:${input.designId}`;
  }
  return `slug:${input.slug}`;
}

export function slugCatalogKey(slug: string): string {
  return `slug:${slug}`;
}

export const safeWatchPathSchema = z
  .string()
  .min(1)
  .max(256)
  .transform((value) => {
    const trimmed = value.trim().replace(/^\.\//, "");
    return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
  })
  .refine(
    (value) =>
      value.length > 0 &&
      !value.startsWith("/") &&
      !value.includes("\\") &&
      !value.includes("\0") &&
      !value.split("/").some((segment) => segment === "" || segment === "." || segment === "..") &&
      /^[A-Za-z0-9._/*?@+-][A-Za-z0-9._/*?@+/-]*$/.test(value),
    "Watch path must be a safe repository-relative path or glob",
  );

export const livingArtboardKindSchema = z.enum(["auto", "html", "screenshot"]);
export type LivingArtboardKind = z.infer<typeof livingArtboardKindSchema>;

export const livingArtboardConfigSchema = z.object({
  watchPaths: z.array(safeWatchPathSchema).min(1).max(32).optional(),
  reflectedCommit: z
    .string()
    .regex(/^[a-f0-9]{7,40}$/)
    .nullable()
    .optional(),
  kind: livingArtboardKindSchema.optional(),
});
export type LivingArtboardConfig = z.infer<typeof livingArtboardConfigSchema>;

/**
 * Top-level Living Design per-artboard scope extension stored beside `living` on `design.json`.
 * Keeping this at top level preserves it across older hosts (whose `manifestSchema` is `looseObject`
 * while nested `living` strips unknown keys and requires non-empty `watchPaths`).
 */
export const livingScopesSchema = z.object({
  version: z.literal(1).default(1),
  sharedWatchPaths: z.array(safeWatchPathSchema).max(32).optional(),
  ignorePaths: z.array(safeWatchPathSchema).max(32).optional(),
  artboards: z.record(slugSchema, livingArtboardConfigSchema).default({}),
});
export type LivingScopes = z.infer<typeof livingScopesSchema>;

export const livingDesignSchema = z.object({
  watchPaths: z.array(safeWatchPathSchema).min(1).max(32),
  sourceRef: z.string().min(1).max(120).optional(),
  reflectedCommit: z
    .string()
    .regex(/^[a-f0-9]{7,40}$/)
    .nullable(),
});
export type LivingDesign = z.infer<typeof livingDesignSchema>;

export function hasLivingTracking(
  manifest: Pick<Manifest, "living" | "livingScopes"> | null | undefined,
): boolean {
  if (!manifest?.living) return false;
  if (manifest.living.watchPaths.length > 0) return true;
  if ((manifest.livingScopes?.sharedWatchPaths?.length ?? 0) > 0) return true;
  return Object.values(manifest.livingScopes?.artboards ?? {}).some((entry) => (entry.watchPaths?.length ?? 0) > 0);
}

/** Projects a deduplicated legacy `living.watchPaths` union (<=32 entries) without dropping coverage when paths exceed 32. */
export function projectLegacyWatchPaths(
  livingScopes: LivingScopes | null | undefined,
  fallbackWatchPaths: readonly string[] = [],
): string[] {
  const combined = new Set<string>();
  for (const p of livingScopes?.sharedWatchPaths ?? []) combined.add(p);
  for (const entry of Object.values(livingScopes?.artboards ?? {})) {
    for (const p of entry.watchPaths ?? []) combined.add(p);
  }
  if (combined.size === 0) {
    for (const p of fallbackWatchPaths) combined.add(p);
  }
  let list = [...combined].sort();
  if (list.length <= 32) return list;

  // Collapse deepest paths to their parent directories while preserving 100% prefix coverage.
  let current = new Set(list);
  while (current.size > 32) {
    let maxDepth = 0;
    for (const p of current) {
      const depth = p.split("/").length;
      if (depth > maxDepth) maxDepth = depth;
    }
    if (maxDepth <= 1) break;
    const next = new Set<string>();
    for (const p of current) {
      const segs = p.split("/");
      if (segs.length === maxDepth) {
        next.add(segs.slice(0, -1).join("/"));
      } else {
        next.add(p);
      }
    }
    current = next;
  }
  list = [...current].sort();
  if (list.length <= 32) return list;

  const fallback = [...new Set(fallbackWatchPaths)].sort();
  if (fallback.length > 0 && fallback.length <= 32) return fallback;
  return list.slice(0, 32);
}

export const storageKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, "Invalid external storage key");

export const designKindSchema = z.enum(["prototype", "wireframe", "one-pager", "slides", "other"]);
export type DesignKind = z.infer<typeof designKindSchema>;

export const videoSourceIdSchema = z.string().regex(/^v-[a-f0-9]{32}$/);

/** What the canvas knows about a clip without reading it. Where the file is stays on its own computer. */
export const artboardVideoSchema = z.object({
  /** A new one for every file added, so an older version of the design never plays the file that replaced its own. */
  sourceId: videoSourceIdSchema,
  fileName: z.string().min(1).max(255),
  duration: z.number().positive().max(86_400),
  width: z.number().int().min(1).max(16_384),
  height: z.number().int().min(1).max(16_384),
  fps: z.number().positive().max(1000),
  bytes: z.number().int().positive(),
});
export type ArtboardVideo = z.infer<typeof artboardVideoSchema>;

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
  /** Set when the artboard stands for a clip; its page then shows the poster. */
  video: artboardVideoSchema.optional(),
});
export type Artboard = z.infer<typeof artboardSchema>;

/** Video needs 2, which older hosts refuse: they would drop the clips and sync their posters. */
export function manifestVersion(artboards: readonly Pick<Artboard, "video">[]): 1 | 2 {
  return artboards.some(({ video }) => video) ? 2 : 1;
}

export const manifestSchema = z
  .looseObject({
    version: z.union([z.literal(1), z.literal(2)]),
    designId: designIdSchema.optional(),
    title: z.string().min(1).max(200),
    kind: designKindSchema,
    description: z.string().max(4000).optional(),
    /** The provider of the agent that made the design, which can be another one than registered it here. */
    madeWith: z.string().min(1).max(120).optional().catch(undefined),
    artboards: z.array(artboardSchema).min(1).max(48),
    tweaks: tweaksListSchema.optional(),
    living: livingDesignSchema.optional(),
    livingScopes: livingScopesSchema.optional(),
  })
  .superRefine((manifest, ctx) => {
    const needed = manifestVersion(manifest.artboards);
    if (manifest.version < needed) {
      ctx.addIssue({ code: "custom", path: ["version"], message: `A design with video needs version ${needed}` });
    }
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

/** Normalized [0..1] point or bounding box inside a target element (e.g., an <img> screenshot). */
export const anchorRegionSchema = z
  .object({
    kind: z.enum(["point", "box"]),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().min(0).max(1).optional(),
    height: z.number().min(0).max(1).optional(),
  })
  .strict()
  .superRefine((region, ctx) => {
    if (region.kind === "point") {
      if (region.width !== undefined || region.height !== undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Point region must not set width or height" });
      }
      return;
    }
    if (region.width === undefined || region.height === undefined || region.width <= 0 || region.height <= 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Box region requires positive normalized width and height" });
      return;
    }
    if (region.x + region.width > 1.001 || region.y + region.height > 1.001) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Box region must stay within normalized [0, 1] bounds" });
    }
  });
export type AnchorRegion = z.infer<typeof anchorRegionSchema>;

/** Resolves a live pin anchor point and optional box rect from an element rect + normalized region. */
export function resolveRegionGeometry(
  elementRect: Rect | null,
  region: AnchorRegion | undefined,
  fallbackRect: Rect,
): { pinX: number; pinY: number; boxRect: Rect | null; focusRect: Rect } {
  const base = elementRect ?? fallbackRect;
  if (!region) {
    return {
      pinX: base.x + base.width,
      pinY: base.y,
      boxRect: null,
      focusRect: base,
    };
  }
  if (!elementRect) {
    if (region.kind === "box") {
      return {
        pinX: fallbackRect.x + fallbackRect.width,
        pinY: fallbackRect.y,
        boxRect: fallbackRect,
        focusRect: fallbackRect,
      };
    }
    return {
      pinX: fallbackRect.x + fallbackRect.width / 2,
      pinY: fallbackRect.y + fallbackRect.height / 2,
      boxRect: null,
      focusRect: fallbackRect,
    };
  }
  if (region.kind === "point") {
    const px = elementRect.x + region.x * elementRect.width;
    const py = elementRect.y + region.y * elementRect.height;
    return {
      pinX: px,
      pinY: py,
      boxRect: null,
      focusRect: { x: px - 12, y: py - 12, width: 24, height: 24 },
    };
  }
  const bx = elementRect.x + region.x * elementRect.width;
  const by = elementRect.y + region.y * elementRect.height;
  const bw = Math.max(4, (region.width ?? 0) * elementRect.width);
  const bh = Math.max(4, (region.height ?? 0) * elementRect.height);
  const boxRect: Rect = { x: bx, y: by, width: bw, height: bh };
  return {
    pinX: bx + bw,
    pinY: by,
    boxRect,
    focusRect: boxRect,
  };
}

export function formatRegionCoordinates(region: AnchorRegion): string {
  const pct = (v: number) => `${Math.round(Math.max(0, Math.min(1, v)) * 100)}%`;
  if (region.kind === "point") {
    return `point (${pct(region.x)}, ${pct(region.y)})`;
  }
  const x2 = Math.min(1, region.x + (region.width ?? 0));
  const y2 = Math.min(1, region.y + (region.height ?? 0));
  return `box (x=${pct(region.x)}..${pct(x2)}, y=${pct(region.y)}..${pct(y2)})`;
}

export const anchorSchema = z.object({
  artboardId: slugSchema,
  dcId: z.string().max(120).optional(),
  path: z.string().max(2000),
  tag: z.string().max(40),
  text: z.string().max(200),
  html: z.string().max(1200),
  rect: rectSchema,
  region: anchorRegionSchema.optional(),
  /** The moment, in seconds, and the file it was on: a later cut has other pictures at that time. */
  clip: z.object({ sourceId: videoSourceIdSchema, time: z.number().min(0).max(86_400) }).optional(),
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

export function commentsVersion(comments: readonly Comment[]): 1 | 2 | 3 {
  if (comments.some(({ anchor }) => anchor.clip)) return 3;
  return comments.some(({ anchor }) => anchor.region) ? 2 : 1;
}

export const commentsFileSchema = z
  .object({
    /** v2 = has a region anchor, v3 = has a moment in a clip, so that an older host refuses the file instead of dropping them. */
    version: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    nextNumber: z.number().int().min(1),
    comments: z.array(commentSchema),
  })
  .superRefine((file, ctx) => {
    const needed = commentsVersion(file.comments);
    if (file.version < needed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["version"],
        message: `comments.json version ${file.version} cannot contain these anchors; use version ${needed}`,
      });
    }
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

export const designSyncStatusSchema = z.enum([
  "local_only",
  "pending_sync",
  "synced",
  "conflict",
  "public_blocked",
  "offline",
  "error",
]);
export type DesignSyncStatus = z.infer<typeof designSyncStatusSchema>;

/** Baseline of a record written without one: it matches no content, so a remote deletion is never undone. */
export const UNRECORDED_DIGEST = "0".repeat(64);

export const designSyncStateSchema = z.object({
  repositoryId: z.string().min(1),
  repoNodeId: z.string().min(1).nullable().optional(),
  designId: z.string().min(1).optional(),
  baseCommit: z.string().regex(/^[a-f0-9]{7,40}$/).nullable(),
  baseContentDigest: z.string().regex(/^[a-f0-9]{64}$/).nullable().default(UNRECORDED_DIGEST),
  lastSuccessfulSyncAt: z.number().nullable(),
  lastStatus: designSyncStatusSchema.optional(),
  lastError: z.string().max(500).nullable().optional(),
  /** Explicitly tracks unresolved sync conflicts independently of transient offline/error states. */
  unresolvedConflict: z.boolean().optional(),
  conflictReason: z.string().max(500).nullable().optional(),
  conflictLocalDigest: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
  conflictRemoteCommit: z.string().regex(/^[a-f0-9]{7,40}$/).nullable().optional(),
  conflictRemoteDigest: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
});
export type DesignSyncState = z.infer<typeof designSyncStateSchema>;

export const renderErrorSchema = z.object({
  category: z.enum(["unavailable", "timeout", "budget", "process_exit", "invalid_png", "busy", "failed"]),
  stage: z.enum(["resolve", "serve", "capture", "validate", "queue"]),
  exitCode: z.number().int().nullable(),
});
export type RenderError = z.infer<typeof renderErrorSchema>;

export const prCardDesignRecordSchema = z.object({
  renderDegraded: z.boolean().optional(),
  renderErrors: z.array(renderErrorSchema).optional(),
  commit: z.string().regex(/^[a-f0-9]{7,40}$/),
  publishedAt: z.number(),
  title: z.string().max(200),
});
export type PrCardDesignRecord = z.infer<typeof prCardDesignRecordSchema>;

export const prCardStateSchema = z.object({
  repositoryId: z.string().min(1),
  prNumber: z.number().int().min(1),
  commentId: z.number().int().min(1),
  commentUrl: z.string().max(500).optional(),
  lastCommit: z.string().regex(/^[a-f0-9]{7,40}$/).optional(),
  lastPublishedAt: z.number(),
  publishedDesigns: z.record(z.string(), prCardDesignRecordSchema).optional(),
});
export type PrCardState = z.infer<typeof prCardStateSchema>;

export const livingRuntimeStatusSchema = z.enum([
  "fresh",
  "stale",
  "queued",
  "running",
  "candidate_ready",
  "applied",
  "blocked_by_open_comments",
  "blocked_by_local_changes",
  "blocked_by_conflict",
  "blocked_by_unreadable_state",
  "failed",
  "superseded",
  "unknown",
]);
export type LivingRuntimeStatus = z.infer<typeof livingRuntimeStatusSchema>;

/** Persisted requested model/route expectation so runtime and commit-time checks verify full route provenance. */
export const livingRequestedModelSchema = z.object({
  provider: z.string().min(1).max(160),
  isRoute: z.boolean(),
});
export type LivingRequestedModel = z.infer<typeof livingRequestedModelSchema>;

/** Screenshot artboards handed to a standalone recapture session, so a reopened canvas does not ask for them again. */
export const livingRecaptureSchema = z.object({
  agentId: z.string().min(1).max(128),
  targetCommit: z.string().regex(/^[a-f0-9]{7,40}$/),
  targetSource: z.enum(["origin", "head"]).nullable().optional(),
  targetBranch: z.string().max(120).nullable().optional(),
  artboardIds: z.array(slugSchema).min(1).max(48),
  sentAt: z.number().int().min(0),
  runId: z.string().min(1).max(64).optional(),
  designId: z.string().min(1).nullable().optional(),
  workspaceId: z.string().min(1).max(128).optional(),
  requestedModel: livingRequestedModelSchema.nullable().optional(),
  resolvedModel: z.string().max(160).nullable().optional(),
  stagingDir: z.string().max(1024).nullable().optional(),
  isolated: z.boolean().optional(),
  startFiles: z.record(z.string(), z.string().max(64)).optional(),
  startTracking: z
    .object({ sourceRef: z.string().max(120).nullable(), baselines: z.record(z.string(), z.string().nullable()) })
    .optional(),
});
export type LivingRecapture = z.infer<typeof livingRecaptureSchema>;

/** Durable pre-dispatch reservation preventing duplicate recapture spawns across races and daemon restarts. */
export const livingRecaptureReservationSchema = z.object({
  runId: z.string().min(1).max(64),
  designId: z.string().min(1).nullable().optional(),
  workspaceId: z.string().min(1).max(128).optional(),
  targetCommit: z.string().regex(/^[a-f0-9]{7,40}$/),
  targetSource: z.enum(["origin", "head"]).nullable().optional(),
  targetBranch: z.string().max(120).nullable().optional(),
  artboardIds: z.array(slugSchema).min(1).max(48),
  agentId: z.string().min(1).max(128).nullable().optional(),
  messageId: z.string().max(256).nullable().optional(),
  phase: z.enum(["creating", "sending", "running", "failed"]),
  requestedModel: livingRequestedModelSchema.nullable().optional(),
  resolvedModel: z.string().max(160).nullable().optional(),
  stagingDir: z.string().max(1024).nullable().optional(),
  startFiles: z.record(z.string(), z.string().max(64)).optional(),
  startTracking: z
    .object({ sourceRef: z.string().max(120).nullable(), baselines: z.record(z.string(), z.string().nullable()) })
    .optional(),
  startedAt: z.number().int().min(0),
  updatedAt: z.number().int().min(0),
  lastError: z.string().max(500).nullable().optional(),
});
export type LivingRecaptureReservation = z.infer<typeof livingRecaptureReservationSchema>;

/** Where the artboards replaced by the last refresh are kept until the next one. */
export const livingUndoSchema = z.object({
  runId: z.string().min(1).max(64),
  dir: z.string().min(1).max(1024),
});
export type LivingUndo = z.infer<typeof livingUndoSchema>;

export const livingRuntimeStateSchema = z.object({
  commitMode: z.enum(["tool", "disk_fallback"]).optional(),
  status: livingRuntimeStatusSchema,
  designId: z.string().min(1).nullable().optional(),
  runId: z.string().max(64).nullable().optional(),
  /** The workspace the run executes in, which need not be the one that looks at the design. */
  workspaceId: z.string().max(128).nullable().optional(),
  targetCommit: z.string().regex(/^[a-f0-9]{7,40}$/).nullable().optional(),
  targetSource: z.enum(["origin", "head"]).nullable().optional(),
  targetBranch: z.string().max(120).nullable().optional(),
  startDigest: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
  candidateDir: z.string().max(1024).nullable().optional(),
  selectedArtboardIds: z.array(slugSchema).max(48).optional(),
  staleArtboardIds: z.array(slugSchema).max(48).optional(),
  requestedModel: livingRequestedModelSchema.nullable().optional(),
  resolvedModel: z.string().max(160).nullable().optional(),
  dispatchPhase: z.enum(["creating", "sending", "sent"]).nullable().optional(),
  sentAt: z.number().int().min(0).nullable().optional(),
  dispatchMessageId: z.string().max(256).nullable().optional(),
  deadlineAt: z.number().int().min(0).nullable().optional(),
  changedPaths: z.array(z.string().max(512)).max(64).optional(),
  lastCheckedAt: z.number().nullable().optional(),
  lastError: z.string().max(500).nullable().optional(),
  backgroundAgentId: z.string().max(128).nullable().optional(),
  /** Set on runs the user asked for: a finished one installs without another question. */
  applyWhenReady: z.boolean().optional(),
  /** Hash of every design file when the run started, to tell which ones changed underneath it. */
  startFiles: z.record(z.string(), z.string().max(64)).optional(),
  /** What the run was asked to follow; tracking changed meanwhile wins over its result. */
  startTracking: z
    .object({ sourceRef: z.string().max(120).nullable(), baselines: z.record(z.string(), z.string().nullable()) })
    .optional(),
  recapture: livingRecaptureSchema.nullable().optional(),
  recaptureReservation: livingRecaptureReservationSchema.nullable().optional(),
  undo: livingUndoSchema.nullable().optional(),
  updatedAt: z.number(),
});
export type LivingRuntimeState = z.infer<typeof livingRuntimeStateSchema>;

/** Host-local authorization for Living Design LLM execution (never synced to GitHub). */
export const livingAuthRecordSchema = z.object({
  authorized: z.boolean(),
  repoNodeId: z.string().min(1).nullable().optional(),
  repositoryId: z.string().min(1).nullable().optional(),
  designId: z.string().min(1).nullable().optional(),
  livingConfigHash: z.string().regex(/^[a-f0-9]{64}$/),
  authorizedAt: z.number().int().min(0),
  source: z.enum(["local_tool", "local_install", "local_import", "local_confirm", "remote_pull", "remote_sync"]),
});
export type LivingAuthRecord = z.infer<typeof livingAuthRecordSchema>;

/** One workspace's use of one design, in ms since the epoch. */
export const workspaceDesignRefSchema = z.object({
  firstAt: z.number(),
  lastAt: z.number(),
  agentId: z.string().min(1).optional(),
  /** The last change made by one of the workspace's agents, as opposed to someone opening the design. */
  changedAt: z.number().optional(),
});
export type WorkspaceDesignRef = z.infer<typeof workspaceDesignRefSchema>;

export const workspaceUseSchema = z.object({
  at: z.number(),
  designs: z.record(z.string(), workspaceDesignRefSchema),
});
export type WorkspaceUse = z.infer<typeof workspaceUseSchema>;

export const removedDesignSchema = z.object({ designId: z.string().nullable(), at: z.number() });

export const canvasFileSchema = z.looseObject({
  version: z.literal(1),
  canvasId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  workspaceRoot: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  project: z.string().max(200).optional(),
  projectRootPath: z.string().min(1).optional(),
  repositoryId: z.string().max(200).optional(),
  workspaceName: z.string().max(200).optional(),
  agents: z.record(z.string(), agentRecordSchema).optional(),
  syncState: z.record(z.string(), designSyncStateSchema).optional(),
  prCards: z.record(z.string(), prCardStateSchema).optional(),
  livingState: z.record(z.string(), livingRuntimeStateSchema).optional(),
  livingAuth: z.record(z.string(), livingAuthRecordSchema).optional(),
  /** Set on the folder a whole project shares; `workspaceRoot` is then the project's own directory. */
  scope: z.literal("project").optional(),
  /** Which workspaces use the canvas, and which designs each of them works on. */
  workspaces: z.record(z.string(), workspaceUseSchema).optional(),
  /** Designs deleted here, by slug, so a background sync does not bring them back. */
  removed: z.record(z.string(), removedDesignSchema).optional(),
});
export type CanvasFile = z.infer<typeof canvasFileSchema>;

export function isOpen(comment: Comment): boolean {
  return comment.status !== "resolved";
}

/** Whether at least one artboard names its own code, instead of the whole design sharing one list. */
export function hasArtboardScopes(scopes: LivingScopes | null | undefined): boolean {
  return Object.values(scopes?.artboards ?? {}).some((entry) => (entry.watchPaths?.length ?? 0) > 0);
}
