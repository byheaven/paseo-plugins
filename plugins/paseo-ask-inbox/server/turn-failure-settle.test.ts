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
  assert.deepEqual(standalone, { notify: true, message: "unhandled crash" });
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
    { notify: true, message: "quota exceeded" },
  );
});
