import {
  formatGoalConfirmAnswerSummary,
  goalResultStillApplies,
  matchesGoalDecision,
  type GoalConfirmCard,
  type GoalConfirmDecision,
  type GoalConfirmIntent,
  type GoalConfirmPrimaryItemResult,
} from "../shared/goal-confirm";
import {
  getAllPendingGoalConfirmCards,
  goalConfirmConnection,
  isGoalConfirmCardDefinitivelyClosed,
  subscribeGoalConfirmStore,
} from "./goal-confirm-store";
import { computeCrossHostOverviewState, overviewConnection, subscribeCrossHostOverview } from "./overview-store";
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
  | { readonly outcome: "board-conflict"; readonly error: string }
  | { readonly outcome: "board-refresh-pending"; readonly error: string }
  | { readonly outcome: "delivery-rejected"; readonly error: string }
  | { readonly outcome: "delivery-unknown"; readonly error: string }
  | { readonly outcome: "error"; readonly error: string };

const inFlightFlushes = new Map<string, Promise<GoalConfirmFlushResult>>();
const MAX_AUTOMATIC_ATTEMPTS = 3;
interface FlushAttempt {
  readonly serverId: string;
  readonly cardId: string;
  version: number;
  attempts: number;
  stopped?: boolean;
  readonly connection: string;
  waitingForBoard?: string;
}

const autoAttempts = new Map<string, FlushAttempt>();
let autoFlushMonitorActive = false;

function decisionMapOf(decisions: readonly GoalConfirmDecision[]): Record<string, GoalConfirmDecision> {
  const out: Record<string, GoalConfirmDecision> = {};
  for (const d of decisions) out[d.itemId] = d;
  return out;
}

function flushKey(card: GoalConfirmCard, intent: GoalConfirmIntent): string {
  return JSON.stringify([card.serverId, card.cardId, card.openedAt, intent.batchId]);
}

function connectionKey(card: GoalConfirmCard, primary: string): string {
  return JSON.stringify([primary, overviewConnection(primary), goalConfirmConnection(card.serverId)]);
}

function isReadyPrimary(primary: string): boolean {
  const board = computeCrossHostOverviewState();
  return board.primaryHostId === primary && board.canWrite && board.recoveryReady &&
    Boolean(board.supportsGoalConfirmBatch) && hostSupportsGoalConfirmBatch(primary);
}

function batchMatchesIntent(
  intent: GoalConfirmIntent,
  results: readonly GoalConfirmPrimaryItemResult[],
): boolean {
  const byId = new Map(results.map((r) => [r.itemId, r]));
  if (byId.size !== results.length) return false;
  for (const r of results) {
    const decision = intent.decisions.find((d) => d.itemId === r.itemId);
    if (!decision || !matchesGoalDecision(intent.batchId, decision, r) ||
        r.status !== (r.action === "skip" ? "skipped" : "applied")) return false;
  }
  return Object.values(intent.appliedResults).every((saved) => {
    const r = byId.get(saved.itemId);
    return r && saved.status === r.status && saved.decisionDigest === r.decisionDigest &&
      saved.goalId === r.goalId && saved.projectKey === r.projectKey && saved.action === r.action &&
      saved.newContentHash === r.newContentHash && saved.archived === r.archived &&
      (!saved.postGoalHash || saved.postGoalHash === r.postGoalHash);
  });
}

const boardPending = {
  outcome: "board-refresh-pending",
  error: "目标已写回，等待原主写入机核对看板后再送达回执",
} as const;

const canceledBatch = {
  outcome: "board-conflict",
  error: "主写入机已取消该批次，已停止自动重试",
} as const;

async function verifyWrittenBatch(
  intent: GoalConfirmIntent,
  primary: string,
  attempt?: FlushAttempt,
): Promise<
  | { outcome: "verified"; results: GoalConfirmPrimaryItemResult[] }
  | Extract<GoalConfirmFlushResult, { outcome: "board-refresh-pending" | "board-conflict" }>
> {
  const batchId = intent.batchId;
  const batch = await getOverviewConfirmBatchStatusOnHost(primary, batchId);
  if (batch.ok && batch.batchId === batchId && batch.canceled) return canceledBatch;
  if (!batch.ok || !batch.found || batch.batchId !== batchId ||
      !batch.liveRevision || !isReadyPrimary(primary)) return boardPending;
  if (batch.results.length !== intent.decisions.length || !batchMatchesIntent(intent, batch.results)) {
    return { outcome: "board-conflict", error: "主写入机的批次结果与确认选择不一致，已暂停发送回执" };
  }

  // A fresh snapshot may already include another edit since the locked ledger read.
  const refreshed = computeCrossHostOverviewState().revision === batch.liveRevision
    ? null
    : await refreshOverviewSnapshotOnPrimary(primary);
  const board = computeCrossHostOverviewState();
  if (!isReadyPrimary(primary) || board.overviewError || !board.revision ||
      (board.revision !== batch.liveRevision && board.revision !== refreshed?.revision)) {
    if (attempt) attempt.waitingForBoard = board.revision;
    return boardPending;
  }
  const changed = batch.results.find((r) => !goalResultStillApplies(r, board.projects));
  if (changed) {
    return { outcome: "board-conflict", error: `目标（${changed.projectKey}/${changed.goalId}）写回后又有变动，已暂停发送回执` };
  }

  return { outcome: "verified", results: batch.results };
}

