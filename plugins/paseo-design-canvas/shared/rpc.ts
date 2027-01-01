import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import {
  anchorSchema,
  artboardSchema,
  catalogScopeKeySchema,
  commentSchema,
  commentStatusSchema,
  designCategorySchema,
  designIdSchema,
  designKindSchema,
  designSyncStatusSchema,
  editTextSchema,
  formatCatalogScopeKey,
  homeCatalogEntrySchema,
  livingRuntimeStatusSchema,
  manifestSchema,
  MAX_CATALOG_SEQ,
  MAX_CATALOG_TS,
  moveStyleSchema,
  renderErrorSchema,
  slugSchema,
  storageKeySchema,
  textTargetSchema,
} from "./design";
import { tweakValueSchema } from "./tweaks";

export const repoIdInputSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Invalid repositoryId")
  .transform((value) => value.toLowerCase());

export const storageInput = z
  .object({
    workspaceId: z.string().min(1).optional(),
    storageKey: storageKeySchema.optional(),
  })
  .refine((v) => Boolean(v.workspaceId || v.storageKey), "Either workspaceId or storageKey is required");

const designInput = z
  .object({
    workspaceId: z.string().min(1).optional(),
    storageKey: storageKeySchema.optional(),
    slug: slugSchema,
  })
  .refine((v) => Boolean(v.workspaceId || v.storageKey), "Either workspaceId or storageKey is required");

const coverInput = z
  .object({
    workspaceId: z.string().min(1).optional(),
    storageKey: storageKeySchema.optional(),
    repositoryId: repoIdInputSchema.optional(),
    slug: slugSchema,
  })
  .refine(
    (v) => Boolean(v.workspaceId || v.storageKey || v.repositoryId),
    "Either workspaceId, storageKey, or repositoryId is required",
  );

export const designSummarySchema = z.object({
  slug: slugSchema,
  designId: designIdSchema.nullable().optional(),
  title: z.string(),
  kind: designKindSchema.nullable(),
  artboards: z.number().int(),
  openComments: z.number().int(),
  hasLiving: z.boolean().optional(),
  /** How many of the artboards are clips, and how long those run together, in seconds. */
  clips: z.number().int().optional(),
  clipSeconds: z.number().optional(),
  madeWith: z.string().optional(),
  error: z.string().nullable(),
});
export type DesignSummary = z.infer<typeof designSummarySchema>;

export const listDesigns = defineRpc({
  name: "list_designs",
  input: storageInput,
  output: z.object({
    initialized: z.boolean(),
    storagePath: z.string(),
    storageKey: storageKeySchema.nullable().optional(),
    projectId: z.string().nullable().optional(),
    project: z.string().nullable().optional(),
    repositoryId: z.string().nullable().optional(),
    readOnly: z.boolean(),
    designs: z.array(designSummarySchema),
    version: z.string(),
  }),
});

export const artboardViewSchema = artboardSchema.extend({
  html: z.string().nullable(),
  error: z.string().nullable(),
  version: z.string(),
  /** Hash of HTML and non-tweaks local assets; unchanged by tweaks.css writes alone. */
  contentVersion: z.string().optional(),
  /** When true, client renders in a strictly script-free sandbox (used for untrusted remote covers). */
  staticOnly: z.boolean().optional(),
  source: z.string(),
});
export type ArtboardView = z.infer<typeof artboardViewSchema>;

export const designViewSchema = z.object({
  slug: slugSchema,
  storagePath: z.string(),
  readOnly: z.boolean(),
  manifest: manifestSchema.nullable(),
  error: z.string().nullable(),
  artboards: z.array(artboardViewSchema),
  comments: z.array(commentSchema),
  tweakValues: z.record(z.string(), tweakValueSchema),
  /** Where the clips are on the design's own computer, by source, for the agent there. */
  clipPaths: z.record(z.string(), z.string()).optional(),
  version: z.string(),
});
export type DesignView = z.infer<typeof designViewSchema>;

export const getDesign = defineRpc({
  name: "get_design",
  input: designInput,
  output: designViewSchema,
});

export const getDesignVersion = defineRpc({
  name: "get_design_version",
  input: designInput,
  output: z.object({ version: z.string() }),
});

export const addComment = defineRpc({
  name: "add_comment",
  input: designInput.extend({ body: z.string().trim().min(1).max(4000), anchor: anchorSchema }),
  output: z.object({ comment: commentSchema }),
});

