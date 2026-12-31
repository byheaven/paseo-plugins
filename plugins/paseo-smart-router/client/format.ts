import type { HostHealthState } from "../shared/cluster";
import { resolveActiveCodexEarlyReset } from "../shared/codex-fast";
import {
  inferBaseFamilyFromId,
  type ProviderBaseFamily,
  type ProviderBillingMode,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import {
  shortProviderName,
  type RouteDecisionEntry,
  type RouteReasonCode,
} from "../shared/route-metadata";
import type { HostProviderCatalogEntry } from "../shared/rpc";
import {
  PROMOTION_SESSION_LIMIT_PCT,
  resolveUnifiedWaitMinutes,
  type ClusterHostRole,
  type ExhaustionBehavior,
  type RouteFailoverPolicy,
  type RouteStrategy,
  type RouteTier,
  type SmartRouterConfig,
} from "../shared/settings";
import {
  isMajorOutageSeverity,
  type ProviderServiceStatus,
} from "../shared/provider-status";
import type {
  CodexResetCreditsSummary,
  NormalizedUsageWindow,
} from "../shared/usage-types";
import { recoveryLabel, recoveryVisual, type TrackedRecoveryEntry } from "./recovery-model";
import type { Tone } from "./theme";

export const SETTINGS_SCREEN_ID = "smart-router";

export const TIER_LABEL: Record<RouteTier, string> = {
  primary: "主力",
  secondary: "备选",
  fallback: "兜底",
};

export const TIER_OPTIONS: readonly { value: RouteTier; label: string }[] = [
  { value: "primary", label: TIER_LABEL.primary },
  { value: "secondary", label: TIER_LABEL.secondary },
  { value: "fallback", label: TIER_LABEL.fallback },
];

export const STRATEGY_LABEL: Record<RouteStrategy, string> = {
  expiring: "快过期优先",
  priority: "顺位优先",
};

export const STRATEGY_HINT: Record<RouteStrategy, string> = {
  expiring: `主力都不临期时，临期备选可优先使用，限 5 小时用量低于 ${PROMOTION_SESSION_LIMIT_PCT}%`,
  priority: "按列表选模型，同家族可替换的订阅先用快到期的",
};

export const STRATEGY_OPTIONS: readonly { value: RouteStrategy; label: string }[] = [
  { value: "expiring", label: STRATEGY_LABEL.expiring },
  { value: "priority", label: STRATEGY_LABEL.priority },
];

export const EXHAUSTION_OPTIONS: readonly { value: ExhaustionBehavior; label: string }[] = [
  { value: "fail_open_subscription", label: "仍按主力顺位启动" },
  { value: "allow_fallback_tier", label: "改用兜底层" },
  { value: "fail_closed", label: "不创建会话" },
];

export const EXHAUSTION_HINT: Record<ExhaustionBehavior, string> = {
  fail_open_subscription: "主备订阅均到熔断线时，先使用兜底层健康订阅；若无则仍按主力顺位启动，不会切入按量 API",
  allow_fallback_tier: "所有订阅都到熔断线时，允许切到按量 API 等兜底层（可能产生按量费用）",
  fail_closed: "所有订阅都到熔断线时，直接报错，不创建会话",
};

const REASON_LABEL: Record<RouteReasonCode, string> = {
  expiring: "快过期优先",
  burn_urgency: "额度紧迫度优先",
  primary_order: "主力顺位",
  secondary_fallback: "降级到备选",
  fallback_tier: "降级到兜底",
  usage_unavailable: "暂无配额读数",
  fail_open_exhausted: "额度全满降级",
  mid_session_failover: "会话中切模",
  manual_override: "本次手动指定",
  direct_same_family_reroute: "直连同家族切换",
};

export function reasonLabel(reason: RouteReasonCode): string {
  return REASON_LABEL[reason];
}

/** "Fast" or "标准" for a Codex service tier, null when the session carries none. */
export function serviceTierLabel(
  serviceTier: string | null | undefined,
  fastValue = "priority",
): string | null {
  if (!serviceTier) return null;
  return serviceTier === fastValue ? "Fast" : "标准";
}

export interface HealthBadge {
  label: string;
  tone: Tone;
}

export const HOST_ROLE_OPTIONS: readonly { value: ClusterHostRole; label: string }[] = [
  { value: "auto", label: "自动" },
  { value: "interactive", label: "交互主机" },
  { value: "compute", label: "算力节点" },
];

export const HOST_ROLE_LABEL: Record<ClusterHostRole, string> = {
  auto: "自动",
  interactive: "交互主机",
  compute: "算力节点",
};

export function clusterHostBadge(state: HostHealthState): HealthBadge {
  switch (state) {
    case "ready":
      return { label: "可接任务", tone: "success" };
    case "busy_process":
      return { label: "繁忙任务中", tone: "warning" };
    case "resource_pressure":
      return { label: "负载偏高", tone: "warning" };
    case "degraded":
      return { label: "基础连通", tone: "muted" };
    case "offline":
      return { label: "离线", tone: "danger" };
  }
}

export function candidateHealth(status: string): HealthBadge {
  switch (status) {
    case "healthy":
      return { label: "可用", tone: "success" };
    case "session_exhausted":
      return { label: "5h 已满", tone: "warning" };
    case "weekly_exhausted":
      return { label: "周额度熔断", tone: "danger" };
    case "usage_unknown":
      return { label: "无配额读数", tone: "muted" };
    case "disabled_on_host":
      return { label: "本机已禁用", tone: "muted" };
    case "unavailable_on_host":
      return { label: "本机未安装", tone: "muted" };
    case "protected_free_plan":
      return { label: "Free/credits 已隔离", tone: "warning" };
    case "candidate_disabled":
      return { label: "已停用", tone: "muted" };
    case "paused_globally":
      return { label: "已全局停用", tone: "muted" };
    case "in_cooldown":
      return { label: "冷却中", tone: "warning" };
    case "unauthenticated":
      return { label: "未登录", tone: "warning" };
    case "metered_gated":
      return { label: "按量待开启", tone: "muted" };
    case "excluded":
      return { label: "本次跳过", tone: "muted" };
    default:
      return { label: status, tone: "muted" };
  }
}

export const DECISION_KIND: Record<RouteDecisionEntry["kind"], HealthBadge> = {
  create: { label: "新建", tone: "accent" },
  failover: { label: "切模", tone: "warning" },
  pi_fallback: { label: "Pi 兜底", tone: "warning" },
};

export const FAMILY_BADGE_LABEL: Record<ProviderBaseFamily, string> = {
  codex: "Codex",
  claude: "Claude",
  "better-paseo-antigravity": "Antigravity",
  omp: "OMP",
  pi: "Pi",
  other: "其他",
};

export function familyDisplayLabel(family: ProviderBaseFamily): string {
  return FAMILY_BADGE_LABEL[family] ?? family;
}

const RAW_INTERNAL_PREFIXES = [
  "better-paseo-antigravity-",
  "antigravity-",
  "codex-",
  "claude-",
  "omp-",
  "pi-",
];

/**
 * Strip noisy internal plugin prefixes (especially `better-paseo-antigravity-`) from a raw
 * provider ID or unedited label into a human-readable full display name (`Antigravity · work`).
 */
export function cleanProviderDisplayName(rawLabel: string, providerId: string): string {
  const trimmed = rawLabel.trim();
  const idLower = providerId.trim().toLowerCase();
  const rawLower = trimmed.toLowerCase();

  const knownShort = shortProviderName(providerId);
  if (knownShort && (!trimmed || rawLower === idLower || rawLower === "better-paseo-antigravity")) {
    return knownShort;
  }

  // Strip noisy internal prefix when label is empty or mirrors the raw prefixed provider ID.
  const source = trimmed || providerId.trim();
  const sourceLower = source.toLowerCase();
  if (sourceLower.startsWith("better-paseo-antigravity-")) {
    const slug = source.slice("better-paseo-antigravity-".length).trim();
    return slug ? `Antigravity · ${slug}` : "Antigravity";
  }
  if (sourceLower === "better-paseo-antigravity") {
    return "Antigravity";
  }
  if (sourceLower === idLower) {
    const family = inferBaseFamilyFromId(providerId);
    for (const prefix of RAW_INTERNAL_PREFIXES) {
      if (sourceLower.startsWith(prefix)) {
        const slug = source.slice(prefix.length).trim();
        if (slug) return `${familyDisplayLabel(family)} · ${slug}`;
      }
    }
  }
  return source;
}

/**
 * Short slot display name rendered alongside a concise family badge (`[Codex]` / `[Antigravity]`).
 * Strips raw prefixes and leading redundant family words so rows never repeat `Codex [Codex]`.
 */
export function formatAccountSlotName(
  profile: Pick<ProviderRuntimeMeta, "id" | "label" | "baseFamily" | "isCustomProfile">,
  catalogLabel?: string | null,
): string {
  const familyName = familyDisplayLabel(profile.baseFamily);
  const preferredRaw = (profile.label?.trim() || catalogLabel?.trim() || profile.id).trim();
  const cleanedFull = cleanProviderDisplayName(preferredRaw, profile.id);
  const low = cleanedFull.toLowerCase();

  if (!profile.isCustomProfile) {
    const defaultAliases = new Set([
      profile.id.toLowerCase(),
      familyName.toLowerCase(),
      "openai codex",
      "claude code",
      "better-paseo-antigravity",
    ]);
    if (defaultAliases.has(low)) return "默认账号";
  }

  const strippedPrefix = cleanedFull
    .replace(new RegExp(`^${familyName}\\s*[·\\-:/|]\\s*`, "i"), "")
    .replace(/^better-paseo-antigravity-/i, "")
    .trim();
  if (strippedPrefix && strippedPrefix.toLowerCase() !== familyName.toLowerCase()) {
    return strippedPrefix;
  }
  return profile.isCustomProfile ? cleanedFull : "默认账号";
}

/**
 * Unified lifecycle status badge for an account row. Returns one clear primary status pill
 * following host-policy → enabled/paused → login/refresh lifecycle → cooldown → healthy priority.
 */
export type AccountQuotaVisualState =
  | "ok"
  | "monthly_cutoff"
  | "weekly_exhausted"
  | "weekly_cutoff"
  | "session_exhausted"
  | "both_pools_cutoff"
  | "gemini_cutoff"
  | "partner_cutoff"
  | "burning_credits";

export function accountLifecycleBadge(params: {
  profile: Pick<
    ProviderRuntimeMeta,
    "enabled" | "familyDisabledOnHost" | "lifecycleState" | "authStatus"
  >;
  paused: boolean;
  hasCooldown: boolean;
  protectedFree: boolean;
  billing: ProviderBillingMode;
  quotaState?: AccountQuotaVisualState;
}): HealthBadge {
  const { profile, paused, hasCooldown, protectedFree, billing, quotaState } = params;
  if (profile.familyDisabledOnHost) {
    return { label: "本机已禁用", tone: "muted" };
  }
  if (!profile.enabled || paused) {
    return { label: "已停用", tone: "muted" };
  }
  if (profile.lifecycleState === "logging_in") {
    return { label: "登录中", tone: "accent" };
  }
  if (profile.lifecycleState === "authenticated_refreshing") {
    return { label: "配额刷新中", tone: "accent" };
  }
  if (profile.lifecycleState === "authenticated_refresh_degraded") {
    return { label: "已登录·配额待刷新", tone: "warning" };
  }
  if (profile.lifecycleState === "unavailable") {
    return { label: "不可用", tone: "muted" };
  }
  if (
    profile.lifecycleState === "created_unauthenticated" ||
    (profile.lifecycleState === "reattached" && profile.authStatus !== "authenticated") ||
    (!profile.lifecycleState && profile.authStatus === "unauthenticated" && billing !== "metered")
  ) {
    return { label: "未登录", tone: "warning" };
  }
  if (hasCooldown) {
    return { label: "限额冷却", tone: "warning" };
  }
  if (protectedFree) {
    return { label: "免费保护", tone: "warning" };
  }
  if (profile.lifecycleState === "deleted_dir_retained") {
    return { label: "目录已保留", tone: "muted" };
  }
  if (quotaState === "burning_credits") {
    return { label: "正在消耗 credits", tone: "warning" };
  }
  if (quotaState === "both_pools_cutoff") return { label: "两组均达限", tone: "danger" };
  if (quotaState === "gemini_cutoff") return { label: "Gemini 已达限", tone: "warning" };
  if (quotaState === "partner_cutoff") return { label: "Claude / GPT 已达限", tone: "warning" };
  if (quotaState === "monthly_cutoff") {
    return { label: "月已熔断", tone: "danger" };
  }
  if (quotaState === "weekly_exhausted") {
    return { label: "周已满", tone: "danger" };
  }
  if (quotaState === "weekly_cutoff") {
    return { label: "周已熔断", tone: "danger" };
  }
  if (quotaState === "session_exhausted") {
    return { label: "5h 已满", tone: "warning" };
  }
  return { label: "正常", tone: "success" };
}

export function antigravityDefaultVariant(
  providers: readonly HostProviderCatalogEntry[] | undefined,
  providerId: string,
): string | null {
  if (providerId !== "antigravity" && providerId !== "better-paseo-antigravity") return null;
  const bothAvailable = ["antigravity", "better-paseo-antigravity"].every(id =>
    providers?.some(row => row.id === id && row.available && !row.disabled),
  );
  if (!bothAvailable) return null;
  return providerId === "antigravity" ? "官方" : "Better";
}

export function providerLabel(
  providers: readonly HostProviderCatalogEntry[] | undefined,
  providerId: string,
): string {
  const raw = providers?.find((entry) => entry.id === providerId)?.label ?? providerId;
  const name = cleanProviderDisplayName(raw, providerId);
  const variant = antigravityDefaultVariant(providers, providerId);
  return variant && name === "Antigravity" ? `${name} · ${variant}` : name;
}

export function shortProviderLabel(
  providers: readonly HostProviderCatalogEntry[] | undefined,
  providerId: string,
): string {
  return shortProviderName(providerId) ?? providerLabel(providers, providerId);
}

export function optionLabel(
  options: readonly { id: string; label: string }[] | undefined,
  id: string | null | undefined,
): string | null {
  if (!id) return null;
  return options?.find((option) => option.id === id)?.label ?? id;
}

/** The host's display name for a model ("GPT-5.5"), falling back to the raw id. */
export function modelLabel(
  providers: readonly HostProviderCatalogEntry[] | undefined,
  providerId: string,
  modelId: string | null | undefined,
): string {
  if (!modelId) return "默认模型";
  const entry = providers?.find((item) => item.id === providerId);
  return optionLabel(entry?.models, modelId) ?? modelId;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function startOfDay(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** "14:32", "昨天 14:32", or "12-03 14:32" in the viewer's local time. */
export function formatMoment(iso: string, nowMs: number): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const dayDiff = Math.round((startOfDay(nowMs) - startOfDay(ms)) / 86_400_000);
  if (dayDiff === 0) return clock;
  if (dayDiff === 1) return `昨天 ${clock}`;
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`;
}

export function formatAgo(iso: string | null | undefined, nowMs: number): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const diff = Math.max(0, nowMs - ms);
  if (diff < 60_000) return "刚刚";
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  return formatMoment(iso, nowMs);
}

export function formatDurationMinutes(minutes: number): string {
  if (minutes <= 0) return "立即";
  if (minutes < 60) return `${minutes} 分钟`;
  if (minutes % 1440 === 0) return `${minutes / 1440} 天`;
  if (minutes % 60 === 0) return `${minutes / 60} 小时`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

export function formatRouteFailoverNote(policy: RouteFailoverPolicy | undefined): string | null {
  if (!policy || policy.mode === "inherit") return null;
  if (policy.mode === "wait_only") return "仅等重置";
  return `限额耐心 ${formatDurationMinutes(policy.minWaitMinutes)}`;
}

export function formatHours(hours: number): string {
  if (hours % 24 === 0 && hours >= 24) return `${hours / 24} 天`;
  return `${hours} 小时`;
}

export function formatResetIn(resetsAt: string | null, nowMs: number): string | null {
  if (!resetsAt) return null;
  const ms = Date.parse(resetsAt);
  if (!Number.isFinite(ms)) return null;
  const diff = ms - nowMs;
  if (diff <= 60_000) return "即将重置";
  const mins = Math.round(diff / 60_000);
  if (mins < 60) return `${mins} 分钟后重置`;
  const hours = mins / 60;
  if (hours < 24) return `${hours < 10 ? hours.toFixed(1).replace(/\.0$/, "") : Math.round(hours)} 小时后重置`;
  const days = hours / 24;
  return `${days.toFixed(1).replace(/\.0$/, "")} 天后重置`;
}

export function windowUsedPct(quotaWindow: NormalizedUsageWindow): number | null {
  if (typeof quotaWindow.usedPct === "number" && Number.isFinite(quotaWindow.usedPct)) {
    return Math.min(100, Math.max(0, quotaWindow.usedPct));
  }
  if (typeof quotaWindow.remainingPct === "number" && Number.isFinite(quotaWindow.remainingPct)) {
    return Math.min(100, Math.max(0, 100 - quotaWindow.remainingPct));
  }
  return null;
}

export function usageTone(usedPct: number | null, cutoffPct: number): Tone {
  if (usedPct === null) return "muted";
  if (usedPct >= cutoffPct) return "danger";
  if (usedPct >= Math.min(80, cutoffPct - 10)) return "warning";
  return "success";
}

export function formatCreditsRemaining(remaining: number): string {
  return `剩 ${Math.round(remaining).toLocaleString("en-US")} credits`;
}

export function formatResetCreditsBadge(
  summary: CodexResetCreditsSummary | null | undefined,
  nowMs: number,
): HealthBadge | null {
  if (!summary || summary.availableCount <= 0) return null;
  const count = summary.availableCount;
  const expIso = summary.earliestExpiresAt;
  if (expIso) {
    const expMs = Date.parse(expIso);
    if (Number.isFinite(expMs) && expMs > nowMs) {
      const hoursLeft = (expMs - nowMs) / 3_600_000;
      if (hoursLeft <= 72) {
        const expText =
          hoursLeft < 24
            ? `${Math.max(1, Math.round(hoursLeft))} 小时后过期`
            : `${(hoursLeft / 24).toFixed(1).replace(/\.0$/, "")} 天后过期`;
        return { label: `${count} 张重置券 · ${expText}`, tone: "warning" };
      }
    }
  }
  return { label: `${count} 张免费重置券`, tone: "accent" };
}

export function formatServiceStatusBadge(
  status: ProviderServiceStatus | null | undefined,
): HealthBadge | null {
  if (!status || status.severity === "operational") return null;
  if (isMajorOutageSeverity(status.severity)) {
    return { label: "官方重大故障", tone: "danger" };
  }
  return { label: "官方轻微降级", tone: "warning" };
}

export function formatCooldownRemaining(untilIso: string, nowMs: number): string {
  const ms = Date.parse(untilIso);
  if (!Number.isFinite(ms)) return "冷却中";
  const diff = ms - nowMs;
  if (diff <= 60_000) return "即将恢复";
  const mins = Math.round(diff / 60_000);
  if (mins < 60) return `剩 ${mins} 分钟`;
  const hours = mins / 60;
  return `剩 ${hours < 10 ? hours.toFixed(1).replace(/\.0$/, "") : Math.round(hours)} 小时`;
}

/** One concise sentence describing the active routing and recovery rules. */
export function summarizePolicy(config: SmartRouterConfig): string {
  const { policy, recovery } = config;
  const parts = [`${policy.weeklyCutoffPct}% 熔断`];
  if (policy.nativeUnattendedModeGuard) parts.push("无人值守模式保护");
  if (policy.antigravitySubagentWaitGuard) parts.push("AGY 禁内置 schedule");
  if (policy.streamRunawayGuard) parts.push("流式熔断");
  if (policy.codexFast.enabled) {
    const earlySprint = resolveActiveCodexEarlyReset({
      policy: policy.codexFast,
      nowMs: Date.now(),
    }).active;
    parts.push(earlySprint ? "Fast 冲刺中" : "Fast 自动");
  }
  const pausedCount = Object.values(config.providerControls).filter((c) => c.paused).length;
  if (pausedCount > 0) parts.push(`${pausedCount} 个已停用`);
  if (!recovery.enabled) {
    parts.push("恢复关闭");
  } else {
    const on: string[] = [];
    if (recovery.routeFailoverEnabled) on.push("切模");
    on.push("续跑");
    if (recovery.errorRetryEnabled) on.push("重试");
    const waitMinutes = resolveUnifiedWaitMinutes(recovery);
    const waitLabel =
      waitMinutes <= 0
        ? recovery.routeFailoverEnabled
          ? "立即切换"
          : "立即交办"
        : `${formatDurationMinutes(waitMinutes)}线`;
    parts.push(`自动${on.join("/")}（${waitLabel}）`);
  }
  return parts.join(" · ");
}

export interface PillPresentation {
  kind: "error-retry" | "quota";
  icon: "RotateCw" | "Clock" | "Shuffle";
  label: string;
  title: string;
}

/** Show a composer pill only while quota auto-resume or error retry is active; stay silent at rest. */
export function resolvePillPresentation(input: {
  recovery: TrackedRecoveryEntry | null;
  nowMs: number;
}): PillPresentation | null {
  const { recovery, nowMs } = input;
  if (!recovery) return null;
  const visual = recoveryVisual(recovery);
  return {
    kind: recovery.kind,
    icon: visual.icon,
    label: recoveryLabel(recovery, nowMs),
    title: visual.title,
  };
}
