import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import contribute from "../index.server.ts";
import {
  ERROR_ACK_AT_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  PENDING_CARD_METADATA_KEY,
} from "../shared/ask-card.ts";
import type { NormalizedUsageReport } from "../shared/auto-resume.ts";
import {
  EMPTY_TURN_RETRY_PROMPT,
  ERROR_RETRY_CONTINUATION_PROMPT,
  ERROR_RETRY_MAX_ATTEMPTS,
  ERROR_RETRY_METADATA_KEY,
  buildErrorRetryMessageId,
  checkErrorRetryEligibility,
  classifyErrorForRetry,
  detectUnsettledHighRiskTool,
  parseErrorRetryState,
  type ErrorRetrySummary,
} from "../shared/error-retry.ts";
import { unacknowledgedError } from "../shared/error-occurrence.ts";
import { HISTORY_METADATA_KEY } from "../shared/types.ts";
import {
  ErrorRetryCoordinator,
  handoffErroredAgentToBot,
} from "./error-retry.ts";
import type { AskNotifier } from "./notifier.ts";

const NOW_MS = Date.parse("2026-12-09T07:15:00.000Z");

interface MockAgentState {
  id: string;
  workspaceId: string | null;
  title: string;
  provider: string;
  model: string | null;
  cwd: string;
  status: string;
  background?: boolean;
  internal?: boolean;
  archivedAt: string | null;
  activeTurn: { turnId: string } | null;
  lastError: string | null;
  attentionReason: string | null;
  attentionTimestamp: string | null;
  lastUserMessageAt: string | null;
  pendingPermissions: unknown[];
  labels: Record<string, string>;
  metadata: Record<string, unknown>;
  runtimeInfo?: { model?: string | null };
  persistence?: { sessionId?: string | null } | null;
  timeline: Array<{
    turnId?: string | null;
    timestamp: string;
    seqEnd?: number;
    item: Record<string, unknown>;
  }>;
}

