import {
  formatBadgeLabel,
  formatWaitThresholdMinutes,
  type AutoResumeState,
  type TrackedAutoResumeEntry,
} from "../shared/auto-resume";
import {
  formatErrorRetryBadgeLabel,
  type ErrorRetryState,
  type TrackedErrorRetryEntry,
} from "../shared/error-retry";
import type { Tone } from "./theme";

export type TrackedRecoveryEntry =
  | {
      kind: "error-retry";
      agentId: string;
      workspaceId: string | null;
      title: string;
      state: ErrorRetryState;
    }
  | {
      kind: "quota";
      agentId: string;
      workspaceId: string | null;
      title: string;
      state: AutoResumeState;
    };

export type RecoveryIcon = "RotateCw" | "Clock" | "Shuffle";

export interface RecoveryVisual {
  icon: RecoveryIcon;
  tone: Extract<Tone, "accent" | "warning">;
  title: string;
}

/**
 * One entry per agent. An active error retry outranks a quota wait on the same agent: the retry
 * fires within seconds and its controls are the ones the person can act on right now.
 */
export function mergeRecoveryEntries(
  quota: readonly TrackedAutoResumeEntry[],
  errorRetry: readonly TrackedErrorRetryEntry[],
): TrackedRecoveryEntry[] {
  const byAgent = new Map<string, TrackedRecoveryEntry>();
  for (const entry of quota) {
    byAgent.set(entry.agentId, { kind: "quota", ...entry });
  }
  for (const entry of errorRetry) {
    byAgent.set(entry.agentId, { kind: "error-retry", ...entry });
  }
  return Array.from(byAgent.values());
}

export function recoveryKey(entry: TrackedRecoveryEntry): string {
  return `${entry.kind}:${entry.state.jobId}`;
}

export function recoveryLabel(entry: TrackedRecoveryEntry, nowMs: number): string {
  return entry.kind === "quota"
    ? formatBadgeLabel(entry.state, nowMs)
    : formatErrorRetryBadgeLabel(entry.state, nowMs);
}

export function recoveryVisual(entry: TrackedRecoveryEntry): RecoveryVisual {
  if (entry.kind === "error-retry") {
    return {
      icon: "RotateCw",
      tone: entry.state.attempts >= 1 ? "warning" : "accent",
      title: "自动重试",
    };
  }
  const delegated = entry.state.mode === "delegated";
  return {
    icon: delegated ? "Shuffle" : "Clock",
    tone: delegated ? "accent" : "warning",
    title: "自动续跑",
  };
}

/** How often a countdown on this entry needs to repaint; 0 when nothing counts down. */
export function recoveryTickMs(entry: TrackedRecoveryEntry | null | undefined): number {
  if (!entry) return 0;
  if (entry.kind === "error-retry") return entry.state.status === "waiting" ? 1_000 : 0;
  return entry.state.mode === "wait" && entry.state.status !== "resuming" ? 30_000 : 0;
}

export function fastestTickMs(entries: readonly TrackedRecoveryEntry[]): number {
  let fastest = 0;
  for (const entry of entries) {
    const tick = recoveryTickMs(entry);
    if (tick > 0 && (fastest === 0 || tick < fastest)) fastest = tick;
  }
  return fastest;
}

function urgencyRank(entry: TrackedRecoveryEntry): number {
  if (entry.kind === "error-retry") return 0;
  return entry.state.mode === "wait" ? 1 : 2;
}

export function compareRecoveryUrgency(a: TrackedRecoveryEntry, b: TrackedRecoveryEntry): number {
  const rank = urgencyRank(a) - urgencyRank(b);
  if (rank !== 0) return rank;
  const dueA = Date.parse(a.state.dueAt);
  const dueB = Date.parse(b.state.dueAt);
  return (
    (Number.isFinite(dueA) ? dueA : Number.MAX_SAFE_INTEGER) -
    (Number.isFinite(dueB) ? dueB : Number.MAX_SAFE_INTEGER)
  );
}

export function recoveryHeadline(entry: TrackedRecoveryEntry): string {
  if (entry.kind === "error-retry") {
    const { state } = entry;
    return state.status === "retrying"
      ? `正在进行第 ${Math.max(1, state.attempts)}/${state.maxAttempts} 次自动重试`
      : "回合意外中断，稍后自动重试";
  }
  const { state } = entry;
  if (state.mode === "delegated") {
    if (state.deliveryStatus === "sending") {
      return "正在通知 Bot 评估处理本次限额";
    }
    const reason = state.delegationGuard?.handoffReason;
    const hasThreshold = typeof state.thresholdMinutes === "number" && state.thresholdMinutes > 0;
    const thresholdText = hasThreshold ? formatWaitThresholdMinutes(state.thresholdMinutes!) : null;
    if (reason === "wait_only_long_horizon" || state.delegationGuard?.noAutoDowngrade) {
      return "路由设为仅等重置，但本次等待较长，已交给 Bot 评估处理";
    }
    if (reason === "failover_disabled") {
      return thresholdText
        ? `自动切模已关闭，等待超过 ${thresholdText}，已交给 Bot 决策`
        : "自动切模已关闭，已交给 Bot 决策";
    }
    if (reason === "loop_guard") {
      return "已达 30 分钟切模上限，已交给 Bot 决策";
    }
    if (reason === "direct_opted_out") {
      return thresholdText
        ? `直连会话已禁用自动切模，等待超过 ${thresholdText}，已交给 Bot 决策`
        : "直连会话已禁用自动切模，已交给 Bot 决策";
    }
    if (reason === "routed_missing") {
      return "所属路由已失效，已交给 Bot 决策";
    }
    if (state.delegationGuard?.familyLocked) {
      return thresholdText
        ? `直连会话等待超过 ${thresholdText} 且无同家族候选，已交给 Bot 决策`
        : "直连会话无可用同家族候选，已交给 Bot 决策";
    }
    if (thresholdText) {
      return `等待超过 ${thresholdText} 且无自动候选，已交给 Bot 决策`;
    }
    return "无可用自动切换候选，已交给 Bot 决策";
  }
  if (state.status === "resuming") return "额度已恢复，正在自动续跑";
  if (state.status === "verifying") return "正在核对实时配额余量";
  if (state.waitPolicyKind === "wait_only") return "本路由设为仅等重置，重置后自动续跑";
  return "模型额度已用尽，重置后自动续跑";
}
