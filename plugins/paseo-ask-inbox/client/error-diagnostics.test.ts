import assert from "node:assert/strict";
import test from "node:test";
import {
  errorDiagnosticHeadline,
  errorItemPresentation,
  errorSummaryBadgeText,
  hasLowDiskWarning,
  resolveErrorActionFollowUp,
} from "./error-diagnostics";
import { isRateLimitHistoryEntry } from "../shared/recovery-contract";
import {
  isCrispNativeTap,
  matchesLocalPermissionIntent,
  matchesLocalReplyIntent,
  recordLocalNativeReplyTapIntent,
  recordLocalPermissionIntent,
  recordLocalReplyIntent,
  resetLocalActionTrackerForTests,
} from "./local-action-tracker";

test("resolveErrorActionFollowUp combines visible legacy draft and composer text without dropping either", () => {
  assert.deepEqual(
    resolveErrorActionFollowUp({
      composerPrompt: "  先检查磁盘再重试  ",
      legacyDraftFollowUp: "旧草稿",
    }),
    {
      text: "旧草稿\n\n先检查磁盘再重试",
      capturedComposerPrompt: "  先检查磁盘再重试  ",
      usedLegacyDraft: true,
    },
  );

  assert.deepEqual(
    resolveErrorActionFollowUp({
      composerPrompt: "  旧草稿，并且顺便检查磁盘  ",
      legacyDraftFollowUp: "旧草稿",
    }),
    {
      text: "旧草稿，并且顺便检查磁盘",
      capturedComposerPrompt: "  旧草稿，并且顺便检查磁盘  ",
      usedLegacyDraft: true,
    },
  );

  assert.deepEqual(
    resolveErrorActionFollowUp({
      composerPrompt: "  先检查磁盘再重试  ",
      legacyDraftFollowUp: "",
    }),
    {
      text: "先检查磁盘再重试",
      capturedComposerPrompt: "  先检查磁盘再重试  ",
      usedLegacyDraft: false,
    },
  );

  assert.deepEqual(
    resolveErrorActionFollowUp({
      composerPrompt: "   ",
      legacyDraftFollowUp: "  保留的旧排查指示 ",
    }),
    {
      text: "保留的旧排查指示",
      capturedComposerPrompt: null,
      usedLegacyDraft: true,
    },
  );

  assert.deepEqual(
    resolveErrorActionFollowUp({
      composerPrompt: "",
      legacyDraftFollowUp: "",
    }),
    {
      text: "",
      capturedComposerPrompt: null,
      usedLegacyDraft: false,
    },
  );
});

test("error diagnostics helpers classify exhausted, low_disk, side_effect_blocked, and low disk warning", () => {
  assert.equal(
    errorSummaryBadgeText({
      disposition: "exhausted",
      category: "rate_limit",
      attempts: 3,
      maxAttempts: 3,
      history: [],
    }),
    "已重试 3/3",
  );
  assert.equal(
    errorDiagnosticHeadline({
      disposition: "side_effect_blocked",
      category: "process_exit",
      attempts: 1,
      maxAttempts: 2,
      blockedTool: "Bash",
      history: [],
    }).tone,
    "warning",
  );
  assert.equal(
    hasLowDiskWarning({
      disposition: "exhausted",
      category: "process_exit",
      attempts: 2,
      maxAttempts: 2,
      diskFreeBytes: 256 * 1024 * 1024,
      history: [],
    }),
    true,
  );
  assert.equal(
    hasLowDiskWarning({
      disposition: "low_disk",
      category: "process_exit",
      attempts: 0,
      maxAttempts: 2,
      diskFreeBytes: 256 * 1024 * 1024,
      history: [],
    }),
    false,
  );
});