export const updateComment = defineRpc({
  name: "update_comment",
  input: designInput.extend({
    id: z.string(),
    body: z.string().trim().min(1).max(4000).optional(),
    status: commentStatusSchema.optional(),
  }),
  output: z.object({ comment: commentSchema }),
});

export const deleteComment = defineRpc({
  name: "delete_comment",
  input: designInput.extend({ id: z.string() }),
  output: z.object({}),
});

export const markCommentsSent = defineRpc({
  name: "mark_comments_sent",
  input: designInput.extend({
    ids: z.array(z.string()).min(1),
    expectedBodies: z.record(z.string(), z.string()).optional(),
  }),
  output: z.object({
    markedIds: z.array(z.string()).optional(),
    skippedIds: z.array(z.string()).optional(),
  }),
});

export const initCanvas = defineRpc({
  name: "init_canvas",
  input: z.object({ workspaceId: z.string().min(1) }),
  output: z.object({ created: z.boolean(), storagePath: z.string() }),
});

export const moveElement = defineRpc({
  name: "move_element",
  input: designInput.extend({
    artboardId: slugSchema,
    dcId: z.string().min(1).max(120),
    style: moveStyleSchema,
    expected: z.string(),
  }),
  output: z.object({ source: z.string(), version: z.string() }),
});

export const moveArtboard = defineRpc({
  name: "move_artboard",
  input: designInput.extend({
    artboardId: slugSchema,
    position: z.object({ x: z.number().int(), y: z.number().int() }).nullable(),
  }),
  output: z.object({}),
});

export const renameDesign = defineRpc({
  name: "rename_design",
  input: designInput.extend({ title: z.string().trim().min(1).max(200) }),
  output: z.object({ title: z.string() }),
});

export const deleteDesign = defineRpc({
  name: "delete_design",
  input: designInput,
  output: z.object({ trashedTo: z.string() }),
});

export const designVersionSchema = z.object({
  id: z.string().max(200),
  editedAt: z.number(),
  /** The start of its look/content digest, so the same version found on two computers is listed once. */
  digest: z.string(),
  /** Shortened full content digest (comments included) to distinguish identical looks with different comments. */
  contentDigest: z.string().optional(),
  /** What made it: a chat, by its title, or a sync with the code. Left out when that is not known. */
  madeBy: z.discriminatedUnion("kind", [z.object({ kind: z.literal("chat"), title: z.string() }), z.object({ kind: z.literal("sync") })]).optional(),
});
export type DesignVersion = z.infer<typeof designVersionSchema>;

export const listDesignVersions = defineRpc({
  name: "list_design_versions",
  input: designInput,
  /** `current` is this computer's own, which can be an older version of the design than the one on a card. */
  output: z.object({ current: designVersionSchema, versions: z.array(designVersionSchema) }),
});

export const restoreDesignVersion = defineRpc({
  name: "restore_design_version",
  input: designInput.extend({ versionId: z.string().min(1).max(200) }),
  output: z.object({}),
});

export const editText = defineRpc({
  name: "edit_text",
  input: designInput.extend({
    artboardId: slugSchema,
    target: textTargetSchema,
    before: editTextSchema,
    after: editTextSchema,
    expected: z.string(),
  }),
  output: z.object({ source: z.string(), version: z.string() }),
});

export const saveTweaks = defineRpc({
  name: "save_tweaks",
  input: designInput.extend({
    values: z.record(z.string(), tweakValueSchema),
  }),
  output: z.object({
    values: z.record(z.string(), tweakValueSchema),
    versions: z.record(z.string(), z.string()),
  }),
});

export const repoPolicyStatusSchema = z.enum([
  "allowed_private",
  "allowed_public",
  "blocked_public",
  "blocked_unknown",
  "non_github",
  "sync_off",
]);
export type RepoPolicyStatus = z.infer<typeof repoPolicyStatusSchema>;