function createHarness(options?: {
  agents?: Partial<MockAgentState>[];
  workspaces?: Record<string, { id: string; background?: boolean }>;
  sendError?: Error | null;
  now?: () => number;
}) {
  const getNow = options?.now ?? (() => NOW_MS);
  const agents = new Map<string, MockAgentState>();
  const workspaces = new Map<string, { id: string; background?: boolean }>(
    Object.entries(options?.workspaces ?? { ws_main: { id: "ws_main", background: false } }),
  );
  const sent: Array<{ agentId: string; text: string; messageId?: string }> = [];
  const notifications: Array<{
    agentId: string;
    turnId: string | null;
    message: string;
    retrySummary?: ErrorRetrySummary;
  }> = [];
  let sendError = options?.sendError ?? null;

  for (const partial of options?.agents ?? []) {
    const id = partial.id ?? "agent-1";
    agents.set(id, {
      id,
      workspaceId: partial.workspaceId === undefined ? "ws_main" : partial.workspaceId,
      title: partial.title ?? "测试任务",
      provider: partial.provider ?? "better-paseo-antigravity",
      model: partial.model === undefined ? "gemini-4-neon" : partial.model,
      cwd: partial.cwd ?? "/Users/demo/notes",
      status: partial.status ?? "error",
      background: partial.background ?? false,
      internal: partial.internal ?? false,
      archivedAt: partial.archivedAt ?? null,
      activeTurn: partial.activeTurn ?? null,
      lastError: partial.lastError ?? null,
      attentionReason: partial.attentionReason ?? "error",
      attentionTimestamp: partial.attentionTimestamp ?? new Date(NOW_MS).toISOString(),
      lastUserMessageAt: partial.lastUserMessageAt ?? new Date(NOW_MS - 30_000).toISOString(),
      pendingPermissions: partial.pendingPermissions ?? [],
      labels: partial.labels ?? {},
      metadata: { ...(partial.metadata ?? {}) },
      runtimeInfo: partial.runtimeInfo ?? { model: partial.model ?? "gemini-4-neon" },
      persistence: partial.persistence ?? null,
      timeline: partial.timeline ?? [],
    });
  }

  const paseo = {
    hosts: {
      async list() {
        return { self: { serverId: "srv_host_a", label: "Host A" }, hosts: [] };
      },
      async client() {
        return null;
      },
    },
    workspaces: {
      ref(id: string) {
        return {
          async refresh() {
            return workspaces.get(id) ?? null;
          },
        };
      },
    },
    agents: {
      async list() {
        return {
          entries: Array.from(agents.values(), (agent) => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
      ref(id: string) {
        return {
          async refresh() {
            const agent = agents.get(id);
            return agent ? { agent: { ...agent, metadata: { ...agent.metadata } } } : null;
          },
          async setMetadata(patch: Record<string, unknown>) {
            const agent = agents.get(id);
            if (!agent) return;
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete agent.metadata[k];
              else agent.metadata[k] = v;
            }
          },
          async send(text: string, opts?: { messageId?: string }) {
            if (sendError) throw sendError;
            const agent = agents.get(id);
            if (!agent) throw new Error("Agent not found");
            sent.push({ agentId: id, text, messageId: opts?.messageId });
            const nowIso = new Date(getNow()).toISOString();
            agent.lastUserMessageAt = nowIso;
            agent.timeline.push({
              turnId: `turn-retry-${sent.length}`,
              timestamp: nowIso,
              item: {
                type: "user_message",
                text,
                messageId: opts?.messageId,
                clientMessageId: opts?.messageId,
              },
            });
          },
          timeline: {
            async refetch() {
              const agent = agents.get(id);
              return { entries: agent?.timeline ?? [], error: null };
            },
          },
        };
      },
    },
  };

  const notifier = {
    async onTurnFailed(
      agent: { id: string },
      turnId: string | null,
      message: string,
      _p: unknown,
      opts?: { retrySummary?: ErrorRetrySummary },
    ) {
      notifications.push({
        agentId: agent.id,
        turnId,
        message,
        retrySummary: opts?.retrySummary,
      });
      const target = agents.get(agent.id);
      if (target) {
        target.metadata[LAST_ERROR_METADATA_KEY] = {
          turnId,
          message,
          occurredAt: new Date(getNow()).toISOString(),
          ...(opts?.retrySummary ? { retrySummary: opts.retrySummary } : {}),
        };
      }
    },
  } as unknown as AskNotifier;

  return {
    paseo: paseo as never,
    notifier,
    agents,
    sent,
    notifications,
    setSendError(err: Error | null) {
      sendError = err;
    },
  };
}

test("classifyErrorForRetry accepts transient/crash errors across 3 engines and rejects hard/rate-limit/unknown errors", () => {
  const retryCases = [
    {
      provider: "better-paseo-antigravity",
      msg: "Antigravity CLI closed output or exited (exit code 2). Refresh the session to continue; the message was not resent.",
      expected: "process_exit",
    },
    {
      provider: "better-paseo-antigravity",
      msg: "Antigravity stdin pipe closed.",
      expected: "transport_disconnect",
    },
    {
      provider: "claude",
      msg: "Claude Code process exited with code 1",
      expected: "process_exit",
    },
    {
      provider: "codex",
      msg: "Codex app-server disconnected unexpectedly",
      expected: "transport_disconnect",
    },
    {
      provider: "claude",
      msg: "API Error: 529 overloaded_error — upstream temporarily unavailable",
      expected: "upstream_transient",
    },
    {
      provider: "codex",
      msg: "fetch failed: ECONNRESET socket hang up",
      expected: "transport_disconnect",
    },
  ] as const;

  for (const tc of retryCases) {
    const res = classifyErrorForRetry({
      outcome: { kind: "failed", error: { message: tc.msg } },
      provider: tc.provider,
      errorMessages: [],
      noticeMessages: [],
      hasAssistantText: false,
      hasToolResults: false,
      nowMs: NOW_MS,
    });
    assert.equal(res.retryable, true, `expected retryable for ${tc.msg}`);
    assert.equal(res.category, tc.expected);
  }

  const emptyTurn = classifyErrorForRetry({
    outcome: { kind: "completed" },
    provider: "better-paseo-antigravity",
    errorMessages: [],
    noticeMessages: [
      "Turn ended without returning text or tool results. Check the official CLI for errors; the message was not resent.",
    ],
    hasAssistantText: false,
    hasToolResults: false,
    nowMs: NOW_MS,
  });
  assert.equal(emptyTurn.retryable, true);
  assert.equal(emptyTurn.category, "empty_turn");

  const normalTurn = classifyErrorForRetry({
    outcome: { kind: "completed" },
    provider: "better-paseo-antigravity",
    errorMessages: [],
    noticeMessages: [],
    hasAssistantText: true,
    hasToolResults: false,
    nowMs: NOW_MS,
  });
  assert.equal(normalTurn.retryable, false);
  assert.equal(normalTurn.ignore, true);

  const nonRetryCases = [
    { msg: "You've hit your 5-hour limit · resets 3:20am (America/Los_Angeles)", expected: "non_retryable" },
    { msg: "You have no credits remaining. Add credits at billing.", expected: "non_retryable" },
    { msg: "Official CLI requires sign-in. https://accounts.google.com/...", expected: "non_retryable" },
    { msg: "API Error: 400 invalid_request_error: bad schema", expected: "non_retryable" },
    { msg: "The 'gpt-5.4' model is not supported when using Codex with a ChatGPT account.", expected: "non_retryable" },
    { msg: "prompt is too long: maximum context length exceeded", expected: "non_retryable" },
    { msg: "ENOSPC: no space left on device", expected: "low_disk" },
    { msg: "Something completely unexpected happened in user script", expected: "unknown" },
  ] as const;

  for (const tc of nonRetryCases) {
    const res = classifyErrorForRetry({
      outcome: { kind: "failed", error: { message: tc.msg } },
      provider: "better-paseo-antigravity",
      errorMessages: [],
      noticeMessages: [],
      hasAssistantText: false,
      hasToolResults: false,
      nowMs: NOW_MS,
    });
    assert.equal(res.retryable, false, `expected non-retryable for ${tc.msg}`);
    assert.equal(res.category, tc.expected);
  }
});

test("detectUnsettledHighRiskTool allows completed local tools/tests but blocks in-flight external mutations", () => {
  const safeMidTurn = [
    { turnId: "t1", item: { type: "user_message", text: "修一下测试" } },
    {
      turnId: "t1",
      item: {
        type: "tool_call",
        callId: "c1",
        name: "run_command",
        status: "failed",
        detail: { type: "shell", command: "pnpm test", exitCode: 1 },
      },
    },
    {
      turnId: "t1",
      item: {
        type: "tool_call",
        callId: "c2",
        name: "edit_file",
        status: "completed",
        detail: { type: "edit", filePath: "/tmp/a.ts" },
      },
    },
    {
      turnId: "t1",
      item: {
        type: "tool_call",
        callId: "c3",
        name: "run_command",
        status: "completed",
        detail: { type: "shell", command: "git push origin feat", exitCode: 0 },
      },
    },
    { turnId: "t1", item: { type: "assistant_message", text: "准备收尾..." } },
  ];
  assert.deepEqual(detectUnsettledHighRiskTool(safeMidTurn, "t1"), { blocked: false });

  const inFlightSend = [
    { turnId: "t2", item: { type: "user_message", text: "发给 Nova" } },
    {
      turnId: "t2",
      item: {
        type: "tool_call",
        callId: "c10",
        name: "send_agent_prompt",
        status: "running",
        detail: { type: "unknown" },
      },
    },
  ];
  const sendRes = detectUnsettledHighRiskTool(inFlightSend, "t2");
  assert.equal(sendRes.blocked, true);
  if (sendRes.blocked) assert.match(sendRes.toolLabel, /send_agent_prompt/);

  const crashedGitPush = [
    { turnId: "t3", item: { type: "user_message", text: "推送分支" } },
    {
      turnId: "t3",
      item: {
        type: "tool_call",
        callId: "c11",
        name: "run_command",
        status: "failed",
        detail: { type: "shell", command: "git push origin main", exitCode: null },
      },
    },
  ];
  const pushRes = detectUnsettledHighRiskTool(crashedGitPush, "t3");
  assert.equal(pushRes.blocked, true);
  if (pushRes.blocked) assert.match(pushRes.toolLabel, /git push origin main/);
});

test("checkErrorRetryEligibility includes Bots in background workspaces, schedules, and normal tasks; excludes subagents and hidden helpers", () => {
  const botEligible = checkErrorRetryEligibility({
    agent: {
      provider: "better-paseo-antigravity",
      cwd: "/Users/demo/.paseo/plugin-data/personal-assistants/bots/primary/workspace",
      background: false,
      metadata: { "personal-assistants.bot-id": "primary" },
    },
    workspaceBackground: true,
  });
  assert.deepEqual(botEligible, { eligible: true, isBot: true });

  const memoryExtractor = checkErrorRetryEligibility({
    agent: {
      provider: "better-paseo-antigravity",
      cwd: "/Users/demo/.paseo/plugin-data/personal-assistants/bots/primary/workspace",
      background: true,
      metadata: {},
    },
    workspaceBackground: true,
  });
  assert.equal(memoryExtractor.eligible, false);

  const subagent = checkErrorRetryEligibility({
    agent: {
      provider: "better-paseo-antigravity",
      parentAgentId: "parent-1",
      metadata: {},
    },
    workspaceBackground: false,
  });
  assert.deepEqual(subagent, { eligible: false, reason: "subagent" });

  const pendingUser = checkErrorRetryEligibility({
    agent: {
      provider: "better-paseo-antigravity",
      metadata: {
        [PENDING_CARD_METADATA_KEY]: {
          cardId: "ask-1",
          createdAt: new Date(NOW_MS).toISOString(),
          questions: [
            { id: "q1", number: 1, title: "确认?", options: [], multiSelect: false, allowCustom: true },
          ],
          status: "pending",
        },
      },
    },
    workspaceBackground: false,
  });
  assert.deepEqual(pendingUser, { eligible: false, reason: "pending_user" });
});

test("ErrorRetryCoordinator suppresses Inbox during backoff, sends anti-duplication retry, and escalates with history after 2/2 failures", async () => {
  const indexPath = join(tmpdir(), `paseo-error-retry-test-${Date.now()}-${Math.random()}.json`);
  let clock = NOW_MS;
  const h = createHarness({
    now: () => clock,
    agents: [
      {
        id: "ag-crash",
        title: "iOS 页面精简",
        lastError:
          "Antigravity CLI closed output or exited (exit code 2). Refresh the session to continue; the message was not resent.",
        timeline: [
          { turnId: "t1", timestamp: new Date(NOW_MS - 10_000).toISOString(), item: { type: "user_message", text: "原任务" } },
          {
            turnId: "t1",
            timestamp: new Date(NOW_MS - 2_000).toISOString(),
            item: { type: "tool_call", callId: "tool-1", name: "edit_file", status: "completed", detail: { type: "edit", filePath: "/tmp/x.swift" } },
          },
        ],
      },
    ],
  });

  const coordinator = new ErrorRetryCoordinator(h.notifier, {
    indexPath,
    now: () => clock,
    backoffMs: [60, 80],
    jitterMaxMs: 0,
    checkDiskFreeBytes: async () => 10 * 1024 * 1024 * 1024,
  });

  try {
    const exit2 =
      "Antigravity CLI closed output or exited (exit code 2). Refresh the session to continue; the message was not resent.";

    // Failure #0 -> schedules attempt 1, zero notification
    const r0 = await coordinator.onTurnAfter(
      {
        agent: { id: "ag-crash", provider: "better-paseo-antigravity" } as never,
        outcome: { kind: "failed", error: { message: exit2 } },
        turnId: "t1",
      },
      h.paseo,
    );
    assert.equal(r0.handled, true);
    assert.equal(h.notifications.length, 0);
    const state0 = parseErrorRetryState(h.agents.get("ag-crash")!.metadata[ERROR_RETRY_METADATA_KEY]);
    assert.ok(state0);
    assert.equal(state0.status, "waiting");
    assert.equal(state0.attempts, 0);

    // Wait for retry #1 timer to fire
    clock += 100;
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0]!.text, ERROR_RETRY_CONTINUATION_PROMPT);
    assert.equal(h.sent[0]!.messageId, buildErrorRetryMessageId(state0.jobId, 1));

    // Retry #1 also fails -> schedules attempt 2, still zero notification
    clock += 5_000;
    const r1 = await coordinator.onTurnAfter(
      {
        agent: { id: "ag-crash", provider: "better-paseo-antigravity" } as never,
        outcome: { kind: "failed", error: { message: "API Error: 503 service unavailable" } },
        turnId: "turn-retry-1",
      },
      h.paseo,
    );
    assert.equal(r1.handled, true);
    assert.equal(h.notifications.length, 0);
    const state1 = parseErrorRetryState(h.agents.get("ag-crash")!.metadata[ERROR_RETRY_METADATA_KEY]);
    assert.ok(state1);
    assert.equal(state1.attempts, 1);
    assert.equal(state1.status, "waiting");

    // Wait for retry #2 timer to fire
    clock += 120;
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(h.sent.length, 2);
    assert.equal(h.sent[1]!.messageId, buildErrorRetryMessageId(state0.jobId, 2));

    // Retry #2 also fails -> exhausts 2/2 and notifies user with structured history!
    clock += 5_000;
    const r2 = await coordinator.onTurnAfter(
      {
        agent: { id: "ag-crash", provider: "better-paseo-antigravity" } as never,
        outcome: { kind: "failed", error: { message: exit2 } },
        turnId: "turn-retry-2",
      },
      h.paseo,
    );
    assert.equal(r2.handled, true);
    assert.equal(h.notifications.length, 1);
    assert.equal(h.agents.get("ag-crash")!.metadata[ERROR_RETRY_METADATA_KEY], undefined);
    const summary = h.notifications[0]!.retrySummary;
    assert.ok(summary);
    assert.equal(summary.disposition, "exhausted");
    assert.equal(summary.attempts, ERROR_RETRY_MAX_ATTEMPTS);
    assert.equal(summary.history.length, 3);

    const surfaced = unacknowledgedError(h.agents.get("ag-crash")!);
    assert.ok(surfaced?.retrySummary);
    assert.equal(surfaced.retrySummary.disposition, "exhausted");
  } finally {
    coordinator.dispose();
    await rm(indexPath, { force: true });
  }
});

