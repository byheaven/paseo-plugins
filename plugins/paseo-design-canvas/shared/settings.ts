import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const storageModeSchema = z.enum(["external", "workspace"]);
export type StorageMode = z.infer<typeof storageModeSchema>;

export const panelPlacementSchema = z.enum(["explorer", "beside", "workspace"]);
export type PanelPlacement = z.infer<typeof panelPlacementSchema>;

export const githubSyncModeSchema = z.enum(["auto-private", "manual", "off"]);
export type GitHubSyncMode = z.infer<typeof githubSyncModeSchema>;

export const repoSlugSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Use owner/repo format");

const OPUS_TOKEN_RE = /(^|[-_/:\s])opus([-_/:\s0-9.]|$)/i;
const DESIGN_ROUTE_HINT_RE = /(^|[-_/:\s])design\s*\/\s*ui\b|\bclaude\s+code\s+opus\b/i;

/**
 * Only explicitly lightweight Smart Router routes are permitted for Living Design workers.
 * Virtual aliases such as `smart-router/default` (which can resolve to the first configured route,
 * including `design`/Opus) as well as `design`, `feature`, and `bug` are strictly excluded.
 */
export const ALLOWED_LIVING_SMART_ROUTER_MODELS: ReadonlySet<string> = new Set(["mechanical", "general"]);

/**
 * Single source of truth blocking heavy `design` / Opus routes and unverified virtual routes
 * from Living Design sync & summary workers.
 */
export function isDisallowedLivingModelTarget(input: {
  provider?: string | null;
  model?: string | null;
  value?: string | null;
  label?: string | null;
  description?: string | null;
}): boolean {
  const value = (input.value ?? "").trim();
  const slash = value.indexOf("/");
  const provider = (input.provider ?? (slash > 0 ? value.slice(0, slash) : "")).trim().toLowerCase();
  const model = (input.model ?? (slash > 0 ? value.slice(slash + 1) : value)).trim().toLowerCase();
  if (provider === "smart-router" && !ALLOWED_LIVING_SMART_ROUTER_MODELS.has(model)) return true;
  if (value.toLowerCase().startsWith("smart-router/") && !ALLOWED_LIVING_SMART_ROUTER_MODELS.has(value.slice("smart-router/".length).toLowerCase())) {
    return true;
  }
  const textToInspect = [model, value, input.label ?? "", input.description ?? ""].join(" ");
  return OPUS_TOKEN_RE.test(textToInspect) || DESIGN_ROUTE_HINT_RE.test(textToInspect);
}

export const livingModelRouteSchema = z.string().trim().min(1).max(160);

export const designCanvasSettingsSchema = z.object({
  storageMode: storageModeSchema.default("external"),
  externalRoot: z.string().trim().max(512).default(""),
  defaultPlacement: panelPlacementSchema.default("explorer"),
  pngScale: z.union([z.literal(1), z.literal(2)]).default(2),
  githubSyncMode: githubSyncModeSchema.default("auto-private"),
  allowedPublicRepos: z.array(repoSlugSchema).max(64).default([]),
  livingCatchupEnabled: z.boolean().default(true),
  livingModelRoute: livingModelRouteSchema.default("auto"),
});

export type DesignCanvasConfig = z.output<typeof designCanvasSettingsSchema>;

export const designCanvasSettings = defineSettings({
  id: "design-canvas",
  scope: "host",
  version: 1,
  schema: designCanvasSettingsSchema,
});

export const DEFAULT_DESIGN_CANVAS_CONFIG: DesignCanvasConfig = designCanvasSettingsSchema.parse({});

/** Fail-closed fallback used before host settings finish loading or when host settings are invalid. */
export const FAIL_CLOSED_DESIGN_CANVAS_CONFIG: DesignCanvasConfig = designCanvasSettingsSchema.parse({
  githubSyncMode: "off",
  allowedPublicRepos: [],
  livingCatchupEnabled: false,
});

export function parseDesignCanvasConfig(raw: unknown): DesignCanvasConfig {
  const parsed = designCanvasSettingsSchema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  if (!raw || typeof raw !== "object") return DEFAULT_DESIGN_CANVAS_CONFIG;
  const obj = raw as Record<string, unknown>;
  const shape = designCanvasSettingsSchema.shape;
  const storageMode = shape.storageMode.safeParse(obj.storageMode);
  const externalRoot = shape.externalRoot.safeParse(obj.externalRoot);
  const defaultPlacement = shape.defaultPlacement.safeParse(obj.defaultPlacement);
  const pngScale = shape.pngScale.safeParse(obj.pngScale);
  const githubSyncMode = shape.githubSyncMode.safeParse(obj.githubSyncMode);
  const livingCatchupEnabled = shape.livingCatchupEnabled.safeParse(obj.livingCatchupEnabled);
  const livingModelRoute = shape.livingModelRoute.safeParse(obj.livingModelRoute);
  const allowedPublicRepos = Array.isArray(obj.allowedPublicRepos)
    ? obj.allowedPublicRepos
        .filter((v): v is string => typeof v === "string" && repoSlugSchema.safeParse(v).success)
        .slice(0, 64)
    : undefined;

  return designCanvasSettingsSchema.parse({
    ...(storageMode.success ? { storageMode: storageMode.data } : {}),
    ...(externalRoot.success ? { externalRoot: externalRoot.data } : {}),
    ...(defaultPlacement.success ? { defaultPlacement: defaultPlacement.data } : {}),
    ...(pngScale.success ? { pngScale: pngScale.data } : {}),
    ...(githubSyncMode.success ? { githubSyncMode: githubSyncMode.data } : {}),
    ...(allowedPublicRepos !== undefined ? { allowedPublicRepos } : {}),
    ...(livingCatchupEnabled.success ? { livingCatchupEnabled: livingCatchupEnabled.data } : {}),
    ...(livingModelRoute.success ? { livingModelRoute: livingModelRoute.data } : {}),
  });
}
