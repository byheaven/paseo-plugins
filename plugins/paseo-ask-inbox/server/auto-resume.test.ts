import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ERROR_ACK_AT_METADATA_KEY, LAST_ERROR_METADATA_KEY } from "../shared/ask-card.ts";
import {
  AUTO_RESUME_DELEGATE_TIMEOUT_MS,
  AUTO_RESUME_MAX_ATTEMPTS,
  AUTO_RESUME_METADATA_KEY,
  AUTO_RESUME_WAIT_THRESHOLD_MS,
  checkAgentEligibility,
  computeDueAtMs,
  detectRateLimitStop,
  evaluateUsageReadiness,
  formatBadgeLabel,
  formatUsageSummaryLines,
  parseAutoResumeState,
  parseResetInstant,
  selectApplicableWindows,
  shouldWaitForReset,
  type NormalizedUsageReport,
} from "../shared/auto-resume.ts";
import { AutoResumeCoordinator, type BotHandoffParams } from "./auto-resume.ts";
import { unacknowledgedError } from "../shared/error-occurrence.ts";
import { liveDelegation } from "./resume-lifecycle.ts";
import type { AskNotifier } from "./notifier.ts";

const NOW_MS = Date.parse("2026-12-07T08:00:00.000Z");

const AGY_5H_EXHAUSTED_REPORT: NormalizedUsageReport = {
  sourceId: "better-paseo-antigravity",
  status: "available",
  planLabel: null,
  windows: [
    {
      id: "gemini-weekly",
      label: "Gemini · Weekly",
      usedPct: 15,
      remainingPct: 85,
      resetsAt: "2026-12-13T00:30:07Z",
      durationSeconds: 7 * 86_400,
    },
    {
      id: "gemini-5h",
      label: "Gemini · 5h",
      usedPct: 100,
      remainingPct: 0,
      resetsAt: "2026-12-07T10:30:04Z",
      durationSeconds: 5 * 3_600,
    },
    {
      id: "3p-weekly",
      label: "Claude and GPT · Weekly",
      usedPct: 64,
      remainingPct: 36,
      resetsAt: "2026-12-11T07:37:29Z",
      durationSeconds: 7 * 86_400,
    },
    {
      id: "3p-5h",
      label: "Claude and GPT · 5h",
      usedPct: 0,
      remainingPct: 100,
      resetsAt: null,
      durationSeconds: 5 * 3_600,
    },
  ],
  balances: [],
};

const AGY_3P_WEEKLY_EXHAUSTED_REPORT: NormalizedUsageReport = {
  sourceId: "better-paseo-antigravity",
  status: "available",
  planLabel: null,
  windows: [
    {
      id: "gemini-weekly",
      label: "Gemini · Weekly",
      usedPct: 20,
      remainingPct: 80,
      resetsAt: "2026-12-13T08:00:00Z",
      durationSeconds: 7 * 86_400,
    },
    {
      id: "gemini-5h",
      label: "Gemini · 5h",
      usedPct: 10,
      remainingPct: 90,
      resetsAt: "2026-12-07T12:00:00Z",
      durationSeconds: 5 * 3_600,
    },
    {
      id: "3p-weekly",
      label: "Claude and GPT · Weekly",
      usedPct: 100,
      remainingPct: 0,
      resetsAt: "2026-12-11T07:37:29Z",
      durationSeconds: 7 * 86_400,
    },
    {
      id: "3p-5h",
      label: "Claude and GPT · 5h",
      usedPct: 0,
      remainingPct: 100,
      resetsAt: null,
      durationSeconds: 5 * 3_600,
    },
  ],
  balances: [],
};

const CLAUDE_5H_EXHAUSTED_REPORT: NormalizedUsageReport = {
  sourceId: "claude",
  status: "available",
  planLabel: "Max",
  windows: [
    {
      id: "five_hour",
      label: "Session",
      usedPct: 100,
      remainingPct: 0,
      resetsAt: "2026-12-07T12:49:59Z",
      durationSeconds: 5 * 3_600,
    },
    {
      id: "weekly",
      label: "Weekly",
      usedPct: 17,
      remainingPct: 83,
      resetsAt: "2026-12-13T20:59:59Z",
      durationSeconds: 7 * 86_400,
    },
  ],
  balances: [],
};

const CODEX_PROLITE_REPORT: NormalizedUsageReport = {
  sourceId: "codex",
  status: "available",
  planLabel: "prolite",
  windows: [
    {
      id: "weekly",
      label: "Weekly",
      usedPct: 21,
      remainingPct: 79,
      resetsAt: "2026-12-14T04:09:08Z",
      durationSeconds: 7 * 86_400,
    },
  ],
  balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
};

const CODEX_FREE_CREDITS_REPORT: NormalizedUsageReport = {
  sourceId: "codex",
  status: "available",
  planLabel: "free",
  windows: [
    {
      id: "2592000s",
      label: "30-day",
      usedPct: 1,
      remainingPct: 99,
      resetsAt: "2027-01-06T05:51:28Z",
      durationSeconds: 2_592_000,
    },
  ],
  balances: [{ id: "credits", label: "Credits", remaining: 35410.8162485, unit: "credits" }],
};

test("dynamically blocks free or paid-credits Codex accounts without any hardcoded host ID", () => {
  const byFreeCredits = evaluateUsageReadiness({
    provider: "codex",
    model: "gpt-6-luna",
    reports: [CODEX_FREE_CREDITS_REPORT],
    nowMs: NOW_MS,
  });
  assert.equal(byFreeCredits.status, "blocked");

  const creditsOnlyReport: NormalizedUsageReport = {
    sourceId: "codex",
    status: "available",
    planLabel: "plus",
    windows: [
      {
        id: "weekly",
        label: "Weekly",
        usedPct: 50,
        remainingPct: 50,
        resetsAt: "2026-12-14T00:00:00Z",
        durationSeconds: 7 * 86_400,
      },
    ],
    balances: [{ id: "credits", label: "Credits", remaining: 12.5, unit: "credits" }],
  };
  const byPositiveCredits = evaluateUsageReadiness({
    provider: "codex",
    model: "gpt-6.2-astra",
    reports: [creditsOnlyReport],
    nowMs: NOW_MS,
  });
  assert.equal(byPositiveCredits.status, "blocked");

  const proliteReady = evaluateUsageReadiness({
    provider: "codex",
    model: "gpt-6.2-astra",
    reports: [CODEX_PROLITE_REPORT],
    nowMs: NOW_MS,
  });
  assert.equal(proliteReady.status, "ready");
});

