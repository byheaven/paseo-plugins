import assert from "node:assert/strict";
import test from "node:test";
import { ERROR_ACK_AT_METADATA_KEY, LAST_ERROR_METADATA_KEY } from "../shared/ask-card";
import {
  LEGACY_AUTO_RESUME_METADATA_KEY,
  SMART_ROUTER_AUTO_RESUME_METADATA_KEY,
  SMART_ROUTER_ERROR_RETRY_METADATA_KEY,
  SMART_ROUTER_RECOVERY_CLAIM_METADATA_KEY,
  hasActiveRecoveryClaim,
  hasActiveRecoveryMetadata,
  isRecoverySyntheticMessageId,
} from "../shared/recovery-contract";
import { evaluateSettledFailure } from "./turn-failure-settle";

test("recovery-contract recognizes smart-router and legacy recovery keys and message prefixes", () => {
  assert.equal(hasActiveRecoveryMetadata(null), false);
  assert.equal(hasActiveRecoveryMetadata({}), false);
  assert.equal(
    hasActiveRecoveryMetadata({
      [SMART_ROUTER_AUTO_RESUME_METADATA_KEY]: { jobId: "ar-1", status: "waiting" },
    }),
    true,
  );
  assert.equal(
    hasActiveRecoveryMetadata({
      [LEGACY_AUTO_RESUME_METADATA_KEY]: { jobId: "ar-legacy", status: "waiting" },
    }),
    true,
  );
  assert.equal(
    hasActiveRecoveryMetadata({
      [SMART_ROUTER_ERROR_RETRY_METADATA_KEY]: { jobId: "er-1", status: "retrying" },
    }),
    true,
  );

  assert.equal(isRecoverySyntheticMessageId("smart-router:auto-resume:j1:1"), true);
  assert.equal(isRecoverySyntheticMessageId("smart-router:route-failover:j1:1"), true);
  assert.equal(isRecoverySyntheticMessageId("smart-router:error-retry:j1:1"), true);
  assert.equal(isRecoverySyntheticMessageId("smart-router:pi-fallback:j1"), true);
  assert.equal(isRecoverySyntheticMessageId("ask-inbox:auto-resume:j1:1"), true);
  assert.equal(isRecoverySyntheticMessageId("ask-inbox:answer:card-1"), false);
  assert.equal(isRecoverySyntheticMessageId(null), false);
});

test("evaluateSettledFailure suppresses alerts when smart-router claims recovery or resumes", () => {
  const failedAtMs = Date.parse("2026-12-14T10:00:00.000Z");

  assert.deepEqual(
    evaluateSettledFailure({
      refreshed: {
        id: "ag-1",
        status: "error",
        metadata: {
          [SMART_ROUTER_ERROR_RETRY_METADATA_KEY]: { jobId: "er-1", status: "waiting" },
        },
      },
      turnId: "t-1",
      fallbackMessage: "stream closed",
      failedAtMs,
    }),
    { notify: false, reason: "recovery_taken_over" },
  );

  assert.deepEqual(
    evaluateSettledFailure({
      refreshed: {
        id: "ag-1",
        status: "running",
        activeTurn: { turnId: "t-2" },
        metadata: {},
      },
      turnId: "t-1",
      fallbackMessage: "rate limit",
      failedAtMs,
    }),
    { notify: false, reason: "active_turn" },
  );

  assert.deepEqual(
    evaluateSettledFailure({
      refreshed: {
        id: "ag-1",
        status: "error",
        metadata: {
          [ERROR_ACK_AT_METADATA_KEY]: "2026-12-14T10:00:01.000Z",
        },
      },
      turnId: "t-1",
      fallbackMessage: "failed",
      failedAtMs,
    }),
    { notify: false, reason: "acknowledged" },
  );
});

test("evaluateSettledFailure preserves retrySummary written by smart-router and falls back cleanly standalone", () => {
  const failedAtMs = Date.parse("2026-12-14T10:00:00.000Z");

  const withSummary = evaluateSettledFailure({
    refreshed: {
      id: "ag-2",
      status: "error",
      metadata: {
        [LAST_ERROR_METADATA_KEY]: {
          turnId: "t-final",
          message: "upstream 502",
          occurredAt: "2026-12-14T10:00:00.200Z",
          retrySummary: {
            disposition: "exhausted",
            category: "upstream_transient",
            attempts: 2,
            maxAttempts: 2,
            history: [{ attempt: 1, at: "2026-12-14T09:59:30.000Z", error: "502" }],
          },
        },
      },
    },
    turnId: "t-final",
    fallbackMessage: "raw error",
    failedAtMs,
  });

  assert.equal(withSummary.notify, true);
  if (withSummary.notify) {
    assert.equal(withSummary.message, "upstream 502");
    assert.equal(withSummary.retrySummary?.disposition, "exhausted");
    assert.equal(withSummary.retrySummary?.attempts, 2);
  }

  const standalone = evaluateSettledFailure({
    refreshed: {
      id: "ag-3",
      status: "error",
      metadata: {},
    },
    turnId: "t-3",
    fallbackMessage: "unhandled crash",
    failedAtMs,
  });
  assert.deepEqual(standalone, { notify: true, message: "unhandled crash", failureKind: "error" });
});

