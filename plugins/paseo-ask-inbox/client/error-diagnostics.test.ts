import assert from "node:assert/strict";
import test from "node:test";
import {
  errorDiagnosticHeadline,
  errorSummaryBadgeText,
  hasLowDiskWarning,
  resolveErrorActionFollowUp,
} from "./error-diagnostics";
import {
  matchesLocalPermissionIntent,
  matchesLocalReplyIntent,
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
});