test("local action tracker distinguishes verified local sends and button presses from cross-device events", () => {
  resetLocalActionTrackerForTests();
  const baseMs = 1_000_000;

  // Cross-device reply with no recorded local intent must never attribute locally.
  assert.equal(
    matchesLocalReplyIntent("srv-1", "agent-1", { text: "other device reply" }, baseMs),
    false,
  );

  // Local composer submission matches exact trimmed reply within TTL, rejects mismatched text or expiry.
  recordLocalReplyIntent("srv-1", "agent-1", { text: "A，先灰度 10%", nowMs: baseMs });
  assert.equal(
    matchesLocalReplyIntent("srv-1", "agent-1", { text: "A，先灰度 10%" }, baseMs + 2_000),
    true,
  );
  assert.equal(
    matchesLocalReplyIntent("srv-1", "agent-1", { text: "B，另一台设备的回复" }, baseMs + 2_000),
    false,
  );
  assert.equal(
    matchesLocalReplyIntent("srv-1", "agent-1", { text: "A，先灰度 10%" }, baseMs + 31_000),
    false,
  );

  // Inline annotation sends match by explicit clientMessageId.
  recordLocalReplyIntent("srv-1", "agent-2", {
    text: "> quote\n\n批注",
    clientMessageId: "ask-inbox:ann:123",
    nowMs: baseMs,
  });
  assert.equal(
    matchesLocalReplyIntent(
      "srv-1",
      "agent-2",
      { text: "> quote\n\n批注", clientMessageId: "ask-inbox:ann:123" },
      baseMs + 500,
    ),
    true,
  );

  // Permission intents match strictly by (serverId, agentId, requestId) within TTL.
  assert.equal(matchesLocalPermissionIntent("srv-1", "agent-3", "req-1", baseMs), false);
  recordLocalPermissionIntent("srv-1", "agent-3", "req-1", baseMs);
  assert.equal(matchesLocalPermissionIntent("srv-1", "agent-3", "req-1", baseMs + 1_000), true);
  assert.equal(matchesLocalPermissionIntent("srv-1", "agent-3", "req-2", baseMs + 1_000), false);
  assert.equal(matchesLocalPermissionIntent("srv-1", "agent-3", "req-1", baseMs + 16_000), false);

  // Debounced mobile draft prefix (>= 2 chars) matches full sent text, while 1-char text requires exact match.
  recordLocalReplyIntent("srv-2", "agent-prefix", { text: "按原计划", nowMs: baseMs });
  assert.equal(
    matchesLocalReplyIntent("srv-2", "agent-prefix", { text: "按原计划分批灰度发布" }, baseMs + 1_500),
    true,
  );
  recordLocalReplyIntent("srv-2", "agent-short", { text: "A", nowMs: baseMs });
  assert.equal(
    matchesLocalReplyIntent("srv-2", "agent-short", { text: "A" }, baseMs + 1_000),
    true,
  );
  assert.equal(
    matchesLocalReplyIntent("srv-2", "agent-short", { text: "Another device message" }, baseMs + 1_000),
    false,
  );

  // Tight-TTL native crisp-tap fallback covers fast native mobile sends/approvals without outliving 6s.
  recordLocalNativeReplyTapIntent("srv-2", "agent-tap", baseMs);
  assert.equal(
    matchesLocalReplyIntent("srv-2", "agent-tap", { text: "好" }, baseMs + 4_000),
    true,
  );
  assert.equal(
    matchesLocalReplyIntent("srv-2", "agent-tap", { text: "好" }, baseMs + 7_000),
    false,
  );
  recordLocalPermissionIntent("srv-2", "agent-tap-perm", "req-tap", baseMs, 6_000);
  assert.equal(
    matchesLocalPermissionIntent("srv-2", "agent-tap-perm", "req-tap", baseMs + 4_000),
    true,
  );
  assert.equal(
    matchesLocalPermissionIntent("srv-2", "agent-tap-perm", "req-tap", baseMs + 7_000),
    false,
  );

  // Crisp native tap detector accepts single-finger taps (<=10px, <=500ms) and rejects drags, long presses, and pinch.
  assert.equal(isCrispNativeTap({ x: 100, y: 200, atMs: 1_000, multiTouch: false }, { x: 104, y: 203, atMs: 1_120 }), true);
  assert.equal(isCrispNativeTap({ x: 100, y: 200, atMs: 1_000, multiTouch: false }, { x: 100, y: 225, atMs: 1_120 }), false);
  assert.equal(isCrispNativeTap({ x: 100, y: 200, atMs: 1_000, multiTouch: false }, { x: 101, y: 201, atMs: 1_650 }), false);
  assert.equal(isCrispNativeTap({ x: 100, y: 200, atMs: 1_000, multiTouch: true }, { x: 100, y: 200, atMs: 1_080 }), false);
});

test("errorItemPresentation and isRateLimitHistoryEntry use mild warning copy for quota limits and keep real faults danger-red", () => {
  const mixedVersionQuota = errorItemPresentation({
    errorMessage: "You've hit your 5-hour usage limit",
    retrySummary: {
      disposition: "non_retryable",
      category: "non_retryable",
      attempts: 0,
      maxAttempts: 2,
      history: [],
    },
  });
  assert.equal(mixedVersionQuota.isRateLimit, true);
  assert.equal(mixedVersionQuota.shortLabel, "额度受限");
  assert.equal(mixedVersionQuota.badgeLabel, "额度受限");
  assert.equal(mixedVersionQuota.tone, "warning");
  assert.equal(mixedVersionQuota.borderTone, "warning");
  assert.equal(mixedVersionQuota.iconName, "Clock");
  assert.equal(mixedVersionQuota.chipText, null);
  assert.ok(!mixedVersionQuota.headlineTitle.includes("出错"));
  assert.ok(!mixedVersionQuota.headlineTitle.includes("错误"));

  const realCrash = errorItemPresentation({
    errorMessage: "Maximum recursion limit exceeded",
    failureKind: "error",
  });
  assert.equal(realCrash.isRateLimit, false);
  assert.equal(realCrash.shortLabel, "出错");
  assert.equal(realCrash.badgeLabel, "执行出错");
  assert.equal(realCrash.tone, "danger");
  assert.equal(realCrash.borderTone, "danger");

  const sideEffectBlocked = errorItemPresentation({
    errorMessage: "You've hit your 5-hour usage limit",
    failureKind: "rate_limit",
    retrySummary: {
      disposition: "side_effect_blocked",
      category: "side_effect_blocked",
      attempts: 0,
      maxAttempts: 2,
      blockedTool: "run_command",
      history: [],
    },
  });
  assert.equal(sideEffectBlocked.isRateLimit, false);
  assert.equal(sideEffectBlocked.badgeLabel, "执行出错");
  assert.equal(sideEffectBlocked.borderTone, "danger");

  assert.equal(
    isRateLimitHistoryEntry({
      kind: "error",
      askedPromptText: "**执行出错**\n\nYou've hit your 5-hour limit",
      summary: "You've hit your 5-hour limit",
    }),
    true,
  );
  assert.equal(
    isRateLimitHistoryEntry({
      kind: "error",
      failureKind: "rate_limit",
      askedPromptText: "**额度受限**\n\nPlease wait",
      summary: "Please wait",
    }),
    true,
  );
  assert.equal(
    isRateLimitHistoryEntry({
      kind: "error",
      askedPromptText: "**执行出错**\n\nENOSPC: no space left on device",
      summary: "ENOSPC: no space left on device",
    }),
    false,
  );
});