test("ErrorRetryCoordinator handles Antigravity silent empty turn and clears cleanly on successful retry", async () => {
  const indexPath = join(tmpdir(), `paseo-error-retry-empty-${Date.now()}-${Math.random()}.json`);
  let clock = NOW_MS;
  const h = createHarness({
    now: () => clock,
    agents: [
      {
        id: "ag-empty",
        status: "idle",
        attentionReason: null,
        timeline: [
          { turnId: "t-empty", timestamp: new Date(NOW_MS - 2_000).toISOString(), item: { type: "user_message", text: "hi" } },
          {
            turnId: "t-empty",
            timestamp: new Date(NOW_MS - 500).toISOString(),
            item: {
              type: "notification",
              level: "warning",
              message: "Turn ended without returning text or tool results. Check the official CLI for errors; the message was not resent.",
            },
          },
        ],
      },
    ],
  });

  const coordinator = new ErrorRetryCoordinator(h.notifier, {
    indexPath,
    now: () => clock,
    backoffMs: [50, 80],
    jitterMaxMs: 0,
    checkDiskFreeBytes: async () => 10 * 1024 * 1024 * 1024,
  });

  try {
    const res = await coordinator.onTurnAfter(
      {
        agent: { id: "ag-empty", provider: "better-paseo-antigravity" } as never,
        outcome: { kind: "completed" },
        turnId: "t-empty",
      },
      h.paseo,
    );
    assert.equal(res.handled, true);
    clock += 100;
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0]!.text, EMPTY_TURN_RETRY_PROMPT);

    // Next turn succeeds with assistant reply -> retires cleanly
    h.agents.get("ag-empty")!.timeline.push({
      turnId: "turn-retry-1",
      timestamp: new Date(clock + 1000).toISOString(),
      item: { type: "assistant_message", text: "任务已完成" },
    });
    const done = await coordinator.onTurnAfter(
      {
        agent: { id: "ag-empty", provider: "better-paseo-antigravity" } as never,
        outcome: { kind: "completed" },
        turnId: "turn-retry-1",
      },
      h.paseo,
    );
    assert.equal(done.handled, false);
    assert.equal(h.agents.get("ag-empty")!.metadata[ERROR_RETRY_METADATA_KEY], undefined);
    assert.equal(h.notifications.length, 0);
  } finally {
    coordinator.dispose();
    await rm(indexPath, { force: true });
  }
});