test("evaluateSettledFailure defers while smart-router.recoveryClaim is active and notifies once expired or ignored", () => {
  const failedAtMs = Date.parse("2026-12-14T10:00:00.000Z");
  const nowMs = Date.parse("2026-12-14T10:00:03.000Z");
  const claimMeta = {
    [SMART_ROUTER_RECOVERY_CLAIM_METADATA_KEY]: {
      turnId: "t-quota",
      claimedAt: "2026-12-14T10:00:00.020Z",
      expiresAt: "2026-12-14T10:00:30.020Z",
    },
  };

  assert.equal(hasActiveRecoveryClaim(claimMeta, nowMs), true);
  assert.deepEqual(
    evaluateSettledFailure({
      refreshed: { id: "ag-4", status: "error", metadata: claimMeta },
      turnId: "t-quota",
      fallbackMessage: "quota exceeded",
      failedAtMs,
      nowMs,
    }),
    { notify: false, reason: "claim_pending" },
  );

  // Once timeout cap is hit (ignorePendingClaim: true), falls through cleanly to notify.
  assert.deepEqual(
    evaluateSettledFailure({
      refreshed: { id: "ag-4", status: "error", metadata: claimMeta },
      turnId: "t-quota",
      fallbackMessage: "quota exceeded",
      failedAtMs,
      nowMs: failedAtMs + 25_000,
      ignorePendingClaim: true,
    }),
    { notify: true, message: "quota exceeded", failureKind: "rate_limit" },
  );
});

test("evaluateSettledFailure suppresses duplicate direct notifications and prevents stale turn lastError from masking a newer real crash", () => {
  const failedAtMs = Date.parse("2026-12-14T10:00:10.000Z");

  // Direct failure-reporter push for the same turn suppresses duplicate ask-inbox notification.
  assert.deepEqual(
    evaluateSettledFailure({
      refreshed: {
        id: "ag-direct",
        status: "error",
        metadata: {
          [LAST_ERROR_METADATA_KEY]: {
            turnId: "turn-quota",
            message: "You've hit your 5-hour usage limit",
            occurredAt: "2026-12-14T10:00:09.500Z",
            failureKind: "rate_limit",
            notifiedDirectly: true,
          },
        },
      },
      turnId: "turn-quota",
      fallbackMessage: "You've hit your 5-hour usage limit",
      failedAtMs,
    }),
    { notify: false, reason: "already_notified" },
  );

  // Different turnId within 30s must never reuse stale turn A's rate_limit record to mask turn B's crash.
  assert.deepEqual(
    evaluateSettledFailure({
      refreshed: {
        id: "ag-new-crash",
        status: "error",
        metadata: {
          [LAST_ERROR_METADATA_KEY]: {
            turnId: "turn-A",
            message: "You've hit your 5-hour usage limit",
            occurredAt: "2026-12-14T10:00:05.000Z",
            failureKind: "rate_limit",
            notifiedDirectly: true,
          },
        },
      },
      turnId: "turn-B",
      fallbackMessage: "CLI process exited with code 137",
      failedAtMs,
    }),
    { notify: true, message: "CLI process exited with code 137", failureKind: "error" },
  );

  // When turnId is missing, stored error predating lastUserMessageAt must not mask the newer turn.
  assert.deepEqual(
    evaluateSettledFailure({
      refreshed: {
        id: "ag-missing-turn",
        status: "error",
        lastUserMessageAt: "2026-12-14T10:00:08.000Z",
        metadata: {
          [LAST_ERROR_METADATA_KEY]: {
            turnId: null,
            message: "You've hit your limit",
            occurredAt: "2026-12-14T10:00:05.000Z",
            failureKind: "rate_limit",
          },
        },
      },
      turnId: null,
      fallbackMessage: "ENOSPC: no space left on device",
      failedAtMs,
    }),
    { notify: true, message: "ENOSPC: no space left on device", failureKind: "error" },
  );

  // Structured code initialFailureKind survives when fallback text alone is generic.
  assert.deepEqual(
    evaluateSettledFailure({
      refreshed: { id: "ag-code", status: "error", metadata: {} },
      turnId: "turn-code",
      fallbackMessage: "Please wait",
      failedAtMs,
      initialFailureKind: "rate_limit",
    }),
    { notify: true, message: "Please wait", failureKind: "rate_limit" },
  );

  // Explicitly vetoed failureKind="error" (e.g. cyberPolicy/context_length_exceeded + HTTP 429)
  // is never downgraded back to rate_limit.
  assert.deepEqual(
    evaluateSettledFailure({
      refreshed: { id: "ag-veto", status: "error", metadata: {} },
      turnId: "turn-veto",
      fallbackMessage: "HTTP 429",
      failedAtMs,
      initialFailureKind: "error",
    }),
    { notify: true, message: "HTTP 429", failureKind: "error" },
  );

  // Mixed-version compatibility: older smart-router wrote errorAckAt before a failed handoff
  // wrote a later matching lastError; notification must not be suppressed.
  assert.deepEqual(
    evaluateSettledFailure({
      refreshed: {
        id: "ag-legacy-handoff",
        status: "error",
        metadata: {
          [ERROR_ACK_AT_METADATA_KEY]: "2026-12-14T10:00:10.050Z",
          [LAST_ERROR_METADATA_KEY]: {
            turnId: "turn-legacy-handoff",
            message: "配额等待超过 50 分钟且无自动候选，交回 Bot 处理失败（offline）：limit reached",
            occurredAt: "2026-12-14T10:00:10.500Z",
          },
        },
      },
      turnId: "turn-legacy-handoff",
      fallbackMessage: "HTTP 429",
      failedAtMs,
    }),
    {
      notify: true,
      message: "配额等待超过 50 分钟且无自动候选，交回 Bot 处理失败（offline）：limit reached",
      failureKind: "rate_limit",
    },
  );
});