test("excludes Nova/Alpha Bots, background workspaces, subagents, and user-waiting sessions", () => {
  assert.deepEqual(
    checkAgentEligibility({
      agent: {
        provider: "better-paseo-antigravity",
        cwd: "/Users/demo/.paseo/plugin-data/personal-assistants/bots/primary/workspace",
        metadata: { "personal-assistants.bot-id": "primary" },
      },
      workspaceBackground: true,
    }),
    { eligible: false, reason: "bot" },
  );

  assert.deepEqual(
    checkAgentEligibility({
      agent: {
        provider: "better-paseo-antigravity",
        cwd: "/Users/demo/notes",
        background: false,
      },
      workspaceBackground: true,
    }),
    { eligible: false, reason: "background" },
  );

  assert.deepEqual(
    checkAgentEligibility({
      agent: {
        provider: "claude",
        cwd: "/Users/demo/alpha",
        parentAgentId: "parent-1",
      },
      workspaceBackground: false,
    }),
    { eligible: false, reason: "subagent" },
  );

  assert.deepEqual(
    checkAgentEligibility({
      agent: {
        provider: "claude",
        cwd: "/Users/demo/alpha",
        pendingPermissions: [{ id: "perm-1" }],
      },
      workspaceBackground: false,
    }),
    { eligible: false, reason: "pending_user" },
  );

  assert.deepEqual(
    checkAgentEligibility({
      agent: {
        provider: "better-paseo-antigravity",
        cwd: "/Users/demo/notes",
      },
      workspaceBackground: false,
    }),
    { eligible: true },
  );
});

test("distinguishes <5h wait threshold vs >=5h bot handoff", () => {
  assert.equal(shouldWaitForReset(NOW_MS + AUTO_RESUME_WAIT_THRESHOLD_MS - 60_000, NOW_MS), true);
  assert.equal(shouldWaitForReset(NOW_MS + AUTO_RESUME_WAIT_THRESHOLD_MS, NOW_MS), false);
  assert.equal(shouldWaitForReset(NOW_MS + 6 * 3_600_000, NOW_MS), false);
  assert.equal(shouldWaitForReset(null, NOW_MS), false);
});

test("maps better-paseo-antigravity four windows accurately by Gemini vs 3P model pool", () => {
  const geminiWindows = selectApplicableWindows(
    "better-paseo-antigravity",
    "gemini-4-neon",
    AGY_5H_EXHAUSTED_REPORT.windows,
  );
  assert.deepEqual(
    geminiWindows.map((w) => w.id),
    ["gemini-weekly", "gemini-5h"],
  );

  const geminiReadiness = evaluateUsageReadiness({
    provider: "better-paseo-antigravity",
    model: "gemini-4-neon",
    reports: [AGY_5H_EXHAUSTED_REPORT],
    nowMs: NOW_MS,
  });
  assert.equal(geminiReadiness.status, "exhausted");
  if (geminiReadiness.status === "exhausted") {
    assert.equal(geminiReadiness.windowId, "gemini-5h");
    assert.equal(geminiReadiness.resetsAtMs, Date.parse("2026-12-07T10:30:04Z"));
  }

  const partnerReadiness = evaluateUsageReadiness({
    provider: "better-paseo-antigravity",
    model: "claude-opus-5-5",
    reports: [AGY_5H_EXHAUSTED_REPORT],
    nowMs: NOW_MS,
  });
  assert.equal(partnerReadiness.status, "ready");
});

test("detects real renewable limits across providers while rejecting billing, context overflow, and quoted prose", () => {
  const agyStop = detectRateLimitStop({
    outcome: {
      kind: "failed",
      error: {
        code: "RESOURCE_EXHAUSTED",
        message: "You have exhausted your capacity on this model. Your quota will reset after 2h15m30s.",
      },
    },
    errorMessages: [],
    closingAssistantText: "",
    nowMs: NOW_MS,
  });
  assert.ok(agyStop);
  assert.equal(agyStop.structured, true);
  assert.equal(agyStop.transient, false);
  assert.equal(agyStop.resetAtMs, NOW_MS + (2 * 3600 + 15 * 60 + 30) * 1000);

  const claudeSoftStop = detectRateLimitStop({
    outcome: { kind: "completed" },
    errorMessages: [],
    closingAssistantText: "You've hit your limit · resets 5pm (UTC)",
    nowMs: NOW_MS,
  });
  assert.ok(claudeSoftStop);
  assert.equal(claudeSoftStop.structured, false);
  assert.equal(claudeSoftStop.resetAtMs, Date.parse("2026-12-07T17:00:00.000Z"));

  assert.equal(
    detectRateLimitStop({
      outcome: { kind: "completed" },
      errorMessages: [],
      closingAssistantText: "The error log contained:\n```\nYou've hit your usage limit\n```",
      nowMs: NOW_MS,
    }),
    null,
  );

  assert.equal(
    detectRateLimitStop({
      outcome: {
        kind: "failed",
        error: { code: "context_length_exceeded", message: "prompt is too long: rate_limit" },
      },
      errorMessages: [],
      closingAssistantText: "",
      nowMs: NOW_MS,
    }),
    null,
  );

  assert.equal(
    detectRateLimitStop({
      outcome: {
        kind: "failed",
        error: { code: "insufficient_quota", message: "Credit balance is too low" },
      },
      errorMessages: [],
      closingAssistantText: "",
      nowMs: NOW_MS,
    }),
    null,
  );
});

test("parses reset instants, formats usage summary lines, and formats sidebar badges", () => {
  const iso = parseResetInstant("Quota resets at 2026-12-07T11:00:00Z", NOW_MS);
  assert.equal(iso, Date.parse("2026-12-07T11:00:00Z"));
  assert.equal(parseResetInstant("Quota resets at 2027-01-01T00:00:00Z", NOW_MS), null);

  const due = computeDueAtMs({
    resetAtMs: iso,
    transient: false,
    attempts: 0,
    verifyChecks: 0,
    verifying: false,
    agentId: "agent-abc",
    nowMs: NOW_MS,
  });
  assert.ok(due >= iso! + 120_000);
  assert.ok(due < iso! + 150_000);
  assert.equal(AUTO_RESUME_MAX_ATTEMPTS, 3);

  const lines = formatUsageSummaryLines([AGY_3P_WEEKLY_EXHAUSTED_REPORT, CODEX_FREE_CREDITS_REPORT]);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /better-paseo-antigravity/);
  assert.match(lines[1]!, /balances: Credits=35410/);

  const waitLabel = formatBadgeLabel(
    {
      jobId: "j1",
      mode: "wait",
      provider: "claude",
      model: "claude-opus-5-5",
      windowId: "five_hour",
      windowLabel: "Session",
      reasonMessage: "limit",
      stoppedAt: new Date(NOW_MS).toISOString(),
      dueAt: new Date(NOW_MS + 90 * 60_000).toISOString(),
      resetAt: null,
      baseline: null,
      attempts: 0,
      maxAttempts: 3,
      verifyChecks: 0,
      lastSentAt: null,
      status: "waiting",
      statusNote: null,
      delegatedBot: null,
    },
    NOW_MS,
  );
  assert.equal(waitLabel, "等重置 1h30m");

  const delegatedLabel = formatBadgeLabel(
    {
      jobId: "j2",
      mode: "delegated",
      provider: "better-paseo-antigravity",
      model: "claude-opus-5-5",
      windowId: "3p-weekly",
      windowLabel: "Claude and GPT · Weekly",
      reasonMessage: "limit",
      stoppedAt: new Date(NOW_MS).toISOString(),
      dueAt: new Date(NOW_MS + AUTO_RESUME_DELEGATE_TIMEOUT_MS).toISOString(),
      resetAt: null,
      baseline: null,
      attempts: 0,
      maxAttempts: 3,
      verifyChecks: 0,
      lastSentAt: new Date(NOW_MS).toISOString(),
      status: "waiting",
      statusNote: null,
      delegatedBot: "Alpha",
    },
    NOW_MS,
  );
  assert.equal(delegatedLabel, "已交 Alpha 切模");
});