export const homeDesignSchema = designSummarySchema.extend({
  /** Stable unique card identifier distinguishing local/remote/conflict copies inside a project. */
  cardId: z.string().min(1),
  designId: designIdSchema.nullable(),
  source: z.enum(["local", "remote"]),
  hasLiving: z.boolean(),
  livingStatus: livingRuntimeStatusSchema.nullable(),
  livingCandidateReady: z.boolean(),
  livingStaleArtboardCount: z.number().int().min(0).optional(),
  livingTotalArtboardCount: z.number().int().min(0).optional(),
  category: designCategorySchema,
  categoryOverride: designCategorySchema.nullable(),
  pinned: z.boolean(),
  pinnedAt: z.number().nullable(),
  archived: z.boolean(),
  archivedAt: z.number().nullable(),
  catalogScopeType: z.enum(["repo", "local"]),
  catalogScopeId: z.string().min(1),
  syncScope: z.enum(["github", "local_only"]),
  repositoryId: z.string().nullable(),
  /** Unambiguous single-repo hint preserved on orphaned unassigned designs for cross-host rescue. */
  originRepositoryId: z.string().nullable().optional(),
  remoteCommit: z.string().nullable(),
  remoteContentDigest: z.string().nullable().optional(),
  /** Portable content digest shared by local and remote copies for exact deduplication and cover stability. */
  contentDigest: z.string().nullable().optional(),
  /** Full resolved LWW catalog entry (including tombstone stamps) for cross-host state convergence. */
  catalogEntry: homeCatalogEntrySchema.nullable().optional(),
  workspaceId: z.string().nullable(),
  storageKey: storageKeySchema.nullable(),
  directory: z.string().nullable(),
  workspaceName: z.string().nullable(),
  orphaned: z.boolean(),
  updatedAt: z.number(),
  coverVersion: z.string().optional(),
  agentId: z.string().nullable(),
  agentTitle: z.string().nullable(),
  agentProvider: z.string().nullable(),
  agentArchived: z.boolean(),
  /** When the user last looked at it on this computer. Older hosts leave it out. */
  seenAt: z.number().optional(),
  /** It arrived from GitHub and nobody here has opened it, so its cover runs no scripts. */
  unopened: z.boolean().optional(),
});
export type HomeDesign = z.infer<typeof homeDesignSchema>;

export const homeProjectSchema = z.object({
  projectKey: z.string().min(1),
  projectId: z.string().nullable(),
  project: z.string(),
  projectRootPath: z.string().nullable(),
  repositoryId: z.string().nullable(),
  syncPolicy: repoPolicyStatusSchema.nullable(),
  activeWorkspaceId: z.string().nullable(),
  remoteLastFetchedAt: z.number().nullable(),
  unassigned: z.boolean(),
  designs: z.array(homeDesignSchema),
});
export type HomeProject = z.infer<typeof homeProjectSchema>;

export const listHome = defineRpc({
  name: "list_home",
  input: z.object({}),
  output: z.object({
    projects: z.array(homeProjectSchema),
    hasSyncRepos: z.boolean().default(false),
  }),
});

export const updateHomeDesignState = defineRpc({
  name: "update_home_design_state",
  input: z
    .object({
      scopeType: z.enum(["repo", "local"]),
      scopeId: z.string().trim().min(1).max(200),
      designId: designIdSchema.nullable().optional(),
      slug: slugSchema,
      /** Optional lower-bound LWW stamp observed across peer hosts so slow-clock mutations strictly win. */
      minStampTs: z.number().int().min(0).max(MAX_CATALOG_TS).optional(),
      minStampSeq: z.number().int().min(0).max(MAX_CATALOG_SEQ).optional(),
      patch: z
        .object({
          pinned: z.boolean().optional(),
          archived: z.boolean().optional(),
          category: designCategorySchema.nullable().optional(),
        })
        .refine(
          (v) => v.pinned !== undefined || v.archived !== undefined || v.category !== undefined,
          "At least one state field must be updated",
        ),
    })
    .superRefine((value, ctx) => {
      const checked = catalogScopeKeySchema.safeParse(formatCatalogScopeKey(value.scopeType, value.scopeId));
      if (!checked.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["scopeId"],
          message: checked.error.issues[0]?.message ?? "Invalid catalog scopeId",
        });
      }
    }),
  output: z.object({
    entry: homeCatalogEntrySchema,
    synced: z.enum(["queued", "local_only"]),
    policyReason: z.string().nullable(),
  }),
});

export const markDesignSeen = defineRpc({
  name: "mark_design_seen",
  input: designInput,
  output: z.object({ seenAt: z.number() }),
});

export const refreshHomeRemote = defineRpc({
  name: "refresh_home_remote",
  input: z.object({
    repositoryId: repoIdInputSchema.optional(),
    force: z.boolean().optional(),
  }),
  output: z.object({
    refreshedRepos: z.array(z.string()),
    syncedCatalogs: z.array(z.string()),
    skippedRepos: z.array(z.object({ repositoryId: z.string(), reason: z.string() })),
    errors: z.array(z.object({ repositoryId: z.string(), error: z.string() })),
  }),
});

