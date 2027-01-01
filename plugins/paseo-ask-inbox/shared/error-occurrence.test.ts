import assert from "node:assert/strict";
import { test } from "node:test";
import { ERROR_ACK_AT_METADATA_KEY, LAST_ERROR_METADATA_KEY } from "./ask-card";
import {
  acknowledgmentForShownError,
  classifyInboxError,
  unacknowledgedError,
} from "./error-occurrence";
import { PARENT_AGENT_ID_LABEL_KEY } from "./bot-identity";
import { PARENT_SERVER_ID_LABEL_KEY } from "./project-classifier";
import { ACTIVE_WINDOW_MS } from "./types";

const stoppedAt = "2026-12-07T08:27:03.000Z";
const acknowledgedAt = "2026-12-07T10:32:51.788Z";
const labelEditedAt = "2026-12-07T10:33:10.000Z";
const error = {
  status: "error",
  lastError: "Usage limit reached",
  updatedAt: labelEditedAt,
};

test("editing a label after acknowledging a quota stop does not create an inbox error", () => {
  const acknowledged = { ...error, metadata: { [ERROR_ACK_AT_METADATA_KEY]: acknowledgedAt } };
  assert.equal(unacknowledgedError(acknowledged), null);
  assert.equal(unacknowledgedError({
    ...acknowledged, attentionReason: "error", attentionTimestamp: stoppedAt,
  }), null);
  assert.equal(unacknowledgedError({
    ...acknowledged, attentionReason: "permission", attentionTimestamp: labelEditedAt,
  }), null);
});

test("a newer native failure reappears even within two seconds and carries its own message", () => {
  const nextFailure = "2026-12-07T10:32:52.000Z";
  const fresh = {
    ...error,
    lastError: "Workspace unavailable",
    attentionReason: "error",
    attentionTimestamp: nextFailure,
    metadata: {
      [ERROR_ACK_AT_METADATA_KEY]: acknowledgedAt,
      [LAST_ERROR_METADATA_KEY]: { message: error.lastError, turnId: "prior-turn", occurredAt: stoppedAt },
    },
  };
  assert.deepEqual(unacknowledgedError(fresh), {
    message: "Workspace unavailable", turnId: null, occurredAt: Date.parse(nextFailure), failureKind: "error",
  });
});

test("a legacy undated error is visible until acknowledged and keeps a stable identity", () => {
  const expected = {
    message: error.lastError, turnId: null, occurredAt: 0, failureKind: "rate_limit" as const,
  };
  assert.deepEqual(unacknowledgedError(error), expected);
  const edited = { ...error, updatedAt: "2026-12-07T10:45:00.000Z" };
  assert.deepEqual(unacknowledgedError(edited), expected);
  assert.equal(unacknowledgedError({
    ...edited, metadata: { [ERROR_ACK_AT_METADATA_KEY]: acknowledgedAt },
  }), null);
});

test("a stored failure retains its timestamp and turn until the user continues", () => {
  const message = "Quota handoff timed out";
  const stored = {
    status: "idle",
    metadata: { [LAST_ERROR_METADATA_KEY]: { message, turnId: "stop-2", occurredAt: stoppedAt } },
    updatedAt: labelEditedAt,
  };
  assert.deepEqual(unacknowledgedError(stored), {
    message, turnId: "stop-2", occurredAt: Date.parse(stoppedAt), failureKind: "error",
  });
  assert.equal(unacknowledgedError({ ...stored, lastUserMessageAt: labelEditedAt }), null);
});

