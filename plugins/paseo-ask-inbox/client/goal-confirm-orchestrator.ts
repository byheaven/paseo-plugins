import {
  formatGoalConfirmAnswerSummary,
  type GoalConfirmCard,
  type GoalConfirmDecision,
  type GoalConfirmPrimaryItemResult,
} from "../shared/goal-confirm";
import {
  getAllPendingGoalConfirmCards,
  subscribeGoalConfirmStore,
} from "./goal-confirm-store";
import { computeCrossHostOverviewState, subscribeCrossHostOverview } from "./overview-store";
import {
  cancelGoalConfirmIntentOnHost,
  cancelOverviewConfirmBatchOnHost,
  claimGoalConfirmDispatchOnHost,
  commitGoalConfirmIntentOnHost,
  confirmOverviewGoalsBatchOnHost,
  getGoalConfirmStatusOnHost,
  getOverviewConfirmBatchStatusOnHost,
  hostSupportsGoalConfirmBatch,
  recordGoalConfirmPartialOnHost,
  refreshOverviewSnapshotOnPrimary,
  settleGoalConfirmOnHost,
} from "./rpc-bridge";

export type GoalConfirmFlushResult =
  | { readonly outcome: "settled" }
  | { readonly outcome: "queued-offline" }
  | { readonly outcome: "upgrade-required"; readonly error: string }
  | {
      readonly outcome: "partial-conflict";
      readonly appliedCount: number;
      readonly conflictCount: number;
    }
  | { readonly outcome: "board-refresh-pending"; readonly error: string }
  | { readonly outcome: "delivery-rejected"; readonly error: string }
  | { readonly outcome: "delivery-unknown"; readonly error: string }
  | { readonly outcome: "error"; readonly error: string };

const inFlightFlushes = new Map<string, Promise<GoalConfirmFlushResult>>();
const autoFlushAttemptedKeys = new Set<string>();
let autoFlushMonitorActive = false;

function decisionMapOf(decisions: readonly GoalConfirmDecision[]): Record<string, GoalConfirmDecision> {
  const out: Record<string, GoalConfirmDecision> = {};
  for (const d of decisions) out[d.itemId] = d;
  return out;
}

/**
 * Ensures the live overview store reflects the Primary write before we notify the asking agent
 * that the Project Board has updated in lockstep.
 */
async function ensureBoardRefreshedForRevision(
  primaryHostId: string,
  expectedRevision?: string,
): Promise<boolean> {
  if (!expectedRevision) {
    const snap = await refreshOverviewSnapshotOnPrimary(primaryHostId);
    return snap !== null;
  }
  const already = computeCrossHostOverviewState();
  if (already.revision === expectedRevision) return true;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const snap = await refreshOverviewSnapshotOnPrimary(primaryHostId);
    if (snap && snap.revision === expectedRevision) return true;
    if (computeCrossHostOverviewState().revision === expectedRevision) return true;
  }
  return computeCrossHostOverviewState().revision === expectedRevision;
}