async function deliverPrimaryWrittenReceipt(
  card: GoalConfirmCard,
  intent: GoalConfirmIntent,
  primary: string,
): Promise<GoalConfirmFlushResult> {
  const batchId = intent.batchId;
  const attempt = autoAttempts.get(flushKey(card, intent));
  if (attempt && card.intentVersion > attempt.version) {
    // A proven write advances the intent. Give delivery its own bounded retry budget.
    attempt.version = card.intentVersion;
    attempt.attempts = 0;
  }
  const identity = { cardId: card.cardId, openedAt: card.openedAt };
  const status = await getGoalConfirmStatusOnHost(card.serverId, identity);
  if (status.status === "delivered" && status.card?.settledBatchId === batchId) {
    return { outcome: "settled" };
  }
  if (status.status !== "pending-delivery" || status.card?.intent?.batchId !== batchId ||
      status.card.intentVersion !== card.intentVersion || status.card.serverId !== card.serverId) {
    return { outcome: "delivery-unknown", error: "当前无法确认回执状态，已暂停重发" };
  }

  const batch = await verifyWrittenBatch(intent, primary, attempt);
  if (batch.outcome !== "verified") return batch;
  const formattedSummary = formatGoalConfirmAnswerSummary(card, batch.results, decisionMapOf(intent.decisions));
  const settle = await settleGoalConfirmOnHost(card.serverId, {
    ...identity,
    expectedIntentVersion: card.intentVersion,
    primaryHostId: primary,
    batchId,
    results: batch.results,
    formattedSummary,
  });
  if (settle.status === "delivered" && settle.card?.settledBatchId === batchId) {
    return { outcome: "settled" };
  }
  if (settle.status === "rejected") {
    return { outcome: "delivery-rejected", error: settle.error ?? "会话拒绝接收回执" };
  }
  if (settle.status === "stale") {
    const verified = await getGoalConfirmStatusOnHost(card.serverId, identity);
    if (verified.status === "delivered" && verified.card?.settledBatchId === batchId) {
      return { outcome: "settled" };
    }
  }
  return { outcome: "delivery-unknown", error: settle.error ?? "总览已写回，但回执送达状态尚未确认" };
}

async function flushOnPrimary(
  card: GoalConfirmCard,
  intent: GoalConfirmIntent,
  primary: string,
): Promise<GoalConfirmFlushResult> {
  if (intent.primaryHostId && intent.primaryHostId !== primary) {
    return { outcome: "error", error: "主写入机已变更，请连回原主机核对批次" };
  }
  if (intent.state === "primary-written") return deliverPrimaryWrittenReceipt(card, intent, primary);
  if (intent.state !== "pending-primary") {
    return { outcome: "error", error: "请先重新确认有冲突的目标" };
  }

  const request = {
    cardId: card.cardId,
    openedAt: card.openedAt,
    expectedIntentVersion: card.intentVersion,
    batchId: intent.batchId,
    primaryHostId: primary,
  };
  const claimed = await claimGoalConfirmDispatchOnHost(card.serverId, request);
  const locked = claimed.card?.intent;
  if (!claimed.ok && claimed.card?.serverId === card.serverId && locked?.state === "primary-written" &&
      locked.batchId === intent.batchId && locked.primaryHostId === primary) {
    return deliverPrimaryWrittenReceipt(claimed.card, locked, primary);
  }
  if (!claimed.ok || !locked || claimed.card?.serverId !== card.serverId ||
      locked.batchId !== intent.batchId || locked.primaryHostId !== primary) {
    return { outcome: "error", error: claimed.error ?? "无法锁定本次写回的主机和批次，请刷新确认卡" };
  }

  // A lost response can mean either side of the commit. Only replay an incomplete ledger.
  const prior = await getOverviewConfirmBatchStatusOnHost(primary, locked.batchId);
  if (prior.ok && prior.batchId === locked.batchId && prior.canceled) return canceledBatch;
  if (!prior.ok || prior.batchId !== locked.batchId || !prior.liveRevision ||
      prior.found !== (prior.results.length > 0) ||
      !batchMatchesIntent(locked, prior.results)) {
    return { outcome: "error", error: "主写入机批次无法核对或已取消，已暂停写回" };
  }
  if (!isReadyPrimary(primary)) return { outcome: "queued-offline" };
  const batch = prior.found && prior.results.length === locked.decisions.length
    ? { ok: true, results: prior.results, revision: prior.revision, appliedCount: prior.results.length, conflictCount: 0 }
    : await confirmOverviewGoalsBatchOnHost(primary, {
        batchId: locked.batchId,
        reviewLabel: claimed.card.reviewLabel,
        decisions: locked.decisions,
      });
  if (!batch.ok && batch.canceled) return canceledBatch;
  if (!batch.ok) return { outcome: "error", error: batch.error ?? "写回主写入机失败" };

  const recorded = await recordGoalConfirmPartialOnHost(card.serverId, {
    ...request,
    results: batch.results,
    postOverviewRevision: batch.revision,
  });
  if (!recorded.ok || !recorded.card?.intent) {
    return { outcome: "delivery-unknown", error: recorded.error ?? "正在同步写回状态，请稍后重试" };
  }
  if (batch.conflictCount > 0) {
    if (batch.appliedCount > 0) void refreshOverviewSnapshotOnPrimary(primary);
    return { outcome: "partial-conflict", appliedCount: batch.appliedCount, conflictCount: batch.conflictCount };
  }
  return deliverPrimaryWrittenReceipt(recorded.card, recorded.card.intent, primary);
}