test("ErrorRetryCoordinator skips retry immediately on low disk (<512MB) or unsettled high-risk tool", async () => {
  const indexPath = join(tmpdir(), `paseo-error-retry-guard-${Date.now()}-${Math.random()}.json`);
  const h = createHarness({
    agents: [
      { id: "ag-disk", title: "磁盘受限任务" },
      {
        id: "ag-risk",
        title: "外发任务",
        timeline: [
          { turnId: "t-risk", timestamp: new Date(NOW_MS - 5000).toISOString(), item: { type: "user_message", text: "通知 Nova" } },
          {
            turnId: "t-risk",
            timestamp: new Date(NOW_MS - 1000).toISOString(),
            item: { type: "tool_call", callId: "send-1", name: "send_agent_prompt", status: "running" },
          },
        ],
      },
    ],
  });

  const coordinator = new ErrorRetryCoordinator(h.notifier, {
    indexPath,
    now: () => NOW_MS,
    checkDiskFreeBytes: async (cwd) =>
      cwd?.includes("low") ? 180 * 1024 * 1024 : 5 * 1024 * 1024 * 1024,
  });
  h.agents.get("ag-disk")!.cwd = "/tmp/low-disk-workspace";

  try {
    const exit2 =
      "Antigravity CLI closed output or exited (exit code 2). Refresh the session to continue; the message was not resent.";

    const diskRes = await coordinator.onTurnAfter(
      {
        agent: { id: "ag-disk", provider: "better-paseo-antigravity" } as never,
        outcome: { kind: "failed", error: { message: exit2 } },
        turnId: "t-disk",
      },
      h.paseo,
    );
    assert.equal(diskRes.handled, true);
    assert.equal(h.sent.length, 0);
    assert.equal(h.notifications.length, 1);
    assert.equal(h.notifications[0]!.retrySummary?.disposition, "low_disk");
    assert.equal(h.notifications[0]!.retrySummary?.diskFreeBytes, 180 * 1024 * 1024);

    const riskRes = await coordinator.onTurnAfter(
      {
        agent: { id: "ag-risk", provider: "better-paseo-antigravity" } as never,
        outcome: { kind: "failed", error: { message: exit2 } },
        turnId: "t-risk",
      },
      h.paseo,
    );
    assert.equal(riskRes.handled, true);
    assert.equal(h.sent.length, 0);
    assert.equal(h.notifications.length, 2);
    assert.equal(h.notifications[1]!.retrySummary?.disposition, "side_effect_blocked");
    assert.match(h.notifications[1]!.retrySummary?.blockedTool ?? "", /send_agent_prompt/);
  } finally {
    coordinator.dispose();
    await rm(indexPath, { force: true });
  }
});