async function deliverPrimaryWrittenReceipt(
  card: GoalConfirmCard,
  intentVersion: number,
  batchId: string,
  results: readonly GoalConfirmPrimaryItemResult[],
  decisionsById: Readonly<Record<string, GoalConfirmDecision>>,
  expectedRevision?: string,
): Promise<GoalConfirmFlushResult> {
  // Confirm board snapshot reflects the exact Primary revision before claiming board sync in receipt.
  if (expectedRevision) {
    const ov = computeCrossHostOverviewState();
    const targetPrimary = ov.primaryHostId;
    if (ov.revision !== expectedRevision) {
      if (!targetPrimary || !ov.canWrite) {
        return {
          outcome: "board-refresh-pending",
          error: "目标已写回主写入机，等待看板刷新同步后再送达会话回执",
        };
      }
      const synced = await ensureBoardRefreshedForRevision(targetPrimary, expectedRevision);
      if (!synced) {
        return {
          outcome: "board-refresh-pending",
          error: "目标已写回主写入机，但看板快照尚未刷新完成，请稍后重试继续送达回执",
        };
      }
    }
  }

  const formattedSummary = formatGoalConfirmAnswerSummary(card, results, decisionsById);
  const settle = await settleGoalConfirmOnHost(card.serverId, {
    cardId: card.cardId,
    openedAt: card.openedAt,
    expectedIntentVersion: intentVersion,
    batchId,
    results: [...results],
    formattedSummary,
  });
  if (settle.status === "delivered") return { outcome: "settled" };
  if (settle.status === "rejected") {
    return { outcome: "delivery-rejected", error: settle.error ?? "会话拒绝接收回执" };
  }
  if (settle.status === "stale") {
    // Never blindly treat stale as delivered — verify authoritative status on asking host.
    const verified = await getGoalConfirmStatusOnHost(card.serverId, {
      cardId: card.cardId,
      openedAt: card.openedAt,
    });
    if (verified.status === "delivered") return { outcome: "settled" };
    if (verified.status === "cancelled") {
      return { outcome: "error", error: "确认卡已取消或已关闭" };
    }
    return {
      outcome: "delivery-unknown",
      error: settle.error ?? "确认状态已变更，请刷新核对回执是否送达",
    };
  }
  return {
    outcome: "delivery-unknown",
    error: settle.error ?? "总览已写回，但回执送达状态尚未确认",
  };
}

export async function flushGoalConfirmCard(
  card: GoalConfirmCard,
): Promise<GoalConfirmFlushResult> {
  const intent = card.intent;
  if (!intent || card.status !== "pending") {
    return { outcome: "settled" };
  }
  const key = `${card.serverId}:${card.cardId}:${intent.batchId}:${intent.version}`;
  const existing = inFlightFlushes.get(key);
  if (existing) return existing;

  const task = (async (): Promise<GoalConfirmFlushResult> => {
    const decisionsById = decisionMapOf(intent.decisions);

    // Phase 2 only: Primary already wrote cleanly; verify board refresh then deliver receipt.
    if (intent.state === "primary-written") {
      return deliverPrimaryWrittenReceipt(
        card,
        card.intentVersion,
        intent.batchId,
        Object.values(intent.appliedResults),
        decisionsById,
        intent.postOverviewRevision,
      );
    }

    // Phase 1: Verify unique online Primary with goalConfirmBatch capability.
    const overview = computeCrossHostOverviewState();
    if (
      !overview.canWrite ||
      !overview.recoveryReady ||
      overview.multiPrimaryConflict ||
      !overview.primaryHostId
    ) {
      return { outcome: "queued-offline" };
    }
    if (
      !overview.supportsGoalConfirmBatch ||
      !hostSupportsGoalConfirmBatch(overview.primaryHostId)
    ) {
      return {
        outcome: "upgrade-required",
        error: "主写入主机尚未升级，暂无法写回目标确认，请先更新主写入主机",
      };
    }

    // Atomically claim Primary dispatch on asking host BEFORE sending RPC to Primary
    // so an offline cancel or stale device cannot race an in-flight Primary write.
    const claimed = await claimGoalConfirmDispatchOnHost(card.serverId, {
      cardId: card.cardId,
      openedAt: card.openedAt,
      expectedIntentVersion: card.intentVersion,
      batchId: intent.batchId,
    });
    if (!claimed.ok || !claimed.card?.intent) {
      return {
        outcome: "error",
        error: claimed.error ?? "确认意图已被取消或由另一台设备更新",
      };
    }

    let batchRes;
    try {
      batchRes = await confirmOverviewGoalsBatchOnHost(overview.primaryHostId, {
        batchId: intent.batchId,
        reviewLabel: card.reviewLabel,
        decisions: intent.decisions,
      });
    } catch (err) {
      return {
        outcome: "error",
        error: err instanceof Error ? err.message : "写回主写入机超时，可安全重试",
      };
    }

    if (!batchRes.ok) {
      if (batchRes.canceled) {
        return { outcome: "error", error: batchRes.error ?? "该确认批次已被取消" };
      }
      const lower = (batchRes.error ?? "").toLowerCase();
      if (lower.includes("离线") || lower.includes("不可达")) {
        return { outcome: "queued-offline" };
      }
      return { outcome: "error", error: batchRes.error ?? "写回主写入机失败" };
    }

    if (batchRes.conflictCount > 0) {
      if (batchRes.appliedCount > 0) {
        void refreshOverviewSnapshotOnPrimary(overview.primaryHostId);
      }
      const partialRes = await recordGoalConfirmPartialOnHost(card.serverId, {
        cardId: card.cardId,
        openedAt: card.openedAt,
        expectedIntentVersion: claimed.card.intentVersion,
        batchId: intent.batchId,
        results: batchRes.results,
        ...(batchRes.revision ? { postOverviewRevision: batchRes.revision } : {}),
      });
      if (!partialRes.ok) {
        return { outcome: "error", error: partialRes.error ?? "回写部分冲突状态失败" };
      }
      return {
        outcome: "partial-conflict",
        appliedCount: batchRes.appliedCount,
        conflictCount: batchRes.conflictCount,
      };
    }

    // Full success on Primary: FIRST persist `primary-written` on asking host so Primary is never re-called.
    const markWritten = await recordGoalConfirmPartialOnHost(card.serverId, {
      cardId: card.cardId,
      openedAt: card.openedAt,
      expectedIntentVersion: claimed.card.intentVersion,
      batchId: intent.batchId,
      results: batchRes.results,
      ...(batchRes.revision ? { postOverviewRevision: batchRes.revision } : {}),
    });
    if (!markWritten.ok || !markWritten.card) {
      return {
        outcome: "delivery-unknown",
        error: markWritten.error ?? "目标已写回总览，正在同步确认状态，请稍后重试",
      };
    }

    // Next wait for confirmed Primary board refresh, then deliver receipt to asking agent.
    return deliverPrimaryWrittenReceipt(
      markWritten.card,
      markWritten.card.intentVersion,
      intent.batchId,
      batchRes.results,
      decisionsById,
      batchRes.revision,
    );
  })();

  inFlightFlushes.set(key, task);
  try {
    return await task;
  } finally {
    inFlightFlushes.delete(key);
  }
}