export const pullRemoteDesign = defineRpc({
  name: "pull_remote_design",
  input: z.object({
    repositoryId: repoIdInputSchema,
    slug: slugSchema,
    designId: designIdSchema.nullable().optional(),
    expectedCommit: z.string().regex(/^[a-f0-9]{7,40}$/).nullable().optional(),
    expectedContentDigest: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
    workspaceId: z.string().min(1).nullable().optional(),
  }),
  output: z.object({
    workspaceId: z.string().nullable(),
    storageKey: storageKeySchema.nullable(),
    slug: slugSchema,
    alreadyLocal: z.boolean(),
    agentId: z.string().nullable().optional(),
  }),
});

export const getCover = defineRpc({
  name: "get_cover",
  input: coverInput,
  output: z.object({ cover: artboardViewSchema.nullable() }),
});

export const getCoverImage = defineRpc({
  name: "get_cover_image",
  input: coverInput.extend({
    /** A small JPEG that a device keeps for when this computer is away. */
    small: z.boolean().optional(),
  }),
  output: z.object({
    dataUrl: z.string().nullable(),
    version: z.string().nullable(),
    /** The same cover as a page without scripts, for when this computer cannot turn it into an image. */
    page: z.object({ html: z.string(), width: z.number(), height: z.number() }).nullable().optional(),
    /** How wide the pictured page is by itself, which tells a phone screen from a board. */
    pageWidth: z.number().optional(),
    renderDegraded: z.boolean().optional(),
    renderError: renderErrorSchema.optional(),
  }),
});

export const exportDesign = defineRpc({
  name: "export_design",
  input: designInput,
  output: z.object({ fileName: z.string(), base64: z.string() }),
});

export const exportArtboardPng = defineRpc({
  name: "export_artboard_png",
  input: designInput.extend({
    artboardId: slugSchema,
    height: z.number().int().min(120).max(8192).optional(),
    scale: z.union([z.literal(1), z.literal(2)]).optional(),
  }),
  output: z.object({
    fileName: z.string(),
    base64: z.string(),
    width: z.number().int(),
    height: z.number().int(),
    scale: z.union([z.literal(1), z.literal(2)]),
    scaleClamped: z.boolean().optional(),
  }),
});

export const exportAllPngs = defineRpc({
  name: "export_all_pngs",
  input: designInput.extend({
    heights: z.record(z.string(), z.number().int().min(120).max(8192)).optional(),
    scale: z.union([z.literal(1), z.literal(2)]).optional(),
  }),
  output: z.object({
    fileName: z.string(),
    base64: z.string(),
    scaleClamped: z.boolean().optional(),
    count: z.number().int(),
  }),
});

export const uploadAsset = defineRpc({
  name: "upload_asset",
  input: designInput.extend({
    fileName: z.string().min(1).max(200),
    mimeType: z.string().min(1).max(100),
    base64: z.string().min(1).max(12_000_000),
    artboardId: slugSchema.optional(),
    mode: z.enum(["upload-only", "replace", "insert"]).default("upload-only"),
    targetDcId: z.string().min(1).max(120).optional(),
    position: z.object({ x: z.number(), y: z.number() }).optional(),
    expected: z.string().optional(),
  }),
  output: z.object({
    assetPath: z.string(),
    dcId: z.string().nullable(),
    source: z.string().nullable(),
    version: z.string().nullable(),
  }),
});

export const removeInsertedImage = defineRpc({
  name: "remove_inserted_image",
  input: designInput.extend({
    artboardId: slugSchema,
    dcId: z.string().min(1).max(120),
    expected: z.string(),
  }),
  output: z.object({ source: z.string(), version: z.string() }),
});

export const importDesign = defineRpc({
  name: "import_design",
  input: storageInput.extend({
    base64: z.string().min(1).max(40_000_000),
  }),
  output: z.object({
    slug: slugSchema,
    title: z.string(),
    kept: z.array(z.string()),
  }),
});

export const usesCanvas = defineRpc({
  name: "uses_canvas",
  input: z.object({ workspaceId: z.string().min(1) }),
  output: z.object({ initialized: z.boolean(), storagePath: z.string() }),
});

export const workspaceAgentSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  provider: z.string(),
  model: z.string().nullable(),
  status: z.string(),
  updatedAt: z.string().nullable(),
});
export type WorkspaceAgentSummary = z.infer<typeof workspaceAgentSummarySchema>;

