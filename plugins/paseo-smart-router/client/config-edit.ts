import { z } from "zod";
import {
  inferBaseFamilyFromId,
  isFamilyDisabled,
  type ProviderBaseFamily,
} from "../shared/provider-family";
import type { HostProviderCatalogEntry } from "../shared/rpc";
import {
  botMatchRuleSchema,
  clearCreditsAuthorization,
  normalizeRouteId,
  normalizeSmartRouterConfigForWrite,
  parseSmartRouterConfig,
  smartRouteConfigSchema,
  smartRouterSettingsSchema,
  type BotMatchRule,
  type RouteCandidate,
  type RouteFailoverPolicy,
  type RouteStrategy,
  type RouteTier,
  type SmartRouteConfig,
  type SmartRouterConfig,
} from "../shared/settings";

export const UNIFIED_WAIT_PRESET_MINUTES = [0, 15, 30, 50, 60, 90, 120, 180] as const;

export interface CandidateDraft {
  /** Local list identity; never persisted. */
  key: string;
  id?: string;
  provider: string;
  model: string;
  modeId: string;
  thinkingOptionId: string;
  tier: RouteTier;
  enabled: boolean;
  providerOptions?: RouteCandidate["providerOptions"];
}

export interface RouteDraft {
  /** The saved route this draft edits, or null for a new route. */
  originalId: string | null;
  id: string;
  /** False while the ID still follows the name automatically. */
  idEdited: boolean;
  name: string;
  description: string;
  strategy: RouteStrategy;
  failoverPolicy: RouteFailoverPolicy;
  candidates: CandidateDraft[];
}

export function failoverPolicyToSelectValue(policy: RouteFailoverPolicy): string {
  if (policy.mode === "wait_only") return "wait_only";
  if (policy.mode === "custom") return `custom:${policy.minWaitMinutes}`;
  return "inherit";
}

export function selectValueToFailoverPolicy(value: string): RouteFailoverPolicy {
  if (value === "wait_only") return { mode: "wait_only" };
  if (value.startsWith("custom:")) {
    const minutes = Number(value.slice("custom:".length));
    if (Number.isInteger(minutes) && minutes >= 0 && minutes <= 1440) {
      return { mode: "custom", minWaitMinutes: minutes };
    }
  }
  return { mode: "inherit" };
}

export function comparableRouteDraft(draft: RouteDraft, makeDefault: boolean): unknown {
  return {
    ...draft,
    makeDefault,
    candidates: draft.candidates.map(({ key: _key, ...rest }) => rest),
  };
}

let draftKeySeq = 0;
function nextDraftKey(): string {
  draftKeySeq += 1;
  return `c${draftKeySeq}`;
}

export function candidateToDraft(candidate: RouteCandidate): CandidateDraft {
  return {
    key: nextDraftKey(),
    ...(candidate.id ? { id: candidate.id } : {}),
    provider: candidate.provider,
    model: candidate.model,
    modeId: candidate.modeId ?? "",
    thinkingOptionId: candidate.thinkingOptionId ?? "",
    tier: candidate.tier,
    enabled: candidate.enabled,
    ...(candidate.providerOptions ? { providerOptions: candidate.providerOptions } : {}),
  };
}

export function routeToDraft(route: SmartRouteConfig): RouteDraft {
  return {
    originalId: route.id,
    id: route.id,
    idEdited: true,
    name: route.name,
    description: route.description,
    strategy: route.strategy,
    failoverPolicy: route.failoverPolicy ?? { mode: "inherit" },
    candidates: route.candidates.map(candidateToDraft),
  };
}

/** A sensible first candidate: the first allowed, installed engine and its first listed model. */
export function suggestCandidate(
  providers: readonly HostProviderCatalogEntry[],
  tier: RouteTier = "primary",
  disabledFamilies?: readonly ProviderBaseFamily[] | ReadonlySet<ProviderBaseFamily>,
): CandidateDraft {
  const allowed = providers.filter(
    (entry) =>
      !entry.disabled && !isFamilyDisabled(inferBaseFamilyFromId(entry.id), disabledFamilies),
  );
  const provider =
    allowed.find((entry) => entry.available && entry.models.length > 0) ??
    allowed.find((entry) => entry.available) ??
    null;
  return {
    key: nextDraftKey(),
    provider: provider?.id ?? "",
    model: provider?.models[0]?.id ?? "",
    modeId: "",
    thinkingOptionId: "",
    tier,
    enabled: true,
  };
}