test("ErrorRetryCoordinator supports cancel, triggerNow, and quota takeover mutual exclusion", async () => {
  const indexPath = join(tmpdir(), `paseo-error-retry-ctrl-${Date.now()}-${Math.random()}.json`);
  const h = createHarness({
    agents: [{ id: "ag-1", title: "控制测试" }, { id: "ag-2", title: "立即触发测试" }],
  });
  const coordinator = new ErrorRetryCoordinator(h.notifier, {
    indexPath,
    now: () => NOW_MS,
    backoffMs: [60_000, 120_000],
    jitterMaxMs: 0,
    checkDiskFreeBytes: async () => 10 * 1024 * 1024 * 1024,
  });

  try {
    const exit2 =
      "Antigravity CLI closed output or exited (exit code 2). Refresh the session to continue; the message was not resent.";

    await coordinator.onTurnAfter(
      {
        agent: { id: "ag-1", provider: "better-paseo-antigravity" } as never,
        outcome: { kind: "failed", error: { message: exit2 } },
        turnId: "t1",
      },
      h.paseo,
    );
    const job1 = parseErrorRetryState(h.agents.get("ag-1")!.metadata[ERROR_RETRY_METADATA_KEY])!;
    const canceled = await coordinator.cancel({ agentId: "ag-1", jobId: job1.jobId }, h.paseo);
    assert.equal(canceled.canceled, true);
    assert.equal(h.agents.get("ag-1")!.metadata[ERROR_RETRY_METADATA_KEY], undefined);
    assert.ok(h.agents.get("ag-1")!.metadata[ERROR_ACK_AT_METADATA_KEY]);

    await coordinator.onTurnAfter(
      {
        agent: { id: "ag-2", provider: "better-paseo-antigravity" } as never,
        outcome: { kind: "failed", error: { message: exit2 } },
        turnId: "t2",
      },
      h.paseo,
    );
    const job2 = parseErrorRetryState(h.agents.get("ag-2")!.metadata[ERROR_RETRY_METADATA_KEY])!;
    const triggered = await coordinator.triggerNow({ agentId: "ag-2", jobId: job2.jobId }, h.paseo);
    assert.equal(triggered.triggered, true);
    assert.equal(h.sent.length, 1);

    await coordinator.onQuotaTakeover(
      { id: "ag-2", metadata: h.agents.get("ag-2")!.metadata } as never,
      h.paseo,
    );
    assert.equal(h.agents.get("ag-2")!.metadata[ERROR_RETRY_METADATA_KEY], undefined);
  } finally {
    coordinator.dispose();
    await rm(indexPath, { force: true });
  }
});

test("handoffErroredAgentToBot routes to owning Bot with retry summary, disk warning, and usage, and blocks Bot self-handoff", async () => {
  const h = createHarness({
    agents: [
      {
        id: "bot-primary",
        title: "Nova",
        cwd: "/Users/demo/.paseo/plugin-data/personal-assistants/bots/primary/workspace",
        status: "idle",
        metadata: { "personal-assistants.bot-id": "primary" },
      },
      {
        id: "bot-alpha",
        title: "Alpha",
        cwd: "/Users/demo/.paseo/plugin-data/personal-assistants/bots/alpha-uuid/workspace",
        status: "idle",
        metadata: { "personal-assistants.bot-id": "alpha-uuid" },
      },
      {
        id: "task-alpha",
        title: "Alpha 反馈看板",
        cwd: "/Users/demo/alpha",
        status: "error",
        metadata: {
          [LAST_ERROR_METADATA_KEY]: {
            turnId: "t-err",
            message: "Antigravity CLI closed output or exited (exit code 2).",
            occurredAt: new Date(NOW_MS).toISOString(),
            retrySummary: {
              disposition: "exhausted",
              category: "process_exit",
              attempts: 2,
              maxAttempts: 2,
              history: [{ attempt: 1, at: new Date(NOW_MS).toISOString(), error: "exit code 2" }],
            },
          },
        },
      },
    ],
  });

  const usageReports: NormalizedUsageReport[] = [
    {
      sourceId: "better-paseo-antigravity",
      status: "available",
      planLabel: "Google AI Ultra",
      windows: [{ id: "gemini-session", label: "Gemini 5h", usedPct: 20, remainingPct: 80, resetsAt: null }],
      balances: [],
    },
  ];

  const result = await handoffErroredAgentToBot(
    {
      agentId: "task-alpha",
      errorMessage: "Antigravity CLI closed output or exited (exit code 2).",
      note: "可以切 Claude 试试",
    },
    h.paseo,
    {
      probeUsage: async () => usageReports,
      checkDiskFreeBytes: async () => 300 * 1024 * 1024,
      now: () => NOW_MS + 5_000,
    },
  );

  assert.equal(result.ok, true);
  assert.equal(result.botName, "Alpha");
  assert.equal(result.botAgentId, "bot-alpha");
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]!.agentId, "bot-alpha");
  assert.match(h.sent[0]!.text, /执行出错切模交办/);
  assert.match(h.sent[0]!.text, /已自动重试 2\/2 次/);
  assert.match(h.sent[0]!.text, /仅剩 300 MB/);
  assert.match(h.sent[0]!.text, /可以切 Claude 试试/);
  assert.match(h.sent[0]!.text, /switch_agent_provider/);

  const hist = h.agents.get("task-alpha")!.metadata[HISTORY_METADATA_KEY] as Record<string, unknown>;
  assert.equal(hist.action, "delegated");
  assert.equal(h.agents.get("task-alpha")!.metadata[LAST_ERROR_METADATA_KEY], undefined);

  await assert.rejects(
    () =>
      handoffErroredAgentToBot(
        { agentId: "bot-primary", errorMessage: "exit code 2" },
        h.paseo,
      ),
    /Bot 会话本身不支持/,
  );
});

