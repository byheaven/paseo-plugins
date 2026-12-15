import {
  shortProviderName,
  type CodexFastReason,
  type RouteDecisionEntry,
  type RouteProvenance,
  type RouteReasonCode,
  type RouteSwitchEvent,
} from "../shared/route-metadata";
import type { HostProviderCatalogEntry } from "../shared/rpc";
import type {
  ExhaustionBehavior,
  RouteStrategy,
  RouteTier,
  SmartRouterConfig,
} from "../shared/settings";
import type { NormalizedUsageWindow } from "../shared/usage-types";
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
  expiring: "同一层里，先用快要重置、余量还多的订阅，别让额度白白过期",
  priority: "同一层里，严格按列表顺序，排在前面的先用",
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
  fail_open_subscription: "所有订阅都到熔断线时，仍用排在最前的订阅启动，不会切到兜底层",
  allow_fallback_tier: "所有订阅都到熔断线时，允许切到兜底层（可能产生按量费用）",
  fail_closed: "所有订阅都到熔断线时，直接报错，不创建会话",
};

const REASON_LABEL: Record<RouteReasonCode, string> = {
  expiring: "快过期优先",
  burn_urgency: "余量消耗最急",
  primary_order: "主力顺位",
  secondary_fallback: "降级到备选",
  fallback_tier: "降级到兜底",
  usage_unavailable: "暂无配额读数",
  fail_open_exhausted: "额度全满降级",
  mid_session_failover: "会话中切模",
  manual_override: "本次手动指定",
};

export function reasonLabel(reason: RouteReasonCode): string {
  return REASON_LABEL[reason];
}

const CODEX_FAST_REASON_LABEL: Record<CodexFastReason, string> = {
  expiring_sprint: "临近重置，冲刺用完",
  pace_throttled: "本周用得偏快，先降档",
  used_cutoff: "本周已用太多，先降档",
  pace_healthy: "本周进度健康",
  hysteresis_hold: "处于缓冲区，维持原档",
  default_on_no_usage: "没有读数，默认开启",
  disabled: "动态调节已关闭",
};

export function codexFastReasonLabel(reason: CodexFastReason): string {
  return CODEX_FAST_REASON_LABEL[reason];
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
      return { label: "付费账户已隔离", tone: "warning" };
    case "candidate_disabled":
      return { label: "已停用", tone: "muted" };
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

export function switchTriggerLabel(trigger: RouteSwitchEvent["trigger"]): string {
  return trigger === "pi_fallback" ? "Pi 兜底" : "额度切模";
}

export function providerLabel(
  providers: readonly HostProviderCatalogEntry[] | undefined,
  providerId: string,
): string {
  return providers?.find((entry) => entry.id === providerId)?.label ?? providerId;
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

/** One plain sentence describing the active routing and recovery rules. */
export function summarizePolicy(config: SmartRouterConfig): string {
  const { policy, recovery } = config;
  const parts = [`订阅用到 ${policy.weeklyCutoffPct}% 自动避开`];
  if (policy.codexFast.enabled) parts.push("Codex Fast 按进度调节");
  if (!recovery.enabled) {
    parts.push("会话恢复已关闭");
  } else {
    const on: string[] = [];
    if (recovery.routeFailoverEnabled) on.push("同路由切模");
    on.push("自动续跑");
    if (recovery.errorRetryEnabled) on.push("故障重试");
    parts.push(on.join("、"));
  }
  return parts.join(" · ");
}

export type PillPresentation =
  | {
      kind: "error-retry" | "quota";
      icon: "RotateCw" | "Clock" | "Shuffle";
      label: string;
      title: string;
    }
  | {
      kind: "route";
      icon: "GitBranch";
      label: string;
      title: string;
    };

/** The single pill a session shows: an active recovery first, then its route, else nothing. */
export function resolvePillPresentation(input: {
  recovery: TrackedRecoveryEntry | null;
  provenance: RouteProvenance | null;
  nowMs: number;
}): PillPresentation | null {
  const { recovery, provenance, nowMs } = input;
  if (recovery) {
    const visual = recoveryVisual(recovery);
    return {
      kind: recovery.kind,
      icon: visual.icon,
      label: recoveryLabel(recovery, nowMs),
      title: visual.title,
    };
  }
  if (provenance) {
    const switched = provenance.switches.length > 0;
    return {
      kind: "route",
      icon: "GitBranch",
      label: switched ? `路由 · ${provenance.routeName} · 已切模` : `路由 · ${provenance.routeName}`,
      title: `智能路由：${provenance.routeName}`,
    };
  }
  return null;
}