export function newRouteDraft(
  providers: readonly HostProviderCatalogEntry[],
  disabledFamilies?: readonly ProviderBaseFamily[] | ReadonlySet<ProviderBaseFamily>,
): RouteDraft {
  return {
    originalId: null,
    id: "",
    idEdited: false,
    name: "",
    description: "",
    strategy: "expiring",
    failoverPolicy: { mode: "inherit" },
    candidates: [suggestCandidate(providers, "primary", disabledFamilies)],
  };
}

/** A unique route ID derived from the name; non-Latin names fall back to `route-N`. */
export function deriveRouteId(name: string, takenIds: readonly string[]): string {
  const taken = new Set(takenIds.map((id) => id.toLowerCase()));
  const base = normalizeRouteId(name).replace(/^[^a-z0-9]+/, "") || "route";
  if (base !== "route" && !taken.has(base)) return base;
  for (let n = base === "route" ? 1 : 2; n < 1000; n += 1) {
    const candidate = `${base}-${n}`.slice(0, 64);
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`.slice(0, 64);
}

export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || from >= list.length || to < 0 || to >= list.length) {
    return list.slice();
  }
  const next = list.slice();
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return next;
}

function draftToRawRoute(draft: RouteDraft): unknown {
  return {
    id: draft.id.trim(),
    name: draft.name.trim(),
    description: draft.description.trim(),
    strategy: draft.strategy,
    ...(draft.failoverPolicy.mode === "inherit" ? {} : { failoverPolicy: draft.failoverPolicy }),
    candidates: draft.candidates.map((candidate) => ({
      ...(candidate.id ? { id: candidate.id } : {}),
      provider: candidate.provider.trim(),
      model: candidate.model.trim(),
      ...(candidate.modeId.trim() ? { modeId: candidate.modeId.trim() } : {}),
      ...(candidate.thinkingOptionId.trim()
        ? { thinkingOptionId: candidate.thinkingOptionId.trim() }
        : {}),
      tier: candidate.tier,
      enabled: candidate.enabled,
      ...(candidate.providerOptions ? { providerOptions: candidate.providerOptions } : {}),
    })),
  };
}

export type RouteDraftField = "name" | "id" | "description" | "failoverPolicy" | "candidates";

export type RouteValidation =
  | { ok: true; route: SmartRouteConfig }
  | { ok: false; field: RouteDraftField; candidateIndex?: number; message: string };

export function validateRouteDraft(
  draft: RouteDraft,
  routes: readonly SmartRouteConfig[],
): RouteValidation {
  if (!draft.name.trim()) return { ok: false, field: "name", message: "给这条路由起个名字" };
  if (draft.name.trim().length > 64) {
    return { ok: false, field: "name", message: "名字最多 64 个字符" };
  }
  const id = draft.id.trim();
  if (!id) return { ok: false, field: "id", message: "填写路由 ID" };
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id) || id.length > 64) {
    return {
      ok: false,
      field: "id",
      message: "路由 ID 只能用字母、数字和 . _ -，并以字母或数字开头",
    };
  }
  const clash = routes.find(
    (route) => route.id.toLowerCase() === id.toLowerCase() && route.id !== draft.originalId,
  );
  if (clash) return { ok: false, field: "id", message: `已有路由「${clash.name}」使用这个 ID` };
  if (draft.description.trim().length > 240) {
    return { ok: false, field: "description", message: "说明最多 240 个字符" };
  }
  if (draft.failoverPolicy.mode === "custom") {
    const mins = draft.failoverPolicy.minWaitMinutes;
    if (!Number.isInteger(mins) || mins < 0 || mins > 1440) {
      return { ok: false, field: "failoverPolicy", message: "限额切模耐心需在 0 到 1440 分钟之间" };
    }
  }
  if (draft.candidates.length === 0) {
    return { ok: false, field: "candidates", message: "至少添加一个候选引擎" };
  }
  for (const [index, candidate] of draft.candidates.entries()) {
    if (!candidate.provider.trim()) {
      return {
        ok: false,
        field: "candidates",
        candidateIndex: index,
        message: `第 ${index + 1} 个候选还没选引擎`,
      };
    }
    if (!candidate.model.trim()) {
      return {
        ok: false,
        field: "candidates",
        candidateIndex: index,
        message: `第 ${index + 1} 个候选还没选模型`,
      };
    }
  }
  if (!draft.candidates.some((candidate) => candidate.enabled)) {
    return { ok: false, field: "candidates", message: "至少启用一个候选引擎" };
  }
  const parsed = smartRouteConfigSchema.safeParse(draftToRawRoute(draft));
  if (!parsed.success) {
    return { ok: false, field: "candidates", message: firstIssueMessage(parsed.error) };
  }
  return { ok: true, route: parsed.data };
}

export function upsertRoute(
  config: SmartRouterConfig,
  originalId: string | null,
  route: SmartRouteConfig,
): SmartRouterConfig {
  const index = originalId === null ? -1 : config.routes.findIndex((r) => r.id === originalId);
  const routes = config.routes.slice();
  if (index >= 0) routes[index] = route;
  else routes.push(route);
  return { ...config, routes };
}

export function removeRoute(config: SmartRouterConfig, routeId: string): SmartRouterConfig {
  return { ...config, routes: config.routes.filter((route) => route.id !== routeId) };
}

export function moveRouteToFront(config: SmartRouterConfig, routeId: string): SmartRouterConfig {
  const index = config.routes.findIndex((route) => route.id === routeId);
  return index <= 0 ? config : { ...config, routes: moveItem(config.routes, index, 0) };
}

/** Key-order independent serialization, for change detection and request keys. */
export function stableKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableKey).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableKey(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sameValue(a: unknown, b: unknown): boolean {
  return stableKey(a) === stableKey(b);
}

export function exportConfigJson(config: SmartRouterConfig): string {
  // Re-sanitize and normalize so disallowed providerOptions keys and redundant inherit overrides
  // are omitted, rollback-compat fields stay valid, per-slot credits authorizations/account hashes
  // never leak across hosts (M2), and host-private rebound Manager wakeup bindings/paths stay private.
  const normalized = normalizeSmartRouterConfigForWrite(parseSmartRouterConfig(config));
  const { qualityBrakePath: _omittedBrakePath, ...reboundPublic } = normalized.recovery.quotaRebound;
  const { antigravityManagerInlineBrake: _omittedManagerBrake, ...policyPublic } = normalized.policy;
  const {
    earlyResetAt: _omittedEarlyResetAt,
    earlyResetDeclaredAt: _omittedEarlyResetDeclaredAt,
    ...codexFastPublic
  } = policyPublic.codexFast;
  const sanitizedControls: SmartRouterConfig["providerControls"] = {};
  for (const [id, ctrl] of Object.entries(normalized.providerControls)) {
    sanitizedControls[id] = clearCreditsAuthorization(ctrl);
  }
  const sanitized: SmartRouterConfig = {
    ...normalized,
    policy: {
      ...policyPublic,
      codexFast: codexFastPublic,
    },
    providerControls: sanitizedControls,
    recovery: {
      ...normalized.recovery,
      quotaRebound: {
        ...reboundPublic,
        managerWakeEnabled: false,
        managerTargets: [],
      },
    },
  };
  return `${JSON.stringify(sanitized, null, 2)}\n`;
}

const SECTION_LABEL: Record<keyof SmartRouterConfig, string> = {
  routes: "路由",
  policy: "路由策略",
  recovery: "会话恢复",
  botHandoff: "Bot 接管",
  providerControls: "账号控制",
  cluster: "多机集群",
};

const SECTION_KEYS = Object.keys(SECTION_LABEL) as (keyof SmartRouterConfig)[];

export type ConfigImport =
  | {
      ok: true;
      config: SmartRouterConfig;
      replaced: string[];
      routeCount: number;
      candidateCount: number;
      preservedLocalCluster: boolean;
    }
  | { ok: false; message: string };

function firstIssueMessage(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "内容不符合配置格式";
  const path = issue.path.length > 0 ? issue.path.join(".") : "根节点";
  return `${path}：${issue.message}`;
}

/**
 * Reads pasted JSON. A whole settings document, any subset of its sections, or a bare route array
 * is accepted; sections the JSON leaves out keep their current values. Host-local cluster policy
 * (`disabledFamilies`) and host identity/role (`hostRole`, `preferredForHeavy`, `hostNote`) are
 * always preserved from the local host across cross-host imports.
 */
export function parseConfigImport(text: string, current: SmartRouterConfig): ConfigImport {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, message: "先粘贴要导入的 JSON" };
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return { ok: false, message: "这不是有效的 JSON，检查是否完整复制" };
  }

  let patch: Partial<Record<keyof SmartRouterConfig, unknown>>;
  if (Array.isArray(raw)) {
    patch = { routes: raw };
  } else if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    const known = SECTION_KEYS.filter((key) => key in record);
    if (known.length === 0) {
      return {
        ok: false,
        message: "没有找到 routes、policy、recovery、botHandoff、providerControls 或 cluster",
      };
    }
    patch = Object.fromEntries(known.map((key) => [key, record[key]]));
  } else {
    return { ok: false, message: "JSON 顶层应为对象或路由数组" };
  }

  const parsed = smartRouterSettingsSchema.safeParse({ ...current, ...patch });
  if (!parsed.success) return { ok: false, message: firstIssueMessage(parsed.error) };

  const routeIds = new Set<string>();
  for (const route of parsed.data.routes) {
    const key = route.id.toLowerCase();
    if (routeIds.has(key)) return { ok: false, message: `路由 ID「${route.id}」重复` };
    routeIds.add(key);
  }

  let finalConfig = parsed.data;
  let preservedLocalCluster = false;
  if ("cluster" in patch) {
    const importedCluster = parsed.data.cluster;
    const localCluster = current.cluster;
    preservedLocalCluster =
      !sameValue(importedCluster.disabledFamilies, localCluster.disabledFamilies) ||
      importedCluster.hostRole !== localCluster.hostRole ||
      importedCluster.preferredForHeavy !== localCluster.preferredForHeavy ||
      importedCluster.hostNote !== localCluster.hostNote;
    finalConfig = {
      ...parsed.data,
      cluster: {
        ...importedCluster,
        disabledFamilies: [...localCluster.disabledFamilies],
        hostRole: localCluster.hostRole,
        preferredForHeavy: localCluster.preferredForHeavy,
        hostNote: localCluster.hostNote,
      },
    };
  }

  if ("providerControls" in patch) {
    const mergedControls: SmartRouterConfig["providerControls"] = {};
    const copyLocalCreditsAuth = (
      base: SmartRouterConfig["providerControls"][string],
      local: SmartRouterConfig["providerControls"][string] | undefined,
    ): SmartRouterConfig["providerControls"][string] => {
      const stripped = clearCreditsAuthorization(base);
      if (!local) return stripped;
      const out: SmartRouterConfig["providerControls"][string] = {
        ...stripped,
        allowCreditsBurn: local.allowCreditsBurn,
      };
      if (local.creditsKind !== undefined) out.creditsKind = local.creditsKind;
      if (local.creditsExpiresAt !== undefined) out.creditsExpiresAt = local.creditsExpiresAt;
      if (local.creditsAccountKey !== undefined) out.creditsAccountKey = local.creditsAccountKey;
      return out;
    };

    for (const [id, ctrl] of Object.entries(finalConfig.providerControls)) {
      // Ignore all imported credits authorization fields while preserving this host's local
      // credits authorization bindings across cross-host or round-trip config imports (H9, M2).
      mergedControls[id] = copyLocalCreditsAuth(ctrl, current.providerControls[id]);
    }
    for (const [id, localCtrl] of Object.entries(current.providerControls)) {
      if (Object.hasOwn(mergedControls, id)) continue;
      if (
        localCtrl.allowCreditsBurn ||
        localCtrl.creditsKind !== undefined ||
        localCtrl.creditsExpiresAt !== undefined ||
        localCtrl.creditsAccountKey !== undefined
      ) {
        mergedControls[id] = { ...localCtrl };
      }
    }
    finalConfig = {
      ...finalConfig,
      providerControls: mergedControls,
    };
  }

  if ("policy" in patch) {
    const localBrake = current.policy.antigravityManagerInlineBrake;
    const localFast = current.policy.codexFast;
    const { antigravityManagerInlineBrake: _dropBrakePolicy, ...importedPolicy } = finalConfig.policy;
    const {
      earlyResetAt: _dropEarlyResetAt,
      earlyResetDeclaredAt: _dropEarlyResetDeclaredAt,
      ...importedCodexFast
    } = importedPolicy.codexFast;
    finalConfig = {
      ...finalConfig,
      policy: {
        ...importedPolicy,
        codexFast: {
          ...importedCodexFast,
          ...(localFast.earlyResetAt !== undefined ? { earlyResetAt: localFast.earlyResetAt } : {}),
          ...(localFast.earlyResetDeclaredAt !== undefined
            ? { earlyResetDeclaredAt: localFast.earlyResetDeclaredAt }
            : {}),
        },
        ...(localBrake !== undefined
          ? {
              antigravityManagerInlineBrake: {
                ...localBrake,
                allowedWriteRoots: [...localBrake.allowedWriteRoots],
              },
            }
          : {}),
      },
    };
  }

  if ("recovery" in patch) {
    const localRebound = current.recovery.quotaRebound;
    const rawRecovery = patch.recovery as Record<string, unknown> | undefined;
    const rawRebound =
      rawRecovery && typeof rawRecovery === "object" && !Array.isArray(rawRecovery)
        ? (rawRecovery.quotaRebound as Record<string, unknown> | undefined)
        : undefined;
    const hasExplicitExpiringPump = Boolean(
      rawRebound &&
        typeof rawRebound === "object" &&
        !Array.isArray(rawRebound) &&
        Object.hasOwn(rawRebound, "expiringPump"),
    );
    const {
      managerWakeEnabled: _dropWake,
      managerTargets: _dropTargets,
      qualityBrakePath: _dropBrake,
      expiringPump: importedExpiringPump,
      ...importedRebound
    } = finalConfig.recovery.quotaRebound;
    finalConfig = {
      ...finalConfig,
      recovery: {
        ...finalConfig.recovery,
        quotaRebound: {
          ...importedRebound,
          managerWakeEnabled: localRebound.managerWakeEnabled,
          managerTargets: localRebound.managerTargets.map((t) => ({ ...t })),
          // Preserve local expiring-pump settings when importing legacy recovery JSON (M2).
          expiringPump: hasExplicitExpiringPump
            ? { ...importedExpiringPump, enabled: localRebound.expiringPump.enabled }
            : { ...localRebound.expiringPump },
          ...(localRebound.qualityBrakePath !== undefined
            ? { qualityBrakePath: localRebound.qualityBrakePath }
            : {}),
        },
      },
    };
  }

  finalConfig = normalizeSmartRouterConfigForWrite(finalConfig);

  return {
    ok: true,
    config: finalConfig,
    replaced: SECTION_KEYS.filter((key) => key in patch).map((key) => SECTION_LABEL[key]),
    routeCount: finalConfig.routes.length,
    candidateCount: finalConfig.routes.reduce((sum, route) => sum + route.candidates.length, 0),
    preservedLocalCluster,
  };
}

/** Splits a comma, 、, or newline separated field into trimmed entries. */
export function splitList(text: string): string[] {
  return text
    .split(/[,，、\n]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export interface BotRuleDraft {
  originalKey: string | null;
  label: string;
  botMatch: string;
  repoNames: string;
  pathFragments: string;
  keywords: string;
  matchPrimaryBot: boolean;
}

export function botRuleToDraft(rule: BotMatchRule | null): BotRuleDraft {
  return {
    originalKey: rule?.key ?? null,
    label: rule?.label ?? "",
    botMatch: rule?.botMatch ?? "",
    repoNames: rule?.repoNames.join(", ") ?? "",
    pathFragments: rule?.pathFragments.join(", ") ?? "",
    keywords: rule?.keywords.join(", ") ?? "",
    matchPrimaryBot: rule?.matchPrimaryBot ?? false,
  };
}

export type BotRuleValidation = { ok: true; rule: BotMatchRule } | { ok: false; message: string };

export function validateBotRuleDraft(
  draft: BotRuleDraft,
  rules: readonly BotMatchRule[],
): BotRuleValidation {
  const label = draft.label.trim();
  if (!label) return { ok: false, message: "给规则起个名字" };
  const repoNames = splitList(draft.repoNames);
  const pathFragments = splitList(draft.pathFragments);
  const keywords = splitList(draft.keywords);
  if (repoNames.length + pathFragments.length + keywords.length === 0 && !draft.matchPrimaryBot) {
    return { ok: false, message: "至少填写一个仓库名、路径片段或标题关键词" };
  }
  const takenKeys = rules.filter((rule) => rule.key !== draft.originalKey).map((rule) => rule.key);
  const key = draft.originalKey ?? deriveRouteId(label, takenKeys);
  const parsed = botMatchRuleSchema.safeParse({
    key,
    label,
    repoNames,
    pathFragments,
    keywords,
    matchPrimaryBot: draft.matchPrimaryBot,
    ...(draft.botMatch.trim() ? { botMatch: draft.botMatch.trim() } : {}),
  });
  if (!parsed.success) return { ok: false, message: firstIssueMessage(parsed.error) };
  return { ok: true, rule: parsed.data };
}