test("ErrorRetryCoordinator ignores Antigravity antigravity-empty on plugin and manual /compact turns while retrying genuine empty turns", async () => {
  const indexPath = join(tmpdir(), `paseo-error-retry-compact-${Date.now()}-${Math.random()}.json`);
  const emptyNotice =
    "Turn ended without returning text or tool results. Check the official CLI for errors; the message was not resent.";

  const compactClassified = classifyErrorForRetry({
    outcome: { kind: "completed" },
    provider: "better-paseo-antigravity",
    errorMessages: [],
    noticeMessages: [emptyNotice],
    hasAssistantText: false,
    hasToolResults: false,
    isCompactionTurn: true,
    nowMs: NOW_MS,
  });
  assert.equal(compactClassified.retryable, false);
  assert.equal(compactClassified.ignore, true);

  let clock = NOW_MS;
  const h = createHarness({
    now: () => clock,
    agents: [
      {
        id: "ag-plugin-compact",
        status: "idle",
        attentionReason: null,
        timeline: [
          {
            turnId: "acp:paseo-idle-compact:turn-42",
            timestamp: new Date(NOW_MS - 2_000).toISOString(),
            item: {
              type: "user_message",
              text: "/compact",
              clientMessageId: "paseo-idle-compact:turn-42",
            },
          },
          {
            turnId: "acp:paseo-idle-compact:turn-42",
            timestamp: new Date(NOW_MS - 500).toISOString(),
            item: { type: "notification", level: "warning", message: emptyNotice },
          },
        ],
      },
      {
        id: "ag-manual-compact",
        status: "idle",
        attentionReason: null,
        timeline: [
          {
            turnId: "t-manual-compact",
            timestamp: new Date(NOW_MS - 2_000).toISOString(),
            item: { type: "user_message", text: "  /COMPACT keep test notes" },
          },
          {
            turnId: null,
            timestamp: new Date(NOW_MS - 500).toISOString(),
            item: { type: "notification", level: "warning", message: emptyNotice },
          },
        ],
      },
      {
        id: "ag-prose-mention",
        status: "idle",
        attentionReason: null,
        timeline: [
          {
            turnId: "t-prose",
            timestamp: new Date(NOW_MS - 2_000).toISOString(),
            item: { type: "user_message", text: "please run /compact later after fixing tests" },
          },
          {
            turnId: "t-prose",
            timestamp: new Date(NOW_MS - 500).toISOString(),
            item: { type: "notification", level: "warning", message: emptyNotice },
          },
        ],
      },
      {
        id: "ag-other-slash",
        status: "idle",
        attentionReason: null,
        timeline: [
          {
            turnId: "t-other-slash",
            timestamp: new Date(NOW_MS - 2_000).toISOString(),
            item: { type: "user_message", text: "/compaction status" },
          },
          {
            turnId: "t-other-slash",
            timestamp: new Date(NOW_MS - 500).toISOString(),
            item: { type: "notification", level: "warning", message: emptyNotice },
          },
        ],
      },
    ],
  });

  const coordinator = new ErrorRetryCoordinator(h.notifier, {
    indexPath,
    now: () => clock,
    backoffMs: [50, 80],
    jitterMaxMs: 0,
    checkDiskFreeBytes: async () => 10 * 1024 * 1024 * 1024,
  });

  try {
    const rPlugin = await coordinator.onTurnAfter(
      {
        agent: { id: "ag-plugin-compact", provider: "better-paseo-antigravity" } as never,
        outcome: { kind: "completed" },
        turnId: "acp:paseo-idle-compact:turn-42",
      },
      h.paseo,
    );
    assert.equal(rPlugin.handled, false);
    assert.equal(h.agents.get("ag-plugin-compact")!.metadata[ERROR_RETRY_METADATA_KEY], undefined);

    const rManual = await coordinator.onTurnAfter(
      {
        agent: { id: "ag-manual-compact", provider: "better-paseo-antigravity" } as never,
        outcome: { kind: "completed" },
        turnId: "t-manual-compact",
      },
      h.paseo,
    );
    assert.equal(rManual.handled, false);
    assert.equal(h.agents.get("ag-manual-compact")!.metadata[ERROR_RETRY_METADATA_KEY], undefined);

    const rProse = await coordinator.onTurnAfter(
      {
        agent: { id: "ag-prose-mention", provider: "better-paseo-antigravity" } as never,
        outcome: { kind: "completed" },
        turnId: "t-prose",
      },
      h.paseo,
    );
    assert.equal(rProse.handled, true);
    assert.ok(parseErrorRetryState(h.agents.get("ag-prose-mention")!.metadata[ERROR_RETRY_METADATA_KEY]));

    const rOtherSlash = await coordinator.onTurnAfter(
      {
        agent: { id: "ag-other-slash", provider: "better-paseo-antigravity" } as never,
        outcome: { kind: "completed" },
        turnId: "t-other-slash",
      },
      h.paseo,
    );
    assert.equal(rOtherSlash.handled, true);
    assert.ok(parseErrorRetryState(h.agents.get("ag-other-slash")!.metadata[ERROR_RETRY_METADATA_KEY]));

    clock += 100;
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(
      h.sent.map((entry) => entry.agentId).sort(),
      ["ag-other-slash", "ag-prose-mention"],
    );
    assert.equal(h.notifications.length, 0);
  } finally {
    coordinator.dispose();
    await rm(indexPath, { force: true });
  }
});