export async function submitGoalConfirmCard(
  card: GoalConfirmCard,
  decisions: readonly GoalConfirmDecision[],
): Promise<GoalConfirmFlushResult> {
  const committed = await commitGoalConfirmIntentOnHost(card.serverId, {
    cardId: card.cardId,
    openedAt: card.openedAt,
    expectedIntentVersion: card.intentVersion,
    decisions: [...decisions],
  });
  if (!committed.ok || !committed.card) {
    return {
      outcome: "error",
      error: committed.error ?? "锁定确认选择失败，请重试",
    };
  }
  return flushGoalConfirmCard(committed.card);
}

export async function cancelPendingGoalConfirmIntent(
  card: GoalConfirmCard,
): Promise<{ ok: boolean; error?: string }> {
  const intent = card.intent;
  if (!intent) return { ok: true };
  if (intent.state === "primary-written") {
    return { ok: false, error: "已写回主写入机总览，无法撤销" };
  }
  if (Object.keys(intent.appliedResults).length > 0) {
    return { ok: false, error: "部分目标已写回主写入机，请完成剩余冲突项确认" };
  }

  const overview = computeCrossHostOverviewState();
  const primaryOnline =
    overview.canWrite &&
    overview.recoveryReady &&
    !overview.multiPrimaryConflict &&
    Boolean(overview.primaryHostId) &&
    overview.supportsGoalConfirmBatch &&
    hostSupportsGoalConfirmBatch(overview.primaryHostId);

  let primaryCanceledProof = false;
  if (intent.dispatchedToPrimary || primaryOnline) {
    if (!primaryOnline || !overview.primaryHostId) {
      return {
        ok: false,
        error: "写回请求可能已在途，需连上主写入机确认未落盘后方可取消",
      };
    }
    // Atomically cancel batch on Primary FIRST inside the single Markdown lock.
    const primaryCancel = await cancelOverviewConfirmBatchOnHost(
      overview.primaryHostId,
      intent.batchId,
    );
    if (!primaryCancel.ok) {
      return {
        ok: false,
        error: primaryCancel.error ?? "主写入机状态未确认，暂无法安全取消，请稍后重试",
      };
    }
    if (primaryCancel.alreadyWritten) {
      // Primary ALREADY wrote this batch — record partial/written state instead of canceling!
      const syncRes = await recordGoalConfirmPartialOnHost(card.serverId, {
        cardId: card.cardId,
        openedAt: card.openedAt,
        expectedIntentVersion: card.intentVersion,
        batchId: intent.batchId,
        results: primaryCancel.results,
        ...(primaryCancel.revision ? { postOverviewRevision: primaryCancel.revision } : {}),
      });
      if (syncRes.ok && syncRes.card) {
        void flushGoalConfirmCard(syncRes.card);
      }
      return {
        ok: false,
        error: "主写入机已完成写回，无法取消，正在同步会话回执",
      };
    }
    primaryCanceledProof = true;
  }

  const res = await cancelGoalConfirmIntentOnHost(card.serverId, {
    cardId: card.cardId,
    openedAt: card.openedAt,
    expectedIntentVersion: card.intentVersion,
    primaryCanceledProof,
  });
  return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
}