function createHarness(options: {
  agent: Record<string, unknown>;
  workspaceBackground?: boolean;
  reports: NormalizedUsageReport[];
  beforeProbe?: () => Promise<void>;
  botName?: string;
  nowMs?: number;
}) {
  let clock = options.nowMs ?? NOW_MS;
  let currentReports = options.reports;
  const agentState: Record<string, unknown> = {
    id: "agent-1",
    title: "Workflow Task",
    provider: "better-paseo-antigravity",
    model: "gemini-4-neon",
    currentModeId: "full-access",
    cwd: "/Users/demo/notes",
    workspaceId: "wks-1",
    status: "idle",
    archivedAt: null,
    lastUserMessageAt: "2026-12-07T07:55:00.000Z",
    pendingPermissions: [],
    labels: {},
    metadata: {},
    ...options.agent,
  };
  const agents = new Map([[agentState.id as string, agentState]]);
  const sent: Array<{ text: string; opts: unknown }> = [];
  const handoffs: BotHandoffParams[] = [];
  const failedNotifications: Array<{ agentId: string; message: string }> = [];
  const timelineEntries: unknown[] = [];

  const notifier = {
    async onTurnFailed(agent: { id: string }, _turnId: string | null, message: string) {
      failedNotifications.push({ agentId: agent.id, message });
      (agentState.metadata as Record<string, unknown>)[LAST_ERROR_METADATA_KEY] = {
        turnId: null,
        message,
        occurredAt: new Date(clock).toISOString(),
      };
    },
  } as unknown as AskNotifier;

  const paseo = {
    hosts: {
      async list() {
        return { self: { serverId: "srv_host_a" }, hosts: [] };
      },
    },
    workspaces: {
      ref() {
        return {
          async refresh() {
            return { background: options.workspaceBackground ?? false };
          },
        };
      },
    },
    agents: {
      async list() {
        return { entries: [...agents.values()].map(agent => ({ agent })), pageInfo: { hasMore: false } };
      },
      ref(id: string) {
        const target = agents.get(id);
        return {
          async refresh() {
            return target ? { agent: target } : null;
          },
          async setMetadata(patch: Record<string, unknown>) {
            const meta = (target!.metadata as Record<string, unknown>) ?? {};
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete meta[k];
              else meta[k] = v;
            }
            target!.metadata = meta;
          },
          async send(text: string, opts?: unknown) {
            sent.push({ text, opts });
          },
          timeline: {
            async refetch() {
              return { entries: timelineEntries, agent: agentState };
            },
          },
        };
      },
    },
  };

  const indexPath = join(tmpdir(), `ask-inbox-test-${Math.random().toString(36).slice(2)}.json`);
  const coordinator = new AutoResumeCoordinator(notifier, {
    indexPath,
    now: () => clock,
    probeUsage: async () => {
      await options.beforeProbe?.();
      return currentReports;
    },
    handoffToBot: async (_paseo, params) => {
      handoffs.push(params);
      return { botName: options.botName ?? "Nova", botAgentId: "bot-agent-1" };
    },
  });

  return {
    coordinator,
    indexPath,
    agents,
    paseo: paseo as never,
    agentState,
    sent,
    handoffs,
    failedNotifications,
    timelineEntries,
    setClock(ms: number) {
      clock = ms;
    },
    setReports(next: NormalizedUsageReport[]) {
      currentReports = next;
    },
    async cleanup() {
      await rm(indexPath, { force: true });
    },
  };
}

test("coordinator waits when reset < 5h, verifies headroom, and clears on completion or human reply", async () => {
  const h = createHarness({
    agent: {},
    reports: [AGY_5H_EXHAUSTED_REPORT],
  });
  const snapshots: number[] = [];
  const unsubscribe = h.coordinator.subscribe((snap) => snapshots.push(snap.entries.length));

  try {
    const turn = await h.coordinator.onTurnAfter(
      {
        agent: h.agentState as never,
        turnId: "t-1",
        outcome: {
          kind: "failed",
          error: {
            code: "RESOURCE_EXHAUSTED",
            message: "You have exhausted your capacity on this model.",
          },
        },
      },
      h.paseo,
    );
    assert.equal(turn.handled, true);
    assert.equal(h.handoffs.length, 0);
    assert.equal(h.failedNotifications.length, 0);
    assert.equal(h.coordinator.snapshot().entries.length, 1);

    const scheduled = parseAutoResumeState(
      (h.agentState.metadata as Record<string, unknown>)[AUTO_RESUME_METADATA_KEY],
    );
    assert.ok(scheduled);
    assert.equal(scheduled.mode, "wait");
    assert.equal(scheduled.windowId, "gemini-5h");

    h.setClock(Date.parse(scheduled.dueAt) + 5_000);
    await h.coordinator.tick(h.paseo);
    assert.equal(h.sent.length, 0);

    h.setReports([
      {
        ...AGY_5H_EXHAUSTED_REPORT,
        windows: AGY_5H_EXHAUSTED_REPORT.windows.map((w) =>
          w.id === "gemini-5h" ? { ...w, usedPct: 0, remainingPct: 100 } : w,
        ),
      },
    ]);
    const rescheduled = parseAutoResumeState(
      (h.agentState.metadata as Record<string, unknown>)[AUTO_RESUME_METADATA_KEY],
    )!;
    h.setClock(Date.parse(rescheduled.dueAt) + 5_000);
    await h.coordinator.tick(h.paseo);
    assert.equal(h.sent.length, 1);

    const completed = await h.coordinator.onTurnAfter(
      {
        agent: h.agentState as never,
        turnId: "t-2",
        outcome: { kind: "completed" },
      },
      h.paseo,
    );
    assert.equal(completed.handled, false);
    assert.equal((h.agentState.metadata as Record<string, unknown>)[AUTO_RESUME_METADATA_KEY], undefined);
    assert.equal(h.coordinator.snapshot().entries.length, 0);
    assert.ok(snapshots.includes(1));
    assert.equal(snapshots[snapshots.length - 1], 0);
  } finally {
    unsubscribe();
    await h.cleanup();
  }

  const cancelH = createHarness({
    agent: {
      lastUserMessageAt: "2026-12-07T08:10:00.000Z",
      metadata: {
        [AUTO_RESUME_METADATA_KEY]: {
          jobId: "j-human",
          mode: "wait",
          provider: "better-paseo-antigravity",
          model: "gemini-4-neon",
          windowId: "gemini-5h",
          windowLabel: "Gemini · 5h",
          reasonMessage: "Quota exceeded",
          stoppedAt: "2026-12-07T08:00:00.000Z",
          dueAt: "2026-12-07T10:35:00.000Z",
          resetAt: "2026-12-07T10:30:00.000Z",
          baseline: "2026-12-07T07:55:00.000Z",
          attempts: 0,
          maxAttempts: 3,
          verifyChecks: 0,
          lastSentAt: null,
          status: "waiting",
          statusNote: null,
          delegatedBot: null,
        },
      },
    },
    reports: [AGY_5H_EXHAUSTED_REPORT],
  });
  try {
    await cancelH.coordinator.onTurnBefore(cancelH.agentState as never, cancelH.paseo);
    const meta = cancelH.agentState.metadata as Record<string, unknown>;
    assert.equal(meta[AUTO_RESUME_METADATA_KEY], undefined);
    assert.equal(typeof meta[ERROR_ACK_AT_METADATA_KEY], "string");
  } finally {
    await cancelH.cleanup();
  }
});