export const listWorkspaceAgents = defineRpc({
  name: "list_workspace_agents",
  input: z.object({ workspaceId: z.string().min(1) }),
  output: z.object({ agents: z.array(workspaceAgentSummarySchema) }),
});

export const verifyWorkspaceAgent = defineRpc({
  name: "verify_workspace_agent",
  input: z.object({
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
  }),
  output: z.object({
    valid: z.boolean(),
    reason: z.string().nullable(),
    agent: workspaceAgentSummarySchema.nullable(),
  }),
});

export const launchModelOptionSchema = z.object({
  /** `provider/model` string passed to agents.create. */
  value: z.string().min(1).max(256),
  provider: z.string().min(1).max(120),
  model: z.string().min(1).max(160),
  label: z.string().min(1).max(200),
  description: z.string().max(300).nullable().optional(),
  isRoute: z.boolean().optional(),
  modeId: z.string().max(64).nullable().optional(),
  thinkingOptionId: z.string().max(64).nullable().optional(),
});
export type LaunchModelOption = z.infer<typeof launchModelOptionSchema>;

export const launchModelProviderGroupSchema = z.object({
  provider: z.string().min(1),
  label: z.string().min(1),
  models: z.array(launchModelOptionSchema),
});
export type LaunchModelProviderGroup = z.infer<typeof launchModelProviderGroupSchema>;

export const listLaunchModels = defineRpc({
  name: "list_launch_models",
  input: z.object({
    /** Null for a design no workspace has open. */
    workspaceId: z.string().min(1).nullable(),
    activeLeftAgentId: z.string().min(1).nullable().optional(),
  }),
  output: z.object({
    inherited: launchModelOptionSchema.nullable(),
    routes: z.array(launchModelOptionSchema),
    providers: z.array(launchModelProviderGroupSchema),
  }),
});

/** Finds the workspace and chat a design is being worked on in; both are null when there is none. */
export const findDesignPlace = defineRpc({
  name: "find_design_place",
  input: designInput,
  output: z.object({
    workspaceId: z.string().nullable(),
    agentId: z.string().nullable(),
    /** False when that chat merely is in the same workspace and may be about something else. */
    isOwnChat: z.boolean().optional(),
  }),
});

/** Sends the first message about a design, creating the workspace and chat it needs. */
export const startDesignChat = defineRpc({
  name: "start_design_chat",
  input: designInput.extend({
    prompt: z.string().min(1).max(200_000),
    messageId: z.string().min(1).max(128),
    provider: z.string().min(1).max(256).optional(),
    modeId: z.string().min(1).max(64).optional(),
    thinkingOptionId: z.string().min(1).max(64).optional(),
  }),
  output: z.object({ workspaceId: z.string(), agentId: z.string() }),
});

export const createDesignAgent = defineRpc({
  name: "create_design_agent",
  input: designInput.extend({
    operationId: z.string().min(1).max(128).optional(),
    /** Optional explicit `provider/model` selection (e.g. `smart-router/feature` or `codex/gpt-6.3-astra`). */
    provider: z.string().min(1).max(256).optional(),
    modeId: z.string().min(1).max(64).optional(),
    thinkingOptionId: z.string().min(1).max(64).optional(),
    /** Active left-pane agent in this workspace to inherit model/route/mode/thinking from when provider is omitted. */
    inheritFromAgentId: z.string().min(1).nullable().optional(),
  }),
  output: z.object({
    agentId: z.string(),
    workspaceId: z.string(),
    title: z.string().optional(),
    provider: z.string().optional(),
    model: z.string().nullable().optional(),
    reused: z.boolean().optional(),
  }),
});

export const rememberDesignAgentRpc = defineRpc({
  name: "remember_design_agent",
  input: designInput.extend({
    agentId: z.string().min(1),
  }),
  output: z.object({}),
});

// ---- GitHub Sync, PR Decision Card, and Living Design ------------------------------------