export async function recheckGoalConfirmDeliveryStatus(
  card: GoalConfirmCard,
): Promise<{
  status: "delivered" | "pending-delivery" | "pending" | "cancelled" | "unknown";
}> {
  const res = await getGoalConfirmStatusOnHost(card.serverId, {
    cardId: card.cardId,
    openedAt: card.openedAt,
  });
  if (res.status === "pending-delivery" && res.card?.intent) {
    const overview = computeCrossHostOverviewState();
    if (overview.primaryHostId && overview.supportsGoalConfirmBatch) {
      const batchStatus = await getOverviewConfirmBatchStatusOnHost(
        overview.primaryHostId,
        res.card.intent.batchId,
      );
      if (!batchStatus.ok) {
        return { status: "unknown" };
      }
    }
  }
  return { status: res.status };
}

function runAutoFlushPass(): void {
  const overview = computeCrossHostOverviewState();
  const canFlushPrimary =
    overview.canWrite &&
    overview.recoveryReady &&
    !overview.multiPrimaryConflict &&
    Boolean(overview.primaryHostId) &&
    Boolean(overview.supportsGoalConfirmBatch) &&
    hostSupportsGoalConfirmBatch(overview.primaryHostId);

  if (!canFlushPrimary || !overview.primaryHostId) return;

  const pending = getAllPendingGoalConfirmCards();
  for (const card of pending) {
    const intent = card.intent;
    if (!intent) continue;
    // Only auto-flush `pending-primary` (queued while Primary offline) or `primary-written` whose board just caught up.
    // Never infinitely loop on failed `delivery-unknown` / `delivery-rejected` snapshots!
    if (intent.state === "pending-primary") {
      const attemptKey = `primary:${card.serverId}:${card.cardId}:${intent.batchId}:${intent.version}:${overview.primaryHostId}`;
      if (autoFlushAttemptedKeys.has(attemptKey)) continue;
      autoFlushAttemptedKeys.add(attemptKey);
      void flushGoalConfirmCard(card);
    } else if (
      intent.state === "primary-written" &&
      intent.postOverviewRevision &&
      overview.revision === intent.postOverviewRevision
    ) {
      const attemptKey = `deliver:${card.serverId}:${card.cardId}:${intent.batchId}:${intent.version}:${overview.revision}`;
      if (autoFlushAttemptedKeys.has(attemptKey)) continue;
      autoFlushAttemptedKeys.add(attemptKey);
      void flushGoalConfirmCard(card);
    }
  }
}

/**
 * Installs a single persistent connection-layer auto-flush monitor independent of which React
 * view is mounted, so queued offline confirmations flush automatically as soon as Primary recovers.
 */
export function ensureGoalConfirmAutoFlushMonitor(): void {
  if (autoFlushMonitorActive) return;
  autoFlushMonitorActive = true;
  subscribeCrossHostOverview(runAutoFlushPass);
  subscribeGoalConfirmStore(runAutoFlushPass);
}

export function resetGoalConfirmAutoFlushForTests(): void {
  inFlightFlushes.clear();
  autoFlushAttemptedKeys.clear();
}

// Install monitor automatically whenever the orchestrator is loaded by any client surface.
ensureGoalConfirmAutoFlushMonitor();
