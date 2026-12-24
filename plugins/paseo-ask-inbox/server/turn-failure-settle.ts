import {
  ERROR_ACK_AT_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  parseLastErrorMetadata,
  parseMetadataTimestampMs,
} from "../shared/ask-card";
import { resolveFailureKind, type FailureKind } from "../shared/rate-limit";
import {
  hasActiveRecoveryClaim,
  hasActiveRecoveryMetadata,
  parseErrorRetrySummary,
  type ErrorRetrySummary,
} from "../shared/recovery-contract";

export const FAILURE_SETTLE_DELAY_MS = 2_500;
export const FAILURE_CLAIM_POLL_INTERVAL_MS = 2_000;
export const MAX_FAILURE_SETTLE_WAIT_MS = 20_000;
// Exceeds smart-router's 30s recoveryClaim TTL so long CLI/SDK quota probes never lose their
// claim mid-flight while still capping stuck claims cleanly.
export const MAX_FAILURE_CLAIM_WAIT_MS = 35_000;
const MATCHING_STORED_ERROR_WINDOW_MS = 30_000;

export interface SettleAgentSnapshotLike {
  readonly id: string;
  readonly status?: string | null;
  readonly archivedAt?: string | null;
  readonly activeTurn?: unknown;
  readonly lastUserMessageAt?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}

export type FailureSettleDecision =
  | {
      readonly notify: false;
      readonly reason:
        | "missing"
        | "archived"
        | "active_turn"
        | "recovery_taken_over"
        | "claim_pending"
        | "acknowledged"
        | "already_notified";
    }
  | {
      readonly notify: true;
      readonly message: string;
      readonly failureKind: FailureKind;
      readonly retrySummary?: ErrorRetrySummary;
    };

export function evaluateSettledFailure(params: {
  readonly refreshed: SettleAgentSnapshotLike | null;
  readonly turnId: string | null;
  readonly fallbackMessage: string;
  readonly failedAtMs: number;
  readonly initialFailureKind?: FailureKind;
  readonly nowMs?: number;
  readonly ignorePendingClaim?: boolean;
}): FailureSettleDecision {
  const { refreshed, turnId, fallbackMessage, failedAtMs } = params;
  const nowMs = params.nowMs ?? Date.now();
  if (!refreshed) return { notify: false, reason: "missing" };
  if (refreshed.archivedAt) return { notify: false, reason: "archived" };
  if (
    refreshed.activeTurn ||
    refreshed.status === "running" ||
    refreshed.status === "initializing"
  ) {
    return { notify: false, reason: "active_turn" };
  }

  const meta = refreshed.metadata ?? null;
  if (hasActiveRecoveryMetadata(meta)) {
    return { notify: false, reason: "recovery_taken_over" };
  }

  if (!params.ignorePendingClaim && hasActiveRecoveryClaim(meta, nowMs)) {
    return { notify: false, reason: "claim_pending" };
  }

  const stored = parseLastErrorMetadata(meta?.[LAST_ERROR_METADATA_KEY]);
  const storedMs = stored ? Date.parse(stored.occurredAt) : Number.NaN;
  const lastUserMs = parseMetadataTimestampMs(refreshed.lastUserMessageAt);
  const matchesStored = Boolean(
    stored &&
      (turnId && stored.turnId
        ? stored.turnId === turnId
        : Number.isFinite(storedMs) &&
          Math.abs(storedMs - failedAtMs) <= MATCHING_STORED_ERROR_WINDOW_MS &&
          (lastUserMs <= 0 || storedMs >= lastUserMs)),
  );

  // Compare errorAckAt against the latest matching failure timestamp so an older smart-router
  // build writing errorAckAt before a failed handoff never masks a newer lastError record.
  const effectiveFailedAtMs =
    matchesStored && Number.isFinite(storedMs) ? Math.max(failedAtMs, storedMs) : failedAtMs;
  const ackMs = parseMetadataTimestampMs(meta?.[ERROR_ACK_AT_METADATA_KEY]);
  if (ackMs > 0 && ackMs >= effectiveFailedAtMs) {
    return { notify: false, reason: "acknowledged" };
  }

  if (matchesStored && stored) {
    if (stored.notifiedDirectly) {
      return { notify: false, reason: "already_notified" };
    }
    const retrySummary = parseErrorRetrySummary(stored.retrySummary) ?? undefined;
    const message = stored.message || fallbackMessage;
    const failureKind = resolveFailureKind({
      explicit: stored.failureKind ?? params.initialFailureKind,
      message,
      retrySummary,
    });
    return {
      notify: true,
      message,
      failureKind,
      ...(retrySummary ? { retrySummary } : {}),
    };
  }

  const failureKind = resolveFailureKind({
    explicit: params.initialFailureKind,
    message: fallbackMessage,
  });
  return { notify: true, message: fallbackMessage, failureKind };
}