export const designSyncItemSchema = z.object({
  slug: slugSchema,
  status: designSyncStatusSchema,
  baseCommit: z.string().nullable(),
  lastSuccessfulSyncAt: z.number().nullable(),
  lastError: z.string().nullable(),
  unresolvedConflict: z.boolean().optional(),
  conflictReason: z.string().nullable().optional(),
  conflictLocalDigest: z.string().nullable().optional(),
  conflictRemoteCommit: z.string().nullable(),
  conflictRemoteDigest: z.string().nullable().optional(),
  livingStatus: livingRuntimeStatusSchema.nullable(),
  livingHasTracking: z.boolean().optional(),
  livingCandidateReady: z.boolean(),
  livingStaleArtboardIds: z.array(slugSchema).optional(),
  livingStaleCount: z.number().int().min(0).optional(),
  livingTotalArtboards: z.number().int().min(0).optional(),
  livingRunId: z.string().max(64).nullable().optional(),
  livingSelectedArtboards: z.array(slugSchema).optional(),
});
export type DesignSyncItem = z.infer<typeof designSyncItemSchema>;

export const getSyncStatus = defineRpc({
  name: "get_sync_status",
  input: storageInput.extend({
    slug: slugSchema.optional(),
    refreshVisibility: z.boolean().optional(),
  }),
  output: z.object({
    repositoryId: z.string().nullable(),
    defaultBranch: z.string().nullable(),
    policy: repoPolicyStatusSchema,
    policyReason: z.string().nullable(),
    activePrNumber: z.number().int().nullable(),
    activePrUrl: z.string().nullable(),
    designs: z.array(designSyncItemSchema),
  }),
});

export const syncDesignOutcomeSchema = z.object({
  slug: slugSchema,
  action: z.enum([
    "noop",
    "pushed",
    "pulled",
    "baseline_aligned",
    "conflict",
    "local_missing_remote_exists",
    "blocked",
    "error",
  ]),
  commit: z.string().nullable(),
  error: z.string().nullable(),
});
export type SyncDesignOutcome = z.infer<typeof syncDesignOutcomeSchema>;

export const syncDesigns = defineRpc({
  name: "sync_designs",
  input: storageInput.extend({
    slug: slugSchema.optional(),
    allowPullNew: z.boolean().optional(),
  }),
  output: z.object({
    repositoryId: z.string().nullable(),
    policy: repoPolicyStatusSchema,
    policyReason: z.string().nullable(),
    remoteCommit: z.string().nullable(),
    results: z.array(syncDesignOutcomeSchema),
  }),
});

export const resolveSyncConflict = defineRpc({
  name: "resolve_sync_conflict",
  input: designInput.extend({
    strategy: z.enum(["keep-local", "accept-remote"]),
    expectedRemoteCommit: z.string().nullable().optional(),
    expectedRemoteDigest: z.string().nullable().optional(),
    expectedLocalDigest: z.string().nullable().optional(),
  }),
  output: z.object({
    slug: slugSchema,
    action: z.enum(["pushed", "pulled", "noop"]),
    commit: z.string().nullable(),
  }),
});

export const deleteRemoteDesign = defineRpc({
  name: "delete_remote_design",
  input: z.object({
    workspaceId: z.string().min(1),
    slug: slugSchema,
    expectedRemoteCommit: z.string().nullable().optional(),
  }),
  output: z.object({
    slug: slugSchema,
    deleted: z.boolean(),
    commit: z.string().nullable(),
  }),
});

export const publishPrDecisionCard = defineRpc({
  name: "publish_pr_decision_card",
  input: designInput.extend({
    prNumber: z.number().int().min(1).optional(),
  }),
  output: z.object({
    repositoryId: z.string(),
    prNumber: z.number().int(),
    prUrl: z.string().nullable(),
    commit: z.string(),
    commentId: z.number().int(),
    commentUrl: z.string().nullable(),
    renderedArtboards: z.number().int(),
    renderDegraded: z.boolean().optional(),
    renderErrors: z.array(renderErrorSchema).optional(),
    reusedArtboards: z.number().int(),
    warnings: z.array(z.string()),
  }),
});

export const livingFilteredReasonSchema = z.enum([
  "ignored_path",
  "test_or_fixture",
  "docs_or_config",
  "comments_or_imports_only",
]);
export type LivingFilteredReason = z.infer<typeof livingFilteredReasonSchema>;

export const livingFilteredPathSchema = z.object({
  path: z.string().max(512),
  reason: livingFilteredReasonSchema,
});
export type LivingFilteredPath = z.infer<typeof livingFilteredPathSchema>;