test("ErrorRetryCoordinator preserves active retry wait across /compact and retires on genuine manual takeover even if followed by /compact", async () => {
  const indexPath = join(tmpdir(), `paseo-error-retry-obsolete-${Date.now()}-${Math.random()}.json`);
  const exit2 =
    "Antigravity CLI closed output or exited (exit code 2). Refresh the session to continue; the message was not resent.";
  const emptyNotice =
    "Turn ended without returning text or tool results. Check the official CLI for errors; the message was not resent.";

  let clock = NOW_MS;
  const h = createHarness({
    now: () => clock,
    agents: [
      {
        id: "ag-wait-compact",
        title: "等待重试期间压缩",
        lastError: exit2,
        lastUserMessageAt: new Date(NOW_MS - 30_000).toISOString(),
        timeline: [
          {
            turnId: "t1",
            timestamp: new Date(NOW_MS - 30_000).toISOString(),
            item: { type: "user_message", text: "修一下插件" },
          },
        ],
      },
      {
        id: "ag-takeover-then-compact",
        title: "人工接管后再压缩",
        lastError: exit2,
        lastUserMessageAt: new Date(NOW_MS - 30_000).toISOString(),
        timeline: [
          {
            turnId: "t1",
            timestamp: new Date(NOW_MS - 30_000).toISOString(),
            item: { type: "user_message", text: "修一下插件" },
          },
        ],
      },
    ],
  });

  const coordinator = new ErrorRetryCoordinator(h.notifier, {
    indexPath,
    now: () => clock,
    backoffMs: [120, 120],
    jitterMaxMs: 0,
    checkDiskFreeBytes: async () => 10 * 1024 * 1024 * 1024,
  });

  try {
    await coordinator.onTurnAfter(
      {
        agent: { id: "ag-wait-compact", provider: "better-paseo-antigravity" } as never,
        outcome: { kind: "failed", error: { message: exit2 } },
        turnId: "t1",
      },
      h.paseo,
    );
    const waitingJob = parseErrorRetryState(
      h.agents.get("ag-wait-compact")!.metadata[ERROR_RETRY_METADATA_KEY],
    );
    assert.ok(waitingJob);
    assert.equal(waitingJob.attempts, 0);

    const agWait = h.agents.get("ag-wait-compact")!;
    clock += 20;
    const compactIso = new Date(clock).toISOString();
    agWait.status = "running";
    agWait.activeTurn = { turnId: "acp:paseo-idle-compact:t1" };
    agWait.lastUserMessageAt = compactIso;
    agWait.timeline.push({
      turnId: "acp:paseo-idle-compact:t1",
      timestamp: compactIso,
      item: {
        type: "user_message",
        text: "/compact",
        clientMessageId: "paseo-idle-compact:t1",
      },
    });
    await coordinator.onTurnBefore(agWait as never, h.paseo);
    assert.ok(parseErrorRetryState(agWait.metadata[ERROR_RETRY_METADATA_KEY]));

    clock += 200;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(h.sent.length, 0);

    agWait.status = "idle";
    agWait.activeTurn = null;
    agWait.timeline.push({
      turnId: "acp:paseo-idle-compact:t1",
      timestamp: new Date(clock).toISOString(),
      item: { type: "notification", level: "warning", message: emptyNotice },
    });
    const afterCompact = await coordinator.onTurnAfter(
      {
        agent: { id: "ag-wait-compact", provider: "better-paseo-antigravity" } as never,
        outcome: { kind: "completed" },
        turnId: "acp:paseo-idle-compact:t1",
      },
      h.paseo,
    );
    assert.equal(afterCompact.handled, true);
    assert.equal(
      parseErrorRetryState(agWait.metadata[ERROR_RETRY_METADATA_KEY])?.jobId,
      waitingJob.jobId,
    );

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0]!.agentId, "ag-wait-compact");
    assert.equal(h.sent[0]!.messageId, buildErrorRetryMessageId(waitingJob.jobId, 1));

    clock += 5_000;
    await coordinator.onTurnAfter(
      {
        agent: { id: "ag-wait-compact", provider: "better-paseo-antigravity" } as never,
        outcome: { kind: "failed", error: { message: exit2 } },
        turnId: "turn-retry-1",
      },
      h.paseo,
    );
    const secondWait = parseErrorRetryState(agWait.metadata[ERROR_RETRY_METADATA_KEY]);
    assert.equal(secondWait?.attempts, 1);
    clock += 20;
    const manualCompactIso = new Date(clock).toISOString();
    agWait.lastUserMessageAt = manualCompactIso;
    agWait.timeline.push({
      turnId: "t-manual-between-retries",
      timestamp: manualCompactIso,
      item: { type: "user_message", text: "/compact keep error context" },
    });
    await coordinator.onTurnBefore(agWait as never, h.paseo);
    assert.equal(
      parseErrorRetryState(agWait.metadata[ERROR_RETRY_METADATA_KEY])?.attempts,
      1,
    );

    await coordinator.onTurnAfter(
      {
        agent: { id: "ag-takeover-then-compact", provider: "better-paseo-antigravity" } as never,
        outcome: { kind: "failed", error: { message: exit2 } },
        turnId: "t1",
      },
      h.paseo,
    );
    const agTakeover = h.agents.get("ag-takeover-then-compact")!;
    assert.ok(parseErrorRetryState(agTakeover.metadata[ERROR_RETRY_METADATA_KEY]));
    const humanAt = new Date(clock + 10_000).toISOString();
    const laterCompactAt = new Date(clock + 20_000).toISOString();
    agTakeover.lastUserMessageAt = laterCompactAt;
    agTakeover.timeline.push(
      {
        turnId: "t-human",
        timestamp: humanAt,
        item: { type: "user_message", text: "不用重试了，我自己改" },
      },
      {
        turnId: "t-compact-2",
        timestamp: laterCompactAt,
        item: { type: "user_message", text: "/compact" },
      },
    );
    await coordinator.onTurnBefore(agTakeover as never, h.paseo);
    assert.equal(agTakeover.metadata[ERROR_RETRY_METADATA_KEY], undefined);
  } finally {
    coordinator.dispose();
    await rm(indexPath, { force: true });
  }
});