test("clears stored error while resumed turn is running or once a later turn finishes cleanly", () => {
  const stored = {
    status: "idle",
    lastUserMessageAt: "2026-12-07T08:00:00.000Z",
    metadata: {
      [LAST_ERROR_METADATA_KEY]: {
        message: "Antigravity CLI exited (exit code 2)",
        turnId: "acp:turn-1",
        occurredAt: stoppedAt,
      },
    },
  };
  assert.equal(unacknowledgedError({ ...stored, status: "running" }), null);
  assert.equal(unacknowledgedError({ ...stored, status: "initializing" }), null);
  assert.equal(
    unacknowledgedError({
      ...stored,
      attentionReason: "finished",
      attentionTimestamp: labelEditedAt,
    }),
    null,
  );
  assert.deepEqual(
    unacknowledgedError({
      ...stored,
      attentionReason: "finished",
      attentionTimestamp: "2026-12-07T08:00:00.000Z",
    }),
    {
      message: "Antigravity CLI exited (exit code 2)",
      turnId: "acp:turn-1",
      occurredAt: Date.parse(stoppedAt),
      failureKind: "error",
    },
  );
});

test("failureKind separates quota stops from real faults without leaking stale rate_limit onto a newer native crash", () => {
  const quotaStored = unacknowledgedError({
    status: "error",
    metadata: {
      [LAST_ERROR_METADATA_KEY]: {
        message: "Please wait before continuing",
        turnId: "turn-quota",
        occurredAt: stoppedAt,
        failureKind: "rate_limit",
      },
    },
  });
  assert.equal(quotaStored?.failureKind, "rate_limit");

  // Hard-fault retrySummary vetoes rate_limit even if explicit or text suggests quota.
  const sideEffectBlocked = unacknowledgedError({
    status: "error",
    metadata: {
      [LAST_ERROR_METADATA_KEY]: {
        message: "You've hit your 5-hour limit",
        turnId: "turn-risky",
        occurredAt: stoppedAt,
        failureKind: "rate_limit",
        retrySummary: {
          disposition: "side_effect_blocked",
          policyReason: "manual_review",
          category: "side_effect_blocked",
          attempts: 0,
          maxAttempts: 2,
          blockedTool: "run_command",
          history: [],
        },
      },
    },
  });
  assert.equal(sideEffectBlocked?.failureKind, "error");
  assert.equal(sideEffectBlocked?.retrySummary?.policyReason, "manual_review");

  // Newer native crash never inherits stale stored rate_limit classification.
  const newerCrash = unacknowledgedError({
    status: "error",
    lastError: "Memory limit exceeded (exit code 137)",
    attentionReason: "error",
    attentionTimestamp: acknowledgedAt,
    metadata: {
      [LAST_ERROR_METADATA_KEY]: {
        message: "You've hit your 5-hour usage limit",
        turnId: "turn-old",
        occurredAt: stoppedAt,
        failureKind: "rate_limit",
      },
    },
  });
  assert.equal(newerCrash?.failureKind, "error");
  assert.equal(newerCrash?.message, "Memory limit exceeded (exit code 137)");
});

test("handling an open error card preserves a newer failure that arrives during the action", () => {
  const first = { ...error, attentionReason: "error", attentionTimestamp: stoppedAt };
  const shown = unacknowledgedError(first)!;
  const clickTime = Date.parse(labelEditedAt);
  const acknowledgment = acknowledgmentForShownError(first, shown, clickTime);
  assert.equal(acknowledgment, stoppedAt);
  const newer = {
    ...first,
    attentionTimestamp: acknowledgedAt,
    lastError: "New failure",
    metadata: { [ERROR_ACK_AT_METADATA_KEY]: acknowledgment },
  };
  assert.equal(acknowledgmentForShownError(newer, shown, clickTime), null);
  assert.equal(unacknowledgedError(newer)?.message, "New failure");
});

