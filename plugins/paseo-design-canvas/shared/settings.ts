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
const OPUS_PROSE_TOKEN_RE = /(^|[^\p{L}\p{N}])opus(?=$|[^\p{L}\p{N}])/iu;
const NEGATED_OPUS_PROSE_RE =
  /(^|[\s(,;:/\-_])(?:non[- ]?opus|not\s+opus|no\s+opus|without\s+opus|exclude(?:s|d|ing)?\s+opus)(?=$|[\s).,;:/\-_\u4e00-\u9fff])|(?:非|不含|禁用|排除)\s*opus(?=$|[\s).,;:/\-_\u4e00-\u9fff])/gi;
const DESIGN_ROUTE_HINT_RE = /(^|[-_/:\s])design\s*\/\s*ui\b|\bclaude\s+code\s+opus\b/i;

/** Native models qualified for lightweight Living Design sync (HTML incremental refresh & screenshot recapture). */
export const LIGHTWEIGHT_LIVING_MODEL_RE =
  /(^|[-_./:\s])(helium|flash|mini|haiku|nano|lite|fast|spark|small)([-_./:\s0-9]|$)/i;

const SMART_ROUTER_UNAVAILABLE_RE =
  /unavailable|unconfigured|no candidates|not configured|no healthy|exhausted|disabled|不可用|无可用|未配置|尚未配置|无候选|没有可用|已耗尽|已禁用/i;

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
  const idText = `${model} ${value}`;
  if (OPUS_TOKEN_RE.test(idText) || DESIGN_ROUTE_HINT_RE.test(idText)) return true;
  // Strip negated prose ("non-Opus", "not opus", "非 Opus") only from human labels/descriptions, never model IDs.
  // Replace with space and test Unicode token boundaries so patterns like "Non-Opus.Opus" can never bypass.
  const proseText = `${input.label ?? ""} ${input.description ?? ""}`.replace(NEGATED_OPUS_PROSE_RE, " ");
  return OPUS_PROSE_TOKEN_RE.test(proseText) || DESIGN_ROUTE_HINT_RE.test(proseText);
}

/**
 * Detects whether a Smart Router virtual route entry is unavailable or lacks configured candidates,
 * checking structured availability flags first and falling back to Smart Router catalog annotations.
 */
export function isSmartRouterModelUnavailable(model: {
  label?: string | null;
  description?: string | null;
  isSelectable?: boolean;
  available?: boolean;
  disabled?: boolean;
  status?: string | null;
}): boolean {
  if (model.isSelectable === false || model.available === false || model.disabled === true) return true;
  const status = (model.status ?? "").trim().toLowerCase();
  if (status === "unavailable" || status === "disabled" || status === "error" || status === "unconfigured") {
    return true;
  }
  const text = `${model.label ?? ""} ${model.description ?? ""}`;
  return SMART_ROUTER_UNAVAILABLE_RE.test(text);
}

/**
 * Shared lightweight eligibility check used identically by settings options, explicit `livingModelRoute`,
 * and `auto` resolution so heavy native models and unconfigured Smart Router routes are rejected everywhere.
 */
export function isEligibleLivingModelCandidate(input: {
  provider: string;
  model: string;
  value?: string;
  label?: string | null;
  description?: string | null;
  isRouter?: boolean;
  isSelectable?: boolean;
  available?: boolean;
  disabled?: boolean;
  status?: string | null;
}): { eligible: boolean; reason?: "disallowed" | "unavailable" | "not_lightweight" } {
  const provider = input.provider.trim();
  const model = input.model.trim();
  const value = (input.value ?? `${provider}/${model}`).trim();
  const isRouter = input.isRouter ?? provider.toLowerCase() === "smart-router";

  if (
    isDisallowedLivingModelTarget({
      provider,
      model,
      value,
      label: input.label,
      description: input.description,
    })
  ) {
    return { eligible: false, reason: "disallowed" };
  }

  if (isRouter) {
    if (!ALLOWED_LIVING_SMART_ROUTER_MODELS.has(model.toLowerCase())) {
      return { eligible: false, reason: "disallowed" };
    }
    if (
      isSmartRouterModelUnavailable({
        label: input.label,
        description: input.description,
        isSelectable: input.isSelectable,
        available: input.available,
        disabled: input.disabled,
        status: input.status,
      })
    ) {
      return { eligible: false, reason: "unavailable" };
    }
    return { eligible: true };
  }

  if (!LIGHTWEIGHT_LIVING_MODEL_RE.test(`${model} ${input.label ?? ""}`)) {
    return { eligible: false, reason: "not_lightweight" };
  }
  return { eligible: true };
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