test("full agent.turn.after hook pipeline ignores Antigravity /compact antigravity-empty while keeping pending card open", async () => {
  const prevHome = process.env.PASEO_HOME;
  const tempHome = await mkdtemp(join(tmpdir(), "paseo-ask-inbox-hook-"));
  process.env.PASEO_HOME = tempHome;

  const emptyNotice =
    "Turn ended without returning text or tool results. Check the official CLI for errors; the message was not resent.";
  const notificationsSent: unknown[] = [];
  const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<void>>();
  const server = {
    handle() {},
    addHook(name: string, handler: (payload: unknown, ctx: unknown) => Promise<void>) {
      hooks.set(name, handler);
      return () => {};
    },
    notifications: {
      async send(payload: unknown) {
        notificationsSent.push(payload);
      },
    },
  };

  const h = createHarness({
    agents: [
      {
        id: "ag-e2e-compact",
        title: "Nova",
        status: "idle",
        attentionReason: null,
        lastUserMessageAt: new Date(NOW_MS).toISOString(),
        metadata: {
          [PENDING_CARD_METADATA_KEY]: {
            cardId: "ask-e2e-1",
            createdAt: new Date(NOW_MS - 60_000).toISOString(),
            summary: "Pending decision",
            questions: [
              {
                id: "q-1",
                number: 1,
                title: "Proceed?",
                options: [{ letter: "A", label: "Yes", recommended: true }],
                multiSelect: false,
                allowCustom: true,
              },
            ],
            status: "pending",
            published: true,
            inlineId: "ask-e2e-1",
            anchorSeq: 1,
          },
        },
        timeline: [
          {
            turnId: "t-ask",
            timestamp: new Date(NOW_MS - 60_000).toISOString(),
            item: { type: "assistant_message", text: "请选择。\n\n❓ 待你回复\n确认继续。" },
          },
          {
            turnId: "acp:paseo-idle-compact:t-ask",
            timestamp: new Date(NOW_MS).toISOString(),
            item: {
              type: "user_message",
              text: "/compact",
              clientMessageId: "paseo-idle-compact:t-ask",
            },
          },
          {
            turnId: "acp:paseo-idle-compact:t-ask",
            timestamp: new Date(NOW_MS + 200).toISOString(),
            item: { type: "notification", level: "warning", message: emptyNotice },
          },
        ],
      },
    ],
  });

  const cleanup = contribute(server as never);
  try {
    const turnAfter = hooks.get("agent.turn.after");
    assert.ok(turnAfter);
    const agent = h.agents.get("ag-e2e-compact")!;
    await turnAfter(
      {
        agent,
        turnId: "acp:paseo-idle-compact:t-ask",
        outcome: { kind: "completed" },
      },
      { paseo: h.paseo },
    );

    assert.ok(agent.metadata[PENDING_CARD_METADATA_KEY]);
    assert.equal(agent.metadata[ERROR_RETRY_METADATA_KEY], undefined);
    assert.equal(agent.metadata[LAST_ERROR_METADATA_KEY], undefined);
    assert.equal(notificationsSent.length, 0);
    assert.equal(h.sent.length, 0);
  } finally {
    cleanup();
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("detectUnsettledHighRiskTool identifies Paseo 0.20.3 wrapped call_mcp_tool via structured mcp identity", () => {
  const result = detectUnsettledHighRiskTool(
    [
      {
        turnId: "t-mcp-1",
        item: {
          type: "tool_call",
          callId: "c-1",
          name: "call_mcp_tool",
          status: "running",
          mcp: { server: "paseo", tool: "send_agent_prompt" },
        },
      },
    ],
    "t-mcp-1",
  );
  assert.deepEqual(result, { blocked: true, toolLabel: "paseo.send_agent_prompt" });
});

test("idle runtime close on a persisted session keeps error-retry waiting and dispatches on schedule", async () => {
  let now = NOW_MS;
  const h = createHarness({
    now: () => now,
    agents: [
      {
        id: "ag-persisted-retry",
        status: "error",
        persistence: { sessionId: "persisted-retry-1" },
        lastError: "503 Service Unavailable",
      },
    ],
  });
  const tmpDir = await mkdtemp(join(tmpdir(), "ask-inbox-error-retry-close-"));
  const coordinator = new ErrorRetryCoordinator(h.notifier, {
    indexPath: join(tmpDir, "error-retry-index.json"),
    now: () => now,
    backoffMs: [30_000, 60_000, 120_000],
    jitterMaxMs: 0,
    diskFreeBytes: async () => 50 * 1024 * 1024 * 1024,
  });
  try {
    const agent = h.agents.get("ag-persisted-retry")!;
    const handled = await coordinator.onTurnAfter(
      {
        agent: agent as never,
        turnId: "t-err-1",
        outcome: { kind: "failed", error: { message: "503 Service Unavailable" } },
      },
      h.paseo,
    );
    assert.equal(handled.handled, true);
    assert.equal(coordinator.snapshot().entries.length, 1);

    agent.status = "closed";
    await coordinator.onAgentEnded(agent as never, h.paseo);
    assert.equal(coordinator.snapshot().entries.length, 1);

    const job = coordinator.snapshot().entries[0]!.state;
    const triggered = await coordinator.triggerNow({ agentId: agent.id, jobId: job.jobId }, h.paseo);
    assert.equal(triggered.triggered, true);
    assert.equal(h.sent.length, 1);
  } finally {
    coordinator.dispose();
    await rm(tmpDir, { recursive: true, force: true });
  }
});