test("suppresses same-workspace child errors while surfacing Bot-dispatched cross-workspace, cross-host, and top-level errors", async () => {
  const hostServerId = "srv_host_a";
  const nowMs = Date.parse("2026-12-08T09:00:00.000Z");
  const knownWorkspaceByAgentId = new Map<string, string | null>([
    ["parent-task", "wks_eval"],
    ["bot-alpha", "wks_bot_bg"],
  ]);
  const archivedParents = new Map<string, string | null>([
    ["archived-parent", "wks_archived_parent"],
  ]);
  let fallbackLookups = 0;

  const lookupParentWorkspaceId = async (parentId: string) => {
    fallbackLookups += 1;
    return archivedParents.get(parentId) ?? null;
  };

  const sameWorkspaceChild = await classifyInboxError({
    agent: {
      id: "blind-judge-codex",
      workspaceId: "wks_eval",
      status: "error",
      lastError: "You've hit your usage limit",
      labels: {
        [PARENT_SERVER_ID_LABEL_KEY]: hostServerId,
        [PARENT_AGENT_ID_LABEL_KEY]: "parent-task",
      },
    },
    hostServerId,
    nowMs,
    activeWindowMs: ACTIVE_WINDOW_MS,
    knownWorkspaceByAgentId,
    lookupParentWorkspaceId,
  });
  assert.equal(sameWorkspaceChild.kind, "suppressed_same_workspace_child");
  assert.equal(fallbackLookups, 0);

  const archivedParentChild = await classifyInboxError({
    agent: {
      id: "blind-judge-archived-parent",
      workspaceId: "wks_archived_parent",
      status: "error",
      lastError: "No credits remaining",
      labels: {
        [PARENT_SERVER_ID_LABEL_KEY]: hostServerId,
        [PARENT_AGENT_ID_LABEL_KEY]: "archived-parent",
      },
    },
    hostServerId,
    nowMs,
    activeWindowMs: ACTIVE_WINDOW_MS,
    knownWorkspaceByAgentId,
    lookupParentWorkspaceId,
  });
  assert.equal(archivedParentChild.kind, "suppressed_same_workspace_child");
  assert.equal(fallbackLookups, 1);

  const botDispatchedTopLevel = await classifyInboxError({
    agent: {
      id: "task-owner-from-bot",
      workspaceId: "wks_task_worktree",
      status: "error",
      lastError: "5h quota exhausted",
      labels: {
        [PARENT_SERVER_ID_LABEL_KEY]: hostServerId,
        [PARENT_AGENT_ID_LABEL_KEY]: "bot-alpha",
      },
    },
    hostServerId,
    nowMs,
    activeWindowMs: ACTIVE_WINDOW_MS,
    knownWorkspaceByAgentId,
    lookupParentWorkspaceId,
  });
  assert.equal(botDispatchedTopLevel.kind, "surface");
  if (botDispatchedTopLevel.kind === "surface") {
    assert.equal(botDispatchedTopLevel.error.message, "5h quota exhausted");
  }

  const crossHostTopLevel = await classifyInboxError({
    agent: {
      id: "task-owner-on-host-b",
      workspaceId: "wks_eval",
      status: "error",
      lastError: "Provider disconnected",
      labels: {
        [PARENT_SERVER_ID_LABEL_KEY]: hostServerId,
        [PARENT_AGENT_ID_LABEL_KEY]: "parent-task",
      },
    },
    hostServerId: "srv_host_b",
    nowMs,
    activeWindowMs: ACTIVE_WINDOW_MS,
    knownWorkspaceByAgentId,
    lookupParentWorkspaceId,
  });
  assert.equal(crossHostTopLevel.kind, "surface");

  const standaloneTopLevel = await classifyInboxError({
    agent: {
      id: "standalone-task",
      workspaceId: "wks_standalone",
      status: "error",
      lastError: "Network timeout",
      labels: {},
    },
    hostServerId,
    nowMs,
    activeWindowMs: ACTIVE_WINDOW_MS,
    knownWorkspaceByAgentId,
    lookupParentWorkspaceId,
  });
  assert.equal(standaloneTopLevel.kind, "surface");

  const parentTaskItself = await classifyInboxError({
    agent: {
      id: "parent-task",
      workspaceId: "wks_eval",
      status: "error",
      lastError: "Parent failed",
      labels: { [PARENT_SERVER_ID_LABEL_KEY]: hostServerId },
    },
    hostServerId,
    nowMs,
    activeWindowMs: ACTIVE_WINDOW_MS,
    knownWorkspaceByAgentId,
    lookupParentWorkspaceId,
  });
  assert.equal(parentTaskItself.kind, "surface");
});