export const livingArtboardImpactSchema = z.object({
  artboardId: slugSchema,
  title: z.string().max(200),
  file: z.string().max(256),
  kind: z.enum(["html", "screenshot"]),
  kindSource: z.enum(["explicit", "auto"]),
  kindReason: z.string().max(240),
  status: z.enum(["fresh", "stale", "unknown"]),
  reflectedCommit: z.string().nullable(),
  targetCommit: z.string().nullable(),
  watchPaths: z.array(z.string()),
  sharedWatchPaths: z.array(z.string()),
  uiChangedPaths: z.array(z.string()),
  sharedChangedPaths: z.array(z.string()),
  filteredPaths: z.array(livingFilteredPathSchema),
  dirtyPaths: z.array(z.string()),
  openComments: z.number().int().min(0),
  reason: z.string().nullable(),
});
export type LivingArtboardImpact = z.infer<typeof livingArtboardImpactSchema>;

export const livingAuthStateSchema = z.object({
  authorized: z.boolean(),
  source: z.string().nullable(),
  reason: z.string().nullable(),
});
export type LivingAuthState = z.infer<typeof livingAuthStateSchema>;

export const livingPendingRefreshSchema = z.object({
  commitMode: z.enum(["tool", "disk_fallback"]).optional(),
  status: livingRuntimeStatusSchema,
  runId: z.string().nullable(),
  targetCommit: z.string().nullable(),
  selectedArtboardIds: z.array(slugSchema),
  candidateReady: z.boolean(),
  applyWhenReady: z.boolean(),
  resolvedModel: z.string().nullable(),
  lastError: z.string().nullable(),
  deadlineAt: z.number().nullable(),
});
export type LivingPendingRefresh = z.infer<typeof livingPendingRefreshSchema>;

export const livingImpactReportSchema = z.object({
  gitPreflightError: z.string().optional(),
  slug: slugSchema,
  designId: z.string().nullable(),
  livingConfigHash: z.string().nullable(),
  liveDigest: z.string().nullable(),
  hasLiving: z.boolean(),
  livingEnabled: z.boolean(),
  status: livingRuntimeStatusSchema,
  sourceBranch: z.string().nullable(),
  targetSource: z.enum(["origin", "head", "none"]),
  reflectedCommit: z.string().nullable(),
  targetCommit: z.string().nullable(),
  originFetched: z.boolean(),
  checkedAt: z.number(),
  staleArtboardCount: z.number().int().min(0),
  totalArtboardCount: z.number().int().min(0),
  openCommentCount: z.number().int().min(0),
  hasSyncConflict: z.boolean(),
  authState: livingAuthStateSchema,
  sharedWatchPaths: z.array(z.string()),
  ignorePaths: z.array(z.string()),
  artboards: z.array(livingArtboardImpactSchema),
  pendingRefresh: livingPendingRefreshSchema.nullable(),
  recapture: z
    .object({
      agentId: z.string(),
      targetCommit: z.string(),
      artboardIds: z.array(slugSchema),
      sentAt: z.number(),
      /** False once the recapture session stopped or failed without finishing these artboards. */
      active: z.boolean(),
      state: z.enum(["running", "waiting_permission", "stopped", "failed", "unknown"]).optional(),
      resolvedModel: z.string().nullable().optional(),
      error: z.string().nullable().optional(),
      isolated: z.boolean().optional(),
    })
    .nullable(),
  error: z.string().nullable(),
});
export type LivingImpactReport = z.infer<typeof livingImpactReportSchema>;

export const livingCheckItemSchema = z.object({
  slug: slugSchema,
  status: livingRuntimeStatusSchema,
  reflectedCommit: z.string().nullable(),
  targetCommit: z.string().nullable(),
  changedPaths: z.array(z.string()),
  dirtyPaths: z.array(z.string()),
  candidateReady: z.boolean(),
  staleArtboardIds: z.array(slugSchema).optional(),
  totalArtboards: z.number().int().min(0).optional(),
  runId: z.string().nullable().optional(),
  error: z.string().nullable(),
});
export type LivingCheckItem = z.infer<typeof livingCheckItemSchema>;

export const checkLivingDesigns = defineRpc({
  name: "check_living_designs",
  input: storageInput.extend({
    slug: slugSchema.optional(),
    fetchOrigin: z.boolean().optional(),
  }),
  output: z.object({
    defaultBranch: z.string().nullable(),
    items: z.array(livingCheckItemSchema),
  }),
});

export const getLivingImpact = defineRpc({
  name: "get_living_impact",
  input: designInput.extend({
    fetchOrigin: z.boolean().optional(),
  }),
  output: livingImpactReportSchema,
});