test("coordinator hands off >=5h limit to owning Bot with deduplication, clears on provider switch, and surfaces error on timeout", async () => {
  const h = createHarness({
    agent: {
      provider: "better-paseo-antigravity",
      model: "claude-opus-5-5",
      cwd: "/Users/demo/alpha",
      labels: { "paseo.parent-agent-id": "alpha-bot-id" },
    },
    reports: [AGY_3P_WEEKLY_EXHAUSTED_REPORT, CODEX_PROLITE_REPORT],
    botName: "Alpha",
  });
  try {
    const turn = await h.coordinator.onTurnAfter(
      {
        agent: h.agentState as never,
        turnId: "t-weekly",
        outcome: {
          kind: "failed",
          error: {
            code: "RESOURCE_EXHAUSTED",
            message: "Third-party quota reached.",
          },
        },
      },
      h.paseo,
    );
    assert.equal(turn.handled, true);
    assert.equal(h.handoffs.length, 1);
    assert.equal(h.handoffs[0]!.parentAgentId, "alpha-bot-id");
    assert.equal(h.handoffs[0]!.usageSummaryLines.length, 2);

    const state = parseAutoResumeState(
      (h.agentState.metadata as Record<string, unknown>)[AUTO_RESUME_METADATA_KEY],
    );
    assert.ok(state);
    assert.equal(state.mode, "delegated");
    assert.equal(state.delegatedBot, "Alpha");

    const dup = await h.coordinator.onTurnAfter(
      {
        agent: h.agentState as never,
        turnId: "t-weekly-dup",
        outcome: {
          kind: "failed",
          error: { code: "RESOURCE_EXHAUSTED", message: "Third-party quota reached." },
        },
      },
      h.paseo,
    );
    assert.equal(dup.handled, true);
    assert.equal(h.handoffs.length, 1);

    h.agentState.provider = "claude";
    await h.coordinator.onTurnBefore(h.agentState as never, h.paseo);
    assert.equal((h.agentState.metadata as Record<string, unknown>)[AUTO_RESUME_METADATA_KEY], undefined);
    assert.equal(h.coordinator.snapshot().entries.length, 0);
  } finally {
    await h.cleanup();
  }

  const timeoutH = createHarness({
    agent: {
      provider: "better-paseo-antigravity",
      model: "claude-opus-5-5",
    },
    reports: [AGY_3P_WEEKLY_EXHAUSTED_REPORT],
    botName: "Nova",
  });
  try {
    await timeoutH.coordinator.onTurnAfter(
      {
        agent: timeoutH.agentState as never,
        turnId: "t-timeout",
        outcome: {
          kind: "failed",
          error: { code: "RESOURCE_EXHAUSTED", message: "Third-party quota reached." },
        },
      },
      timeoutH.paseo,
    );
    timeoutH.setClock(NOW_MS + AUTO_RESUME_DELEGATE_TIMEOUT_MS + 5_000);
    await timeoutH.coordinator.tick(timeoutH.paseo);
    assert.equal((timeoutH.agentState.metadata as Record<string, unknown>)[AUTO_RESUME_METADATA_KEY], undefined);
    assert.equal(timeoutH.failedNotifications.length, 1);
    assert.match(timeoutH.failedNotifications[0]!.message, /Nova/);
  } finally {
    await timeoutH.cleanup();
  }
});

test("coordinator refuses Nova Bot and paid-credits Codex and surfaces bounded gave-up alert after 3 attempts", async () => {
  const botHarness = createHarness({
    agent: {
      cwd: "/Users/demo/.paseo/plugin-data/personal-assistants/bots/primary/workspace",
      metadata: { "personal-assistants.bot-id": "primary" },
    },
    workspaceBackground: true,
    reports: [AGY_5H_EXHAUSTED_REPORT],
  });
  try {
    const botRes = await botHarness.coordinator.onTurnAfter(
      {
        agent: botHarness.agentState as never,
        turnId: "t-bot",
        outcome: { kind: "failed", error: { code: "RESOURCE_EXHAUSTED", message: "Quota exceeded" } },
      },
      botHarness.paseo,
    );
    assert.equal(botRes.handled, false);
    assert.equal(botHarness.handoffs.length, 0);
  } finally {
    await botHarness.cleanup();
  }

  const paidCodex = createHarness({
    agent: { provider: "codex", model: "gpt-6-luna" },
    reports: [CODEX_FREE_CREDITS_REPORT],
  });
  try {
    const codexRes = await paidCodex.coordinator.onTurnAfter(
      {
        agent: paidCodex.agentState as never,
        turnId: "t-codex",
        outcome: {
          kind: "failed",
          error: { code: "usage_limit_reached", message: "The usage limit has been reached" },
        },
      },
      paidCodex.paseo,
    );
    assert.equal(codexRes.handled, false);
    assert.equal(paidCodex.sent.length, 0);
    assert.equal(paidCodex.handoffs.length, 0);
  } finally {
    await paidCodex.cleanup();
  }

  const bounded = createHarness({
    agent: {
      metadata: {
        [AUTO_RESUME_METADATA_KEY]: {
          jobId: "job-1",
          mode: "wait",
          provider: "better-paseo-antigravity",
          model: "gemini-4-neon",
          windowId: "gemini-5h",
          windowLabel: "Gemini · 5h",
          reasonMessage: "Quota exceeded",
          stoppedAt: new Date(NOW_MS - 10 * 60_000).toISOString(),
          dueAt: new Date(NOW_MS - 5 * 60_000).toISOString(),
          resetAt: null,
          baseline: "2026-12-07T07:55:00.000Z",
          attempts: 3,
          maxAttempts: 3,
          verifyChecks: 0,
          lastSentAt: new Date(NOW_MS - 2 * 60_000).toISOString(),
          status: "resuming",
          statusNote: null,
          delegatedBot: null,
        },
      },
    },
    reports: [AGY_5H_EXHAUSTED_REPORT],
  });
  try {
    const gaveUp = await bounded.coordinator.onTurnAfter(
      {
        agent: bounded.agentState as never,
        turnId: "t-cap",
        outcome: { kind: "failed", error: { code: "RESOURCE_EXHAUSTED", message: "Quota exceeded again" } },
      },
      bounded.paseo,
    );
    assert.equal(gaveUp.handled, true);
    assert.equal((bounded.agentState.metadata as Record<string, unknown>)[AUTO_RESUME_METADATA_KEY], undefined);
    assert.equal(bounded.failedNotifications.length, 1);
    assert.match(bounded.failedNotifications[0]!.message, /3 次上限/);
  } finally {
    await bounded.cleanup();
  }
});

