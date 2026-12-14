import {
  ERROR_ACK_AT_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  parseLastErrorMetadata,
  parseMetadataTimestampMs,
} from "../shared/ask-card";
import {
  hasActiveRecoveryClaim,
  hasActiveRecoveryMetadata,
  parseErrorRetrySummary,
  type ErrorRetrySummary,
} from "../shared/recovery-contract";

export const FAILURE_SETTLE_DELAY_MS = 2_500;
export const FAILURE_CLAIM_POLL_INTERVAL_MS = 2_000;
export const MAX_FAILURE_SETTLE_WAIT_MS = 20_000;
const MATCHING_STORED_ERROR_WINDOW_MS = 30_000;

export interface SettleAgentSnapshotLike {
  readonly id: string;
  readonly status?: string | null;
  readonly archivedAt?: string | null;
  readonly activeTurn?: unknown;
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
        | "acknowledged";
    }
  | {
      readonly notify: true;
      readonly message: string;
      readonly retrySummary?: ErrorRetrySummary;
    };

export function evaluateSettledFailure(params: {
  readonly refreshed: SettleAgentSnapshotLike | null;
  readonly turnId: string | null;
  readonly fallbackMessage: string;
  readonly failedAtMs: number;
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

  const ackMs = parseMetadataTimestampMs(meta?.[ERROR_ACK_AT_METADATA_KEY]);
  if (ackMs > 0 && ackMs >= failedAtMs) {
    return { notify: false, reason: "acknowledged" };
  }

  const stored = parseLastErrorMetadata(meta?.[LAST_ERROR_METADATA_KEY]);
  if (stored) {
    const storedMs = Date.parse(stored.occurredAt);
    const sameTurn = Boolean(turnId && stored.turnId && stored.turnId === turnId);
    const recentStored =
      Number.isFinite(storedMs) &&
      Math.abs(storedMs - failedAtMs) <= MATCHING_STORED_ERROR_WINDOW_MS;
    if (sameTurn || recentStored) {
      const retrySummary = parseErrorRetrySummary(stored.retrySummary) ?? undefined;
      return {
        notify: true,
        message: stored.message || fallbackMessage,
        ...(retrySummary ? { retrySummary } : {}),
      };
    }
  }

  return { notify: true, message: fallbackMessage };
}
