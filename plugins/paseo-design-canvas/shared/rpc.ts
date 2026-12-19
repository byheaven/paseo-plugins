import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import {
  anchorSchema,
  artboardSchema,
  commentSchema,
  commentStatusSchema,
  designKindSchema,
  editTextSchema,
  manifestSchema,
  moveStyleSchema,
  slugSchema,
  storageKeySchema,
  textTargetSchema,
} from "./design";
import { tweakValueSchema } from "./tweaks";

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

export const designSummarySchema = z.object({
  slug: slugSchema,
  title: z.string(),
  kind: designKindSchema.nullable(),
  artboards: z.number().int(),
  openComments: z.number().int(),
  error: z.string().nullable(),
});
export type DesignSummary = z.infer<typeof designSummarySchema>;

export const listDesigns = defineRpc({
  name: "list_designs",
  input: storageInput,
  output: z.object({
    initialized: z.boolean(),
    storagePath: z.string(),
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

export const homeDesignSchema = designSummarySchema.extend({
  updatedAt: z.number(),
  coverVersion: z.string().optional(),
  agentId: z.string().nullable(),
  agentTitle: z.string().nullable(),
  agentProvider: z.string().nullable(),
  agentArchived: z.boolean(),
});
export type HomeDesign = z.infer<typeof homeDesignSchema>;

export const homeProjectSchema = z.object({
  workspaceId: z.string().nullable(),
  storageKey: storageKeySchema.nullable(),
  directory: z.string(),
  storagePath: z.string(),
  project: z.string(),
  workspace: z.string(),
  orphaned: z.boolean(),
  designs: z.array(homeDesignSchema),
});
export type HomeProject = z.infer<typeof homeProjectSchema>;

export const listHome = defineRpc({
  name: "list_home",
  input: z.object({}),
  output: z.object({ projects: z.array(homeProjectSchema) }),
});

export const getCover = defineRpc({
  name: "get_cover",
  input: designInput,
  output: z.object({ cover: artboardViewSchema.nullable() }),
});

export const getCoverImage = defineRpc({
  name: "get_cover_image",
  input: designInput,
  output: z.object({
    dataUrl: z.string().nullable(),
    version: z.string().nullable(),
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
  input: z.object({
    workspaceId: z.string().min(1),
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

export const inspectDesignAgent = defineRpc({
  name: "inspect_design_agent",
  input: designInput,
  output: z.discriminatedUnion("state", [
    z.object({
      state: z.literal("active"),
      agentId: z.string(),
      workspaceId: z.string(),
      title: z.string(),
      provider: z.string(),
      model: z.string().nullable(),
    }),
    z.object({
      state: z.literal("archived"),
      agentId: z.string(),
      workspaceId: z.string().nullable(),
      workspaceArchived: z.boolean(),
      title: z.string(),
      provider: z.string(),
      model: z.string().nullable(),
      archivedAt: z.string().nullable(),
      canRestore: z.boolean(),
      restoreReason: z.string().nullable(),
    }),
    z.object({
      state: z.literal("missing"),
      workspaceId: z.string().nullable(),
      directory: z.string().nullable(),
      fallbackAgentId: z.string().nullable(),
    }),
    z.object({
      state: z.literal("error"),
      agentId: z.string(),
      message: z.string(),
    }),
  ]),
});

export const restoreDesignAgent = defineRpc({
  name: "restore_design_agent",
  input: designInput.extend({
    agentId: z.string().min(1),
  }),
  output: z.object({
    agentId: z.string(),
    workspaceId: z.string(),
    restoredInPlace: z.boolean(),
  }),
});

export const createDesignAgent = defineRpc({
  name: "create_design_agent",
  input: designInput,
  output: z.object({
    agentId: z.string(),
    workspaceId: z.string(),
  }),
});

export const rememberDesignAgentRpc = defineRpc({
  name: "remember_design_agent",
  input: designInput.extend({
    agentId: z.string().min(1),
  }),
  output: z.object({}),
});