test("recover backfills unacknowledged pre-existing rate-limit errors while skipping acknowledged ones", async () => {
  const unackAgent: Record<string, unknown> = {
    id: "agent-unack",
    title: "Pre-existing Claude Limit",
    provider: "claude",
    model: "claude-opus-5-5",
    cwd: "/Users/demo/alpha",
    workspaceId: "wks-1",
    status: "error",
    archivedAt: null,
    updatedAt: "2026-12-07T07:50:00.000Z",
    lastUserMessageAt: null,
    lastError: "You've hit your 5-hour limit · resets 4:50am (America/Los_Angeles)",
    pendingPermissions: [],
    labels: {},
    metadata: {},
  };
  const ackedAgent: Record<string, unknown> = {
    ...unackAgent,
    id: "agent-acked",
    title: "Acknowledged Claude Limit",
    updatedAt: "2026-12-07T07:58:00.000Z",
    metadata: { [ERROR_ACK_AT_METADATA_KEY]: "2026-12-07T07:55:00.000Z" },
  };
  const agentsMap = new Map<string, Record<string, unknown>>([
    ["agent-unack", unackAgent],
    ["agent-acked", ackedAgent],
  ]);
  const indexPath = join(tmpdir(), `ask-inbox-recover-${Math.random().toString(36).slice(2)}.json`);
  const notifier = {
    async onTurnFailed() {},
  } as unknown as AskNotifier;
  const paseo = {
    hosts: { async list() { return { self: { serverId: "srv_host_a" }, hosts: [] }; } },
    workspaces: { ref() { return { async refresh() { return { background: false }; } }; } },
    agents: {
      async list() {
        return {
          entries: Array.from(agentsMap.values()).map((agent) => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
      ref(id: string) {
        const target = agentsMap.get(id)!;
        return {
          async refresh() { return { agent: target }; },
          async setMetadata(patch: Record<string, unknown>) {
            const meta = (target.metadata as Record<string, unknown>) ?? {};
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete meta[k];
              else meta[k] = v;
            }
            target.metadata = meta;
          },
          timeline: { async refetch() { return { entries: [], agent: target }; } },
        };
      },
    },
  };
  const coordinator = new AutoResumeCoordinator(notifier, {
    indexPath,
    now: () => NOW_MS,
    probeUsage: async () => [CLAUDE_5H_EXHAUSTED_REPORT],
  });
  try {
    await coordinator.recover(paseo as never);
    const backfilled = parseAutoResumeState(
      (unackAgent.metadata as Record<string, unknown>)[AUTO_RESUME_METADATA_KEY],
    );
    assert.ok(backfilled);
    assert.equal(backfilled.mode, "wait");
    assert.equal(backfilled.windowId, "five_hour");
    assert.equal(
      (ackedAgent.metadata as Record<string, unknown>)[AUTO_RESUME_METADATA_KEY],
      undefined,
    );
  } finally {
    await rm(indexPath, { force: true });
  }
});

const quotaFailure = { kind: "failed", error: { code: "RESOURCE_EXHAUSTED", message: "Quota exceeded" } } as const;

async function firstWait(h: ReturnType<typeof createHarness>) {
  await h.coordinator.onTurnAfter({ agent: h.agentState as never, turnId: "stop-1", outcome: quotaFailure }, h.paseo);
  const job = parseAutoResumeState((h.agentState.metadata as Record<string, unknown>)[AUTO_RESUME_METADATA_KEY]);
  assert.ok(job);
  return job;
}

for (const change of ["close", "archive", "switch model", "switch provider", "human reply"] as const) {
  test(`a waiting job is retired before its due time on ${change}, including across reload`, async () => {
    const h = createHarness({ agent: {}, reports: [AGY_5H_EXHAUSTED_REPORT] });
    try {
      const job = await firstWait(h);
      if (change === "close") h.agentState.status = "closed";
      if (change === "archive") h.agentState.archivedAt = new Date(NOW_MS).toISOString();
      if (change === "switch model") h.agentState.model = "gemini-4-carbon";
      if (change === "switch provider") h.agentState.provider = "claude";
      if (change === "human reply") h.agentState.lastUserMessageAt = new Date(NOW_MS + 1_000).toISOString();
      await h.coordinator.tick(h.paseo);
      assert.equal((h.agentState.metadata as Record<string, unknown>)[AUTO_RESUME_METADATA_KEY], undefined);
      assert.deepEqual(JSON.parse(await readFile(h.indexPath, "utf8")).agentIds, []);
      const restarted = new AutoResumeCoordinator({} as AskNotifier, { indexPath: h.indexPath });
      await restarted.recover(h.paseo);
      h.setClock(Date.parse(job.dueAt) + 1);
      await restarted.tick(h.paseo);
      assert.equal(restarted.snapshot().entries.length, 0);
      assert.equal(h.sent.length, 0);
    } finally {
      await h.cleanup();
    }
  });
}

test("an independent sibling leaves the source waiting until the named successor claims that exact stop", async () => {
  const h = createHarness({ agent: {}, reports: [AGY_5H_EXHAUSTED_REPORT] });
  try {
    const job = await firstWait(h);
    const source = h.agentState;
    h.agents.set("sibling", { ...source, id: "sibling", metadata: {}, status: "running" });
    h.agents.set("elsewhere", { ...source, id: "elsewhere", workspaceId: "other", metadata: {} });
    await h.coordinator.onTurnBefore(h.agents.get("sibling") as never, h.paseo);
    assert.equal(h.coordinator.snapshot().entries[0]?.state.jobId, job.jobId);
    const cancel = (jobId: string, replacementAgentId?: string) =>
      h.coordinator.cancel({ agentId: String(source.id), jobId, replacementAgentId }, h.paseo);
    assert.equal((await cancel("an-earlier-stop", "sibling")).canceled, false);
    await assert.rejects(cancel(job.jobId, "elsewhere"));
    assert.equal((await cancel(job.jobId, "sibling")).canceled, true);
    await h.coordinator.onTurnAfter({ agent: source as never, turnId: "stop-1", outcome: quotaFailure }, h.paseo);
    assert.equal(h.coordinator.snapshot().entries.length, 0);
    assert.deepEqual(JSON.parse(await readFile(h.indexPath, "utf8")).agentIds, []);
    await h.coordinator.onTurnAfter({ agent: source as never, turnId: "new-stop", outcome: quotaFailure }, h.paseo);
    assert.equal(h.coordinator.snapshot().entries.length, 1);
    assert.equal((await cancel(job.jobId)).canceled, false);
  } finally {
    await h.cleanup();
  }
});


test("a close during quota verification cannot enqueue a continuation even when quota is ready", async () => {
  let probing!: () => void;
  const reachedProbe = new Promise<void>(resolve => { probing = resolve; });
  let release!: () => void;
  const allowResult = new Promise<void>(resolve => { release = resolve; });
  let count = 0;
  const h = createHarness({
    agent: {}, reports: [AGY_5H_EXHAUSTED_REPORT],
    async beforeProbe() {
      if (++count === 2) {
        probing();
        await allowResult;
      }
    },
  });
  try {
    const job = await firstWait(h);
    h.setReports([{ ...AGY_5H_EXHAUSTED_REPORT, windows: AGY_5H_EXHAUSTED_REPORT.windows.map(w => ({ ...w, remainingPct: 100, usedPct: 0 })) }]);
    h.setClock(Date.parse(job.dueAt) + 1);
    const tick = h.coordinator.tick(h.paseo);
    await reachedProbe;
    h.agentState.status = "closed";
    release();
    await tick;
    assert.deepEqual(h.sent, []);
    assert.equal(h.coordinator.snapshot().entries.length, 0);
    assert.deepEqual(JSON.parse(await readFile(h.indexPath, "utf8")).agentIds, []);
  } finally {
    release();
    await h.cleanup();
  }
});

test("reload retires a legacy closed job even if directory discovery omits the agent", async () => {
  const h = createHarness({ agent: {}, reports: [AGY_5H_EXHAUSTED_REPORT] });
  try {
    const job = await firstWait(h);
    const metadata = h.agentState.metadata as Record<string, unknown>;
    const legacy = { ...job } as Partial<typeof job>;
    delete legacy.mode;
    delete legacy.stopTurnId;
    metadata[AUTO_RESUME_METADATA_KEY] = legacy;
    const newError = { message: "An unrelated permission failed", turnId: "other", occurredAt: new Date(NOW_MS).toISOString() };
    metadata[LAST_ERROR_METADATA_KEY] = newError;
    h.agentState.status = "closed";
    const api = h.paseo as unknown as { agents: { list: () => unknown } };
    api.agents.list = async () => ({ entries: [], pageInfo: { hasMore: false } });
    const restarted = new AutoResumeCoordinator({} as AskNotifier, { indexPath: h.indexPath });
    await restarted.recover(h.paseo);
    assert.equal(metadata[AUTO_RESUME_METADATA_KEY], undefined);
    assert.deepEqual(metadata[LAST_ERROR_METADATA_KEY], newError);
    assert.equal(metadata[ERROR_ACK_AT_METADATA_KEY], undefined);
    assert.deepEqual(JSON.parse(await readFile(h.indexPath, "utf8")).agentIds, []);
  } finally {
    await h.cleanup();
  }
});

test("a same-workspace reviewer cannot create or claim an independent task's wait", async () => {
  const h = createHarness({ agent: {}, reports: [AGY_5H_EXHAUSTED_REPORT] });
  try {
    const job = await firstWait(h);
    const reviewer = { ...h.agentState, id: "reviewer", labels: { "paseo.parent-agent-id": String(h.agentState.id) }, metadata: {} };
    h.agents.set(reviewer.id, reviewer);
    await assert.rejects(h.coordinator.cancel({ agentId: String(h.agentState.id), jobId: job.jobId, replacementAgentId: reviewer.id }, h.paseo));
    await h.coordinator.onTurnAfter({ agent: reviewer as never, turnId: "review-limit", outcome: quotaFailure }, h.paseo);
    assert.deepEqual(h.coordinator.snapshot().entries.map(e => e.state.jobId), [job.jobId]);
  } finally {
    await h.cleanup();
  }
});

test("a fresh failed turn survives different user-row and directory timestamps", async () => {
  const h = createHarness({ agent: {}, reports: [AGY_5H_EXHAUSTED_REPORT] });
  try {
    const job = await firstWait(h);
    await h.coordinator.cancel({ agentId: String(h.agentState.id), jobId: job.jobId }, h.paseo);
    h.setClock(NOW_MS + 5000);
    h.agentState.lastUserMessageAt = new Date(NOW_MS + 4275).toISOString();
    h.timelineEntries.push(
      { turnId: "second", timestamp: new Date(NOW_MS + 4270).toISOString(), item: { type: "user_message", text: "continue" } },
      { timestamp: new Date(NOW_MS + 4500).toISOString(), item: { type: "error", message: "Quota exceeded" } },
    );
    await h.coordinator.onTurnAfter({ agent: h.agentState as never, turnId: "second", outcome: quotaFailure }, h.paseo);
    const second = h.coordinator.snapshot().entries[0]?.state;
    assert.ok(second && second.jobId !== job.jobId && second.stopTurnId === "second");
  } finally {
    await h.cleanup();
  }
});

test("a delayed Bot handoff cannot act after manual cancellation, a model switch, or expiry", async () => {
  const h = createHarness({ agent: { model: "claude-opus-5-5" }, reports: [AGY_3P_WEEKLY_EXHAUSTED_REPORT] });
  try {
    const job = await firstWait(h);
    const id = String(h.agentState.id);
    assert.equal(job.mode, "delegated");
    assert.equal(await liveDelegation(h.paseo, id, job.jobId, NOW_MS), true);
    assert.equal(await liveDelegation(h.paseo, id, job.jobId, Date.parse(job.dueAt)), false);
    h.agentState.model = "gemini-4-neon";
    assert.equal(await liveDelegation(h.paseo, id, job.jobId, NOW_MS), false);
    await h.coordinator.cancel({ agentId: id, jobId: job.jobId }, h.paseo);
    assert.equal(await liveDelegation(h.paseo, id, job.jobId, NOW_MS), false);
  } finally {
    await h.cleanup();
  }
});

test("marking a retired failure unread cannot authorize execution again; a real later failed turn can", async () => {
  for (const newFailure of [false, true]) {
    const h = createHarness({
      agent: { status: "error", lastError: "Quota exceeded", attentionReason: "error" },
      reports: [AGY_5H_EXHAUSTED_REPORT],
    });
    try {
      const first = await firstWait(h);
      await h.coordinator.cancel({ agentId: String(h.agentState.id), jobId: first.jobId }, h.paseo);
      h.agentState.attentionTimestamp = new Date(NOW_MS + 90_000).toISOString();
      h.timelineEntries.push({
        timestamp: new Date(NOW_MS + (newFailure ? 75_000 : -10_000)).toISOString(),
        provider: h.agentState.provider, turnId: newFailure ? "new-real-stop" : "stop-1", seqEnd: 8,
        item: { type: "error", message: "Quota exceeded" },
      });
      const restarted = new AutoResumeCoordinator({} as AskNotifier, {
        indexPath: h.indexPath, now: () => NOW_MS + 95_000, probeUsage: async () => [AGY_5H_EXHAUSTED_REPORT],
      });
      await restarted.recover(h.paseo);
      const jobs = restarted.snapshot().entries;
      assert.equal(jobs.length, newFailure ? 1 : 0);
      if (newFailure) assert.equal(jobs[0].state.stopTurnId, "new-real-stop");
      assert.equal(h.sent.length, 0);
    } finally {
      await h.cleanup();
    }
  }
});

test("continuing a waiting conversation can hit the same quota on the next untagged provider error", async () => {
  for (const hookTurnId of ["next", null]) {
    const h = createHarness({ agent: {}, reports: [AGY_5H_EXHAUSTED_REPORT] });
    try {
      const job = await firstWait(h);
      const typedAt = new Date(NOW_MS + 2200).toISOString();
      h.agentState.lastUserMessageAt = typedAt;
      h.timelineEntries.push({ seqEnd: 5, provider: h.agentState.provider, turnId: "next", timestamp: typedAt, item: { type: "user_message", text: "continue" } });
      h.setClock(NOW_MS + 2210);
      await h.coordinator.onTurnBefore(h.agentState as never, h.paseo);
      assert.equal(h.coordinator.snapshot().entries.length, 0);
      h.setClock(NOW_MS + 3000);
      h.timelineEntries.push({ seqEnd: 6, provider: h.agentState.provider, timestamp: new Date(NOW_MS + 2900).toISOString(), item: { type: "assistant_message", text: "[System Error] Quota exceeded" } });
      await h.coordinator.onTurnAfter({ agent: h.agentState as never, turnId: hookTurnId, outcome: quotaFailure }, h.paseo);
      const next = h.coordinator.snapshot().entries[0]?.state;
      assert.ok(next && next.jobId !== job.jobId && next.stopTurnId === "next");
      const restarted = new AutoResumeCoordinator({} as AskNotifier, { indexPath: h.indexPath, now: () => NOW_MS + 3500 });
      await restarted.recover(h.paseo);
      assert.deepEqual(restarted.snapshot().entries.map(entry => entry.state.jobId), [next.jobId]);
      assert.deepEqual(h.sent, []);
    } finally {
      await h.cleanup();
    }
  }
});

test("a resumed turn with a different terminal failure exposes the new error immediately", async () => {
  const h = createHarness({ agent: {}, reports: [AGY_5H_EXHAUSTED_REPORT] });
  try {
    const job = await firstWait(h);
    h.setClock(Date.parse(job.dueAt) + 1);
    h.setReports([{ ...AGY_5H_EXHAUSTED_REPORT, windows: AGY_5H_EXHAUSTED_REPORT.windows.map(w => ({ ...w, usedPct: 0, remainingPct: 100 })) }]);
    await h.coordinator.tick(h.paseo);
    assert.equal(h.coordinator.snapshot().entries[0]?.state.status, "resuming");
    const message = "Context window exceeded";
    const error = { turnId: "retry", occurredAt: new Date(Date.parse(job.dueAt) + 1).toISOString(), message };
    h.agentState.attentionReason = "error";
    h.agentState.lastError = message;
    const metadata = h.agentState.metadata as Record<string, unknown>;
    metadata[LAST_ERROR_METADATA_KEY] = error;
    const result = await h.coordinator.onTurnAfter({ agent: h.agentState as never, turnId: "retry", outcome: { kind: "failed", error: { message } } }, h.paseo);
    assert.equal(result.handled, false);
    assert.deepEqual(h.coordinator.snapshot().entries, []);
    assert.deepEqual(JSON.parse(await readFile(h.indexPath, "utf8")).agentIds, []);
    assert.deepEqual(metadata[LAST_ERROR_METADATA_KEY], error);
    assert.equal(metadata[ERROR_ACK_AT_METADATA_KEY], undefined);
  } finally {
    await h.cleanup();
  }
});

test("an old close notification cannot cancel a live wait after reopening; a durably closed session stops", async () => {
  const h = createHarness({ agent: {}, reports: [AGY_5H_EXHAUSTED_REPORT] });
  try {
    const job = await firstWait(h);
    const old = { ...h.agentState, metadata: { ...h.agentState.metadata as Record<string, unknown> }, status: "closed" };
    h.setClock(NOW_MS + 65 * 60_000);
    await h.coordinator.onAgentEnded(old as never, h.paseo);
    const restarted = new AutoResumeCoordinator({} as AskNotifier, { indexPath: h.indexPath, now: () => NOW_MS + 70 * 60_000 });
    await restarted.recover(h.paseo);
    assert.equal(restarted.snapshot().entries[0]?.state.jobId, job.jobId);
    h.agentState.status = "closed";
    await restarted.onAgentEnded(old as never, h.paseo);
    assert.deepEqual(restarted.snapshot().entries, []);
    assert.deepEqual(JSON.parse(await readFile(h.indexPath, "utf8")).agentIds, []);
    assert.deepEqual(h.sent, []);
  } finally {
    await h.cleanup();
  }
});

test("retiring a long quota message acknowledges its occurrence and leaves a simultaneous new alert visible", async () => {
  const message = "Quota exceeded " + "details ".repeat(100);
  const h = createHarness({ agent: { status: "error", lastError: message, attentionReason: "error", attentionTimestamp: new Date(NOW_MS).toISOString() }, reports: [AGY_5H_EXHAUSTED_REPORT] });
  try {
    await h.coordinator.onTurnAfter({ agent: h.agentState as never, turnId: "long-stop", outcome: { kind: "failed", error: { code: "RESOURCE_EXHAUSTED", message } } }, h.paseo);
    const job = h.coordinator.snapshot().entries[0]?.state;
    assert.ok(job);
    h.setClock(NOW_MS + 5000);
    await h.coordinator.cancel({ agentId: String(h.agentState.id), jobId: job.jobId }, h.paseo);
    const metadata = h.agentState.metadata as Record<string, unknown>;
    assert.equal(unacknowledgedError(h.agentState as never), null);
    metadata[LAST_ERROR_METADATA_KEY] = { turnId: "new", message: "Login expired", occurredAt: new Date(NOW_MS + 5000).toISOString() };
    assert.equal(unacknowledgedError(h.agentState as never)?.message, "Login expired");
  } finally {
    await h.cleanup();
  }
});

test("a delayed workspace archive cannot retire a new wait in a restored workspace", async () => {
  const h = createHarness({ agent: {}, reports: [AGY_5H_EXHAUSTED_REPORT] });
  try {
    const old = await firstWait(h);
    const archivedWorkspace = String(h.agentState.workspaceId);
    h.agentState.archivedAt = new Date(NOW_MS + 1000).toISOString();
    await h.coordinator.onAgentEnded(h.agentState as never, h.paseo);
    h.setClock(NOW_MS + 2000);
    h.agentState.archivedAt = null;
    await h.coordinator.onTurnAfter({ agent: h.agentState as never, turnId: "after-restore", outcome: quotaFailure }, h.paseo);
    const fresh = h.coordinator.snapshot().entries[0]?.state;
    assert.ok(fresh && fresh.jobId !== old.jobId);
    await h.coordinator.onWorkspaceArchived(archivedWorkspace, h.paseo);
    assert.deepEqual(h.coordinator.snapshot().entries.map(entry => entry.state.jobId), [fresh.jobId]);
    h.agentState.archivedAt = new Date(NOW_MS + 3000).toISOString();
    await h.coordinator.onWorkspaceArchived(archivedWorkspace, h.paseo);
    assert.deepEqual(h.coordinator.snapshot().entries, []);
    assert.deepEqual(JSON.parse(await readFile(h.indexPath, "utf8")).agentIds, []);
  } finally {
    await h.cleanup();
  }
});

test("plugin and manual /compact turns do not retire an active quota-wait or delegated handoff, while a real reply before /compact does", async () => {
  const h = createHarness({ agent: {}, reports: [AGY_5H_EXHAUSTED_REPORT] });
  try {
    const job = await firstWait(h);
    const pluginAt = new Date(NOW_MS + 10_000).toISOString();
    h.agentState.lastUserMessageAt = pluginAt;
    h.timelineEntries.push(
      {
        turnId: "acp:paseo-idle-compact:stop-1",
        timestamp: pluginAt,
        item: {
          type: "user_message",
          text: "/compact",
          clientMessageId: "paseo-idle-compact:stop-1",
        },
      },
      {
        turnId: "acp:paseo-idle-compact:stop-1",
        timestamp: new Date(NOW_MS + 11_000).toISOString(),
        item: {
          type: "notification",
          level: "warning",
          message: "Turn ended without returning text or tool results. Check the official CLI for errors; the message was not resent.",
        },
      },
    );
    await h.coordinator.onTurnBefore(h.agentState as never, h.paseo);
    const pluginAfter = await h.coordinator.onTurnAfter(
      {
        agent: h.agentState as never,
        turnId: "acp:paseo-idle-compact:stop-1",
        outcome: { kind: "completed" },
      },
      h.paseo,
    );
    assert.equal(pluginAfter.handled, true);
    assert.equal(h.coordinator.snapshot().entries[0]?.state.jobId, job.jobId);

    const manualAt = new Date(NOW_MS + 20_000).toISOString();
    h.agentState.lastUserMessageAt = manualAt;
    h.timelineEntries.push({
      turnId: "t-manual-compact",
      timestamp: manualAt,
      item: { type: "user_message", text: "/compact keep open questions" },
    });
    await h.coordinator.onTurnBefore(h.agentState as never, h.paseo);
    const manualAfter = await h.coordinator.onTurnAfter(
      {
        agent: h.agentState as never,
        turnId: "t-manual-compact",
        outcome: { kind: "completed" },
      },
      h.paseo,
    );
    assert.equal(manualAfter.handled, true);
    assert.equal(h.coordinator.snapshot().entries[0]?.state.jobId, job.jobId);

    h.setClock(Date.parse(job.dueAt) + 1);
    h.setReports([
      {
        ...AGY_5H_EXHAUSTED_REPORT,
        windows: AGY_5H_EXHAUSTED_REPORT.windows.map((w) => ({
          ...w,
          usedPct: 0,
          remainingPct: 100,
        })),
      },
    ]);
    await h.coordinator.tick(h.paseo);
    assert.equal(h.sent.length, 1);
    assert.equal(h.coordinator.snapshot().entries[0]?.state.status, "resuming");
  } finally {
    await h.cleanup();
  }

  const hDelegated = createHarness({
    agent: { model: "claude-opus-5-5" },
    reports: [AGY_3P_WEEKLY_EXHAUSTED_REPORT],
  });
  try {
    const job = await firstWait(hDelegated);
    const id = String(hDelegated.agentState.id);
    const compactAt = new Date(NOW_MS + 5_000).toISOString();
    hDelegated.agentState.lastUserMessageAt = compactAt;
    hDelegated.timelineEntries.push({
      turnId: "t-compact",
      timestamp: compactAt,
      item: { type: "user_message", text: "/compact" },
    });
    assert.equal(await liveDelegation(hDelegated.paseo, id, job.jobId, NOW_MS + 6_000), true);

    const humanAt = new Date(NOW_MS + 8_000).toISOString();
    const compactAfterHumanAt = new Date(NOW_MS + 9_000).toISOString();
    hDelegated.agentState.lastUserMessageAt = compactAfterHumanAt;
    hDelegated.timelineEntries.push(
      {
        turnId: "t-human",
        timestamp: humanAt,
        item: { type: "user_message", text: "我自己接手" },
      },
      {
        turnId: "t-compact-after-human",
        timestamp: compactAfterHumanAt,
        item: { type: "user_message", text: "/compact" },
      },
    );
    assert.equal(await liveDelegation(hDelegated.paseo, id, job.jobId, NOW_MS + 10_000), false);
    await hDelegated.coordinator.tick(hDelegated.paseo);
    assert.equal(hDelegated.coordinator.snapshot().entries.length, 0);
  } finally {
    await hDelegated.cleanup();
  }
});

test("idle runtime close on a persisted session keeps an active quota-wait alive and resumes on schedule", async () => {
  const h = createHarness({
    agent: { persistence: { sessionId: "persisted-quota-1" } },
    reports: [AGY_5H_EXHAUSTED_REPORT],
  });
  try {
    const job = await firstWait(h);
    // Simulate Paseo 60-minute idle-runtime-cleanup closing the live process without archiving.
    h.agentState.status = "closed";
    h.setClock(NOW_MS + 65 * 60_000);
    await h.coordinator.onAgentEnded(h.agentState as never, h.paseo);
    assert.equal(h.coordinator.snapshot().entries.length, 1);
    assert.equal(h.coordinator.snapshot().entries[0]?.state.jobId, job.jobId);

    h.setClock(Date.parse(job.dueAt) + 1);
    h.setReports([
      {
        ...AGY_5H_EXHAUSTED_REPORT,
        windows: AGY_5H_EXHAUSTED_REPORT.windows.map((w) => ({ ...w, remainingPct: 100, usedPct: 0 })),
      },
    ]);
    await h.coordinator.tick(h.paseo);
    assert.equal(h.sent.length, 1);
    assert.equal(h.coordinator.snapshot().entries[0]?.state.status, "resuming");
  } finally {
    await h.cleanup();
  }
});