export function flushGoalConfirmCard(card: GoalConfirmCard): Promise<GoalConfirmFlushResult> {
  return flushCard(card, false);
}

async function flushCard(
  card: GoalConfirmCard,
  automatic: boolean,
): Promise<GoalConfirmFlushResult> {
  const intent = card.intent;
  if (!intent || card.status !== "pending") return { outcome: "settled" };
  const key = flushKey(card, intent);
  const existing = inFlightFlushes.get(key);
  if (existing) return existing;
  const board = computeCrossHostOverviewState();
  const primary = board.primaryHostId;
  if (!primary || !board.canWrite || !board.recoveryReady) {
    return intent.state === "primary-written" ? boardPending : { outcome: "queued-offline" };
  }
  if (!isReadyPrimary(primary)) {
    return { outcome: "upgrade-required", error: "主写入主机尚未升级，暂无法写回目标确认，请先更新主写入主机" };
  }
  const connection = connectionKey(card, primary);
  const previous = autoAttempts.get(key);
  const attempt: FlushAttempt = {
    serverId: card.serverId,
    cardId: card.cardId,
    connection,
    version: card.intentVersion,
    attempts: automatic ? (previous?.version === card.intentVersion ? previous.attempts : 0) + 1 : 0,
  };
  autoAttempts.set(key, attempt);
  const task = flushOnPrimary(card, intent, primary).catch((err): GoalConfirmFlushResult => ({
    outcome: "error",
    error: err instanceof Error ? err.message : "写回状态未确认，请稍后重试",
  }));
  inFlightFlushes.set(key, task);
  try {
    const result = await task;
    attempt.stopped = result.outcome === "delivery-rejected" || result.outcome === "board-conflict" ||
      result.outcome === "settled" || result.outcome === "partial-conflict";
    return result;
  } finally {
    inFlightFlushes.delete(key);
    // A reconnect may have arrived while an RPC from the previous connection was pending.
    if (connection !== connectionKey(card, primary) || autoAttempts.get(key)?.waitingForBoard !== undefined) {
      runAutoFlushPass();
    }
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
    if (!primaryOnline || !overview.primaryHostId ||
        (intent.primaryHostId && intent.primaryHostId !== overview.primaryHostId)) {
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
        primaryHostId: overview.primaryHostId,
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
  if (res.status === "pending-delivery") {
    const primary = computeCrossHostOverviewState().primaryHostId;
    const intent = res.card?.intent;
    if (!primary || !isReadyPrimary(primary) || res.card?.serverId !== card.serverId ||
        !intent || intent.batchId !== card.intent?.batchId ||
        (intent.primaryHostId && intent.primaryHostId !== primary) ||
        (await verifyWrittenBatch(intent, primary)).outcome !== "verified") {
      return { status: "unknown" };
    }
  }
  return { status: res.status };
}

function runAutoFlushPass(): void {
  const board = computeCrossHostOverviewState();
  const primary = board.primaryHostId;
  const pending = getAllPendingGoalConfirmCards();
  for (const card of pending) {
    const intent = card.intent;
    if (!intent || intent.state === "partial-conflict") continue;
    const key = flushKey(card, intent);
    if (goalConfirmConnection(card.serverId) === undefined || !primary ||
        !isReadyPrimary(primary) || inFlightFlushes.has(key) ||
        (intent.primaryHostId && intent.primaryHostId !== primary)) continue;
    const prior = autoAttempts.get(key);
    if (prior && (prior.version > card.intentVersion || (prior.version === card.intentVersion &&
        (prior.stopped || prior.attempts >= MAX_AUTOMATIC_ATTEMPTS)))) continue;
    if (prior?.version === card.intentVersion && prior.connection === connectionKey(card, primary)) {
      if (prior.waitingForBoard === undefined || prior.waitingForBoard === board.revision ||
          intent.state !== "primary-written" || board.overviewError ||
          !Object.values(intent.appliedResults).every((r) => goalResultStillApplies(r, board.projects))) continue;
    }
    void flushCard(card, true);
  }
  for (const [key, attempt] of autoAttempts) {
    if (!inFlightFlushes.has(key) && isGoalConfirmCardDefinitivelyClosed(attempt.serverId, attempt.cardId)) {
      autoAttempts.delete(key);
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
  autoAttempts.clear();
}

// Install monitor automatically whenever the orchestrator is loaded by any client surface.
ensureGoalConfirmAutoFlushMonitor();