/**
 * The one-click update: checks the latest upstream code, starts refreshing the affected HTML
 * artboards, and launches a standalone non-Opus recapture session on the host for affected
 * screenshot artboards. `recaptureArtboardIds` stays empty so unrefreshed clients never send
 * recapture prompts into the left design chat.
 */
export const syncLivingDesign = defineRpc({
  name: "sync_living_design",
  input: designInput,
  output: z.object({
    slug: slugSchema,
    report: livingImpactReportSchema,
    refreshingArtboardIds: z.array(slugSchema),
    /** Legacy client-handoff field kept empty so older unrefreshed tabs never touch the left chat. */
    recaptureArtboardIds: z.array(slugSchema),
    /** Screenshot artboards currently being recaptured by the host-managed standalone session. */
    recapturingArtboardIds: z.array(slugSchema).optional(),
    /** Agent ID of the host-managed standalone screenshot recapture session, when active. */
    recaptureAgentId: z.string().nullable().optional(),
    /** Why no artboard was started although some are affected. */
    paused: z.enum(["comments", "conflict"]).nullable(),
    error: z.string().nullable(),
  }),
});

export const recordLivingRecapture = defineRpc({
  name: "record_living_recapture",
  input: z.object({
    workspaceId: z.string().min(1),
    slug: slugSchema,
    agentId: z.string().min(1).max(128),
    targetCommit: z.string().regex(/^[a-f0-9]{7,40}$/),
    artboardIds: z.array(slugSchema).min(1).max(48),
  }),
  output: z.object({}),
});

/** Puts back the artboards the last refresh replaced, unless they were edited since. */
export const undoLivingRefresh = defineRpc({
  name: "undo_living_refresh",
  input: designInput.extend({
    runId: z.string().min(1).max(64),
  }),
  output: z.object({ slug: slugSchema }),
});

export const livingBaselineSnapshotSchema = z.object({
  designReflectedCommit: z.string().regex(/^[a-f0-9]{7,40}$/).nullable(),
  artboards: z.record(
    slugSchema,
    z.object({
      present: z.boolean(),
      reflectedCommit: z.string().regex(/^[a-f0-9]{7,40}$/).nullable().optional(),
    }),
  ),
  postAlignDigest: z.string().regex(/^[a-f0-9]{64}$/),
  /** Populated on subset alignments so unrelated artboard updates (e.g. screenshot commits) do not break Undo. */
  scopedArtboardIds: z.array(slugSchema).max(48).optional(),
  expectedAlignedCommit: z.string().regex(/^[a-f0-9]{7,40}$/).optional(),
  scopedFileHashes: z.record(z.string(), z.string().max(64)).optional(),
});
export type LivingBaselineSnapshot = z.infer<typeof livingBaselineSnapshotSchema>;

export const markLivingAligned = defineRpc({
  name: "mark_living_aligned",
  input: designInput.extend({
    artboardIds: z.array(slugSchema).max(48).optional(),
    targetCommit: z.string().regex(/^[a-f0-9]{7,40}$/).optional(),
  }),
  output: z.object({
    slug: slugSchema,
    alignedArtboardIds: z.array(slugSchema),
    targetCommit: z.string(),
    allAligned: z.boolean(),
    undoSnapshot: livingBaselineSnapshotSchema,
  }),
});

export const restoreLivingBaselines = defineRpc({
  name: "restore_living_baselines",
  input: designInput.extend({
    snapshot: livingBaselineSnapshotSchema,
  }),
  output: z.object({
    slug: slugSchema,
    restored: z.boolean(),
  }),
});

export const listLivingModels = defineRpc({
  name: "list_living_models",
  input: z.object({}),
  output: z.object({
    autoResolved: z.string().nullable(),
    autoError: z.string().nullable(),
    options: z.array(
      z.object({
        value: z.string(),
        label: z.string(),
        description: z.string().nullable().optional(),
        isRoute: z.boolean(),
      }),
    ),
  }),
});

export const applyLivingCandidate = defineRpc({
  // Not "apply_living_candidate": a client from before one-click sync used that name to discard as well.
  name: "install_living_refresh",
  input: designInput.extend({
    expectedRunId: z.string().min(1).max(64),
  }),
  output: z.object({
    slug: slugSchema,
    status: livingRuntimeStatusSchema,
    appliedCommit: z.string().nullable(),
    /** Accepted by `undoLivingRefresh` until the next refresh is applied. */
    undoRunId: z.string().nullable(),
    error: z.string().nullable().optional(),
  }),
});
