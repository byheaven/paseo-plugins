import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  IdleCompactConfig,
  TrackedSession,
} from "../shared/config.ts";
import {
  buildPillPresentation,
  describeAutoRule,
  describeCacheStatus,
  formatElapsedShort,
  formatPillLabel,
  resolvePillPresentation,
} from "../client/format.ts";
import { aggregateHostDashboards } from "../client/aggregate.ts";
import {
  clearTelemetryCaches,
  computeUsageHitPercent,
  extractAntigravitySessionId,
  extractAntigravityTurns,
  extractClaudeTurns,
  extractCodexSessionId,
  extractCodexTurns,
  extractOmpTurns,
  extractPiTurns,
  observeSessionCacheStatus,
  scanLocalTranscriptTurns,
  parseAntigravityTranscriptTail,
  parseClaudeTranscriptTail,
  parseCodexTranscriptTail,
  parsePiTranscriptTail,
} from "./cache-telemetry.ts";
import { buildHostDashboard, estimateCompactionSavingsUsd } from "./dashboard.ts";
import { CompactionLedger } from "./ledger.ts";
import {
  AUTO_COMPACT_OVERRIDE_METADATA_KEY,
  classifySession,
  compactionMessageId,
  evaluateCompactionCandidate,
  findCompactionMessageId,
  isCompactionTurn,
  manualCompactionMessageId,
  metadataValueForOverride,
  parsePluginCompactionTrigger,
  readAutoOverride,
  requiresTurnConfirmation,
  resolveAutoEnabled,
  type CompactionCandidate,
} from "./policy.ts";

const defaultConfig: IdleCompactConfig = {
  dryRun: false,
  showPillBelowThreshold: true,
  tokenThreshold: 200_000,
  antigravityIdleMinutes: 30,
  claudeIdleMinutes: 50,
  codexIdleMinutes: 30,
  ompIdleMinutes: 0,
  piIdleMinutes: 30,
  antigravityInputUsdPerMillion: 2,
  claudeInputUsdPerMillion: 5,
  codexInputUsdPerMillion: 2.5,
  ompInputUsdPerMillion: 2,
  piInputUsdPerMillion: 2,
};

function makeCandidate(overrides: Partial<CompactionCandidate> = {}): CompactionCandidate {
  return {
    agentId: "agent_1",
    provider: "antigravity",
    autoEnabled: true,
    turnId: "turn_42",
    completedAtMs: 1_000_000,
    usedTokens: 210_000,
    archived: false,
    hasActiveTurn: false,
    hasCompactCommand: true,
    latestTailTurnId: "turn_42",
    wasCompactionTurn: false,
    lastCompactedTurnId: null,
    ...overrides,
  };
}

function makeTracked(overrides: Partial<TrackedSession> = {}): TrackedSession {
  return {
    agentId: "a1",
    workspaceId: "w1",
    title: "Chat",
    provider: "better-paseo-antigravity",
    model: "gemini-4-neon",
    sessionKind: "bot",
    autoOverride: "default",
    autoEnabled: true,
    isRunning: false,
    turnId: "t1",
    usedTokens: 215_000,
    completedAtMs: 9_000_000,
    dueAtMs: null,
    compactedAtMs: null,
    cacheStatus: {
      kind: "implicit",
      lastCallAtMs: 9_280_000,
      hitPercent: 98,
      turnHitPercent: 98,
      turnCallCount: 1,
      ttlMinutes: null,
      expiresAtMs: null,
    },
    state: "monitoring",
    ...overrides,
  };
}

test("classifies each bot source's own chats separately from tasks, routines and helpers", () => {
  const botFolder = "/plugin-data/personal-assistants/bots/primary/workspace";
  const cases: Array<[SessionKind, Parameters<typeof classifySession>[0] & { cwd?: string }]> = [
    ["bot", { cwd: botFolder, metadata: { "personal-assistants.bot-id": "primary" }, labels: {}, background: false }],
    ["bot", { labels: { "paseo-bots.bot": "bot" } }],
    ["bot", { metadata: { "bot-identity.id": "acme:42" } }],
    ["task", { cwd: botFolder, metadata: {}, labels: {} }],
    ["task", { labels: { "paseo.parent-agent-id": "parent", "paseo-bots.bot": "bot" } }],
    ["task", { parentAgentId: "parent", metadata: { "personal-assistants.bot-id": "primary" } }],
    ["task", { metadata: { "personal-assistants.memory-extractor": "primary" }, background: true }],
    ["task", { metadata: { "personal-assistants.event-run": "run" }, background: true }],
    ["task", { metadata: { "personal-assistants.delegated-bot-id": "primary" } }],
    ["task", { metadata: { "personal-assistants.delegation-task-id": "task" } }],
    ["task", { metadata: { "personal-assistants.bot-id": "primary", "personal-assistants.unverified-hub-launch": true } }],
    ["task", { labels: { "paseo-bots.helper": "auto-rename" } }],
    ["task", { labels: { "paseo-bots.bot": "bot", "paseo-bots.asked-by": "other" } }],
    ["task", { metadata: { "bot-identity.id": "acme:42", "bot-identity.role": "helper" } }],
    ["task", { metadata: { "bot-identity.id": "acme:42", "bot-identity.role": null, "bot-identity.primary": true } }],
    ["task", { metadata: { "personal-assistants.bot-id": "primary", "personal-assistants.delegation-task-id": 123 } }],
    ["task", { metadata: { "bot-identity.id": "acme:42" }, internal: true, background: false }],
    ["scheduled", { labels: { "paseo.schedule-id": "sched-weekly-demo" } }],
    ["scheduled", { labels: { '"paseo.schedule-id"': '"job"', "paseo-bots.bot": "bot" } }],
    ["scheduled", { metadata: { "personal-assistants.bot-id": "primary", "personal-assistants.event-run": {} } }],
    ["scheduled", { labels: { "paseo-bots.bot": "bot", "paseo-bots.routine": "daily" } }],
    ["scheduled", { metadata: { "bot-identity.id": "acme:42", "bot-identity.role": "routine" } }],
  ];
  for (const [kind, session] of cases) {
    assert.equal(classifySession(session), kind, JSON.stringify(session));
  }
});

test("resolves default auto-compaction by session kind and round-trips metadata overrides", () => {
  assert.equal(resolveAutoEnabled("bot", readAutoOverride({})), true);
  assert.equal(resolveAutoEnabled("task", readAutoOverride({})), false);
  assert.equal(resolveAutoEnabled("scheduled", readAutoOverride({})), false);

  assert.equal(metadataValueForOverride("task", true), true);
  assert.equal(
    resolveAutoEnabled("task", readAutoOverride({ [AUTO_COMPACT_OVERRIDE_METADATA_KEY]: true })),
    true,
  );
  assert.equal(metadataValueForOverride("task", false), null);
  assert.equal(metadataValueForOverride("bot", false), false);
  assert.equal(metadataValueForOverride("bot", true), null);
});

test("evaluates idle windows, provider disablement, compaction loops, and dryRun", () => {
  assert.deepEqual(
    evaluateCompactionCandidate(makeCandidate(), defaultConfig, 1_000_000 + 29 * 60_000),
    { action: "wait", dueAtMs: 1_000_000 + 30 * 60_000 },
  );
  assert.deepEqual(
    evaluateCompactionCandidate(makeCandidate(), defaultConfig, 1_000_000 + 30 * 60_000),
    { action: "compact", messageId: "paseo-idle-compact:turn_42" },
  );
  assert.equal(
    evaluateCompactionCandidate(
      makeCandidate({ provider: "claude" }),
      defaultConfig,
      1_000_000 + 49 * 60_000,
    ).action,
    "wait",
  );
  assert.equal(
    evaluateCompactionCandidate(
      makeCandidate({ provider: "claude" }),
      defaultConfig,
      1_000_000 + 50 * 60_000,
    ).action,
    "compact",
  );
  assert.deepEqual(
    evaluateCompactionCandidate(
      makeCandidate({ provider: "codex" }),
      { ...defaultConfig, codexIdleMinutes: 0 },
      1_000_000 + 120 * 60_000,
    ),
    { action: "skip", reason: "provider-disabled" },
  );
  assert.equal(
    isCompactionTurn(
      [{ turnId: "turn_99", item: { type: "user_message", text: "  /compact now" } }],
      "turn_99",
    ),
    true,
  );
  assert.deepEqual(
    evaluateCompactionCandidate(
      makeCandidate(),
      { ...defaultConfig, dryRun: true },
      1_000_000 + 60 * 60_000,
    ),
    { action: "dry_run", messageId: "paseo-idle-compact:turn_42" },
  );
});

test("exposes entry-call cache miss in multi-step Antigravity turns instead of masking as 99%", () => {
  assert.equal(
    extractAntigravitySessionId({
      provider: "better-paseo-antigravity",
      runtimeInfo: {
        sessionId: 'plugin:{"version":1,"data":{"sessionId":"00000000-0000-4000-8000-000000000003"}}',
      },
    }),
    "00000000-0000-4000-8000-000000000003",
  );

  const agyTail = [
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-08T04:00:00Z",
      input_tokens: 3000,
      cache_read_tokens: 460000,
    }),
    JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-08T08:55:30Z" }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-08T08:55:35Z",
      input_tokens: 466727,
      cache_read_tokens: 0,
    }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-08T08:55:45Z",
      input_tokens: 3500,
      cache_read_tokens: 468000,
    }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-08T08:55:55Z",
      input_tokens: 2500,
      cache_read_tokens: 472000,
    }),
  ].join("\n");

  const parsed = parseAntigravityTranscriptTail(agyTail);
  assert.equal(parsed?.hitPercent, 0);
  assert.equal(parsed?.turnCallCount, 3);
  assert.equal(parsed?.turnHitPercent, 67);
  assert.equal(parsed?.lastCallAtMs, Date.parse("2026-12-08T08:55:55Z"));

  const turns = extractAntigravityTurns(agyTail);
  assert.equal(turns.length, 2);
  assert.equal(turns[0]!.entryCachedTokens, 460000);
  assert.equal(turns[1]!.entryCachedTokens, 0);
  assert.equal(turns[1]!.callCount, 3);
});

test("ignores Claude synthetic 0-token error entries, deduplicates streaming usage, and parses compact_boundary", () => {
  const claudeTail = [
    JSON.stringify({
      type: "system",
      subtype: "compact_boundary",
      timestamp: "2026-12-08T08:00:00Z",
      compactMetadata: { trigger: "auto", preTokens: 343138, postTokens: 12699 },
    }),
    JSON.stringify({
      type: "user",
      timestamp: "2026-12-08T08:28:00Z",
      message: { role: "user", content: "continue" },
    }),
    JSON.stringify({
      type: "assistant",
      requestId: "req_1",
      timestamp: "2026-12-08T08:28:10Z",
      message: {
        id: "msg_1",
        model: "claude-opus-5-5",
        usage: {
          input_tokens: 4,
          cache_creation_input_tokens: 5142,
          cache_read_input_tokens: 269818,
          cache_creation: { ephemeral_1h_input_tokens: 5142, ephemeral_5m_input_tokens: 0 },
        },
      },
    }),
    JSON.stringify({
      type: "assistant",
      requestId: "req_1",
      timestamp: "2026-12-08T08:28:11Z",
      message: {
        id: "msg_1",
        model: "claude-opus-5-5",
        usage: {
          input_tokens: 4,
          cache_creation_input_tokens: 5142,
          cache_read_input_tokens: 269818,
          cache_creation: { ephemeral_1h_input_tokens: 5142, ephemeral_5m_input_tokens: 0 },
        },
      },
    }),
    JSON.stringify({
      type: "assistant",
      isApiErrorMessage: true,
      timestamp: "2026-12-08T08:35:00Z",
      message: {
        model: "<synthetic>",
        usage: {
          input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
        },
      },
    }),
  ].join("\n");

  const parsed = parseClaudeTranscriptTail(claudeTail);
  assert.equal(parsed?.hitPercent, 98);
  assert.equal(parsed?.turnHitPercent, 98);
  assert.equal(parsed?.turnCallCount, 1);
  assert.equal(parsed?.ttlMinutes, 60);
  assert.equal(parsed?.lastCallAtMs, Date.parse("2026-12-08T08:28:11Z"));
  assert.deepEqual(parsed?.latestCompactBoundary, {
    atMs: Date.parse("2026-12-08T08:00:00Z"),
    preTokens: 343138,
    postTokens: 12699,
  });

  const turns = extractClaudeTurns(claudeTail);
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.callCount, 1);
});

test("parses Codex transcripts with cached tokens included in input_tokens and fixes usage fallback denominator", () => {
  assert.equal(
    extractCodexSessionId({
      provider: "codex",
      persistence: { metadata: { threadId: "00000000-0000-4000-8000-000000000004" } },
    }),
    "00000000-0000-4000-8000-000000000004",
  );
  assert.equal(
    computeUsageHitPercent(
      { inputTokens: 175597, cachedInputTokens: 174336 },
      null,
      "codex",
    ),
    99,
  );

  const codexTail = [
    JSON.stringify({
      timestamp: "2026-12-08T08:20:00Z",
      type: "event_msg",
      payload: { type: "task_started" },
    }),
    JSON.stringify({
      timestamp: "2026-12-08T08:20:10Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 200000, cached_input_tokens: 0 },
          total_token_usage: { input_tokens: 200000 },
        },
      },
    }),
    JSON.stringify({
      timestamp: "2026-12-08T08:20:20Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 202000, cached_input_tokens: 199000 },
          total_token_usage: { input_tokens: 402000 },
        },
      },
    }),
    JSON.stringify({
      timestamp: "2026-12-08T08:20:20.500Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 202000, cached_input_tokens: 199000 },
          total_token_usage: { input_tokens: 402000 },
        },
      },
    }),
  ].join("\n");

  const parsed = parseCodexTranscriptTail(codexTail);
  assert.equal(parsed?.hitPercent, 0);
  assert.equal(parsed?.turnHitPercent, 50);
  assert.equal(parsed?.turnCallCount, 2);

  const turns = extractCodexTurns(codexTail);
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.entryCachedTokens, 0);
  assert.equal(turns[0]!.allCachedTokens, 199000);
});

test("formats compact cache-hit and idle-duration pills across states and read-only Codex", () => {
  const now = 10_000_000;
  assert.equal(formatElapsedShort(now - 20_000, now), "刚刚");
  assert.equal(formatElapsedShort(now - 12 * 60_000, now), "12m前");

  const monitoring = makeTracked({
    cacheStatus: {
      kind: "implicit",
      lastCallAtMs: now - 12 * 60_000,
      hitPercent: 99,
      turnHitPercent: 99,
      turnCallCount: 1,
      ttlMinutes: null,
      expiresAtMs: null,
    },
  });
  const idlePres = buildPillPresentation(monitoring, defaultConfig, now);
  assert.equal(idlePres?.label, "99% · 12m");
  assert.equal(idlePres?.tone, "hot");
  assert.match(idlePres?.tooltip ?? "", /上下文 215k\/200k/);

  assert.equal(
    formatPillLabel(monitoring, defaultConfig, now, true),
    "99% · 运行中",
  );
  assert.equal(
    formatPillLabel(
      makeTracked({ state: "scheduled", dueAtMs: now + 18 * 60_000, cacheStatus: monitoring.cacheStatus }),
      defaultConfig,
      now,
    ),
    "99% · 压18m",
  );
  assert.equal(
    formatPillLabel(
      makeTracked({ state: "compacted", compactedAtMs: now - 12 * 60_000 }),
      defaultConfig,
      now,
    ),
    "已压 12m前",
  );
  assert.equal(
    formatPillLabel(makeTracked({ state: "failed", reason: "timeout" }), defaultConfig, now),
    "压缩失败",
  );
  assert.equal(
    formatPillLabel(
      makeTracked({
        provider: "codex",
        autoEnabled: false,
        cacheStatus: {
          kind: "implicit",
          lastCallAtMs: now - 7 * 60_000,
          hitPercent: 94,
          turnHitPercent: 94,
          turnCallCount: 1,
          ttlMinutes: null,
          expiresAtMs: null,
        },
      }),
      { ...defaultConfig, codexIdleMinutes: 0 },
      now,
    ),
    "94% · 7m",
  );
  assert.equal(
    formatPillLabel(
      makeTracked({ usedTokens: 0, cacheStatus: null, completedAtMs: now - 12 * 60_000 }),
      defaultConfig,
      now,
    ),
    "-- · 12m",
  );
  assert.equal(
    formatPillLabel(
      makeTracked({ turnId: null, usedTokens: 0, cacheStatus: null }),
      defaultConfig,
      now,
    ),
    "待首轮",
  );

  // Client-first zero-disappearance fallback when server snapshot is absent or reconnecting.
  assert.equal(
    resolvePillPresentation({
      entry: null,
      liveAgent: {
        provider: "better-paseo-antigravity",
        status: "idle",
        background: false,
        createdAt: new Date(now - 500).toISOString(),
        updatedAt: new Date(now - 500).toISOString(),
        lastActivityAt: new Date(now - 500).toISOString(),
      },
      config: defaultConfig,
      nowMs: now,
    })?.label,
    "待首轮",
  );
  assert.equal(
    resolvePillPresentation({
      entry: null,
      liveAgent: {
        provider: "claude",
        status: "running",
        background: false,
        createdAt: new Date(now - 60_000).toISOString(),
        updatedAt: new Date(now).toISOString(),
        lastActivityAt: new Date(now).toISOString(),
      },
      config: defaultConfig,
      nowMs: now,
    })?.label,
    "运行中",
  );
  assert.equal(
    resolvePillPresentation({
      entry: null,
      liveAgent: {
        provider: "better-paseo-antigravity",
        status: "closed",
        background: false,
        createdAt: new Date(now - 90 * 60_000).toISOString(),
        updatedAt: new Date(now - 15 * 60_000).toISOString(),
        lastActivityAt: new Date(now - 15 * 60_000).toISOString(),
      },
      config: defaultConfig,
      nowMs: now,
    })?.label,
    "-- · 15m",
  );
  const unknownFresh = resolvePillPresentation({
    entry: null,
    liveAgent: {
      provider: "opencode",
      status: "idle",
      background: false,
    },
    config: defaultConfig,
    nowMs: now,
  });
  assert.equal(unknownFresh?.label, "待首轮");
  assert.match(unknownFresh?.tooltip ?? "", /仅只读观测/);
  assert.equal(
    resolvePillPresentation({
      entry: null,
      liveAgent: {
        provider: "",
        status: "idle",
        background: false,
      },
      config: defaultConfig,
      nowMs: now,
    }),
    null,
  );
  assert.equal(
    resolvePillPresentation({
      entry: null,
      liveAgent: {
        provider: "claude",
        status: "idle",
        background: true,
      },
      config: defaultConfig,
      nowMs: now,
    }),
    null,
  );
  assert.equal(
    resolvePillPresentation({
      entry: null,
      liveAgent: {
        provider: "claude",
        status: "idle",
        background: false,
      },
      config: { ...defaultConfig, showPillBelowThreshold: false },
      nowMs: now,
    }),
    null,
  );
  assert.equal(
    resolvePillPresentation({
      entry: null,
      liveAgent: {
        provider: "claude",
        status: "running",
        background: false,
      },
      config: { ...defaultConfig, showPillBelowThreshold: false },
      nowMs: now,
    })?.label,
    "运行中",
  );

  const multiStepView = describeCacheStatus(
    {
      kind: "implicit",
      lastCallAtMs: now - 5 * 60_000,
      hitPercent: 0,
      turnHitPercent: 83,
      turnCallCount: 6,
      ttlMinutes: null,
      expiresAtMs: null,
    },
    now,
  );
  assert.equal(multiStepView?.headline, "上轮入场命中 0% · 已闲置 5m");
  assert.match(multiStepView?.detail ?? "", /整轮汇总 83%（6 次调用）/);
  assert.match(
    describeAutoRule(
      { provider: "codex", sessionKind: "task", autoOverride: "default", autoEnabled: false },
      { ...defaultConfig, codexIdleMinutes: 0 },
    ),
    /0 分钟/,
  );
});

test("persists compaction ledger across reloads and computes 4C compaction-only estimated savings", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "idle-compact-ledger-"));
  const ledgerPath = path.join(tmpDir, "ledger.json");
  try {
    const startMs = Date.parse("2026-12-08T00:00:00Z");
    const ledger = new CompactionLedger(ledgerPath, startMs);
    await ledger.recordAttempt({
      atMs: startMs + 60_000,
      agentId: "agent_c1",
      title: "Alpha Bot",
      engine: "claude",
      provider: "claude",
      model: "claude-opus-5-5",
      trigger: "auto",
      outcome: "compacted",
      preTokens: 340_000,
    });
    assert.equal(
      await ledger.recordPostCompactTokens("agent_c1", 20_000, startMs + 120_000),
      true,
    );
    assert.equal(
      await ledger.recordPostCompactTurn("agent_c1", 98, 4, startMs + 180_000),
      true,
    );
    assert.equal(
      await ledger.recordPostCompactTurn("agent_c1", 0, 2, startMs + 3_900_000),
      true,
    );

    const reloaded = new CompactionLedger(ledgerPath, startMs + 5_000_000);
    await reloaded.ensureLoaded();
    const snap = reloaded.snapshot();
    assert.equal(snap.records.length, 1);
    assert.equal(snap.records[0]!.savedContextTokens, 320_000);
    assert.equal(snap.records[0]!.postCompactWarmCalls, 5);
    assert.equal(snap.records[0]!.postCompactColdCalls, 1);

    assert.equal(estimateCompactionSavingsUsd(snap.records[0]!, defaultConfig), 2.4);

    const withCompaction = buildHostDashboard({
      nowMs: startMs + 4_000_000,
      range: "7d",
      config: defaultConfig,
      ledger: snap,
      turns: [
        {
          engine: "antigravity",
          atMs: startMs + 300_000,
          entryCachedTokens: 0,
          entryTotalTokens: 400_000,
          allCachedTokens: 50_000_000,
          allTotalTokens: 51_000_000,
          callCount: 100,
        },
      ],
    });
    assert.equal(withCompaction.compactions.autoCount, 1);
    assert.equal(withCompaction.compactions.shedContextTokens, 320_000);
    assert.equal(withCompaction.compactions.postCompactSavedTokens, 1_920_000);
    assert.equal(withCompaction.compactions.estimatedSavingsUsd, 2.4);

    const noCompaction = buildHostDashboard({
      nowMs: startMs + 4_000_000,
      range: "7d",
      config: defaultConfig,
      ledger: { version: 1, startedAtMs: startMs, records: [] },
      turns: [
        {
          engine: "claude",
          atMs: startMs + 300_000,
          entryCachedTokens: 49_000_000,
          entryTotalTokens: 50_000_000,
          allCachedTokens: 49_000_000,
          allTotalTokens: 50_000_000,
          callCount: 100,
        },
      ],
    });
    assert.equal(noCompaction.cache.entryHitPercent, 98);
    assert.equal(noCompaction.compactions.estimatedSavingsUsd, 0);

    const merged = aggregateHostDashboards(
      [
        { hostId: "host-a", hostLabel: "Host A", snapshot: withCompaction },
        { hostId: "host-b", hostLabel: "Host B", snapshot: noCompaction },
      ],
      "7d",
    );
    assert.equal(merged?.hostCount, 2);
    assert.equal(merged?.compactions.autoCount, 1);
    assert.equal(merged?.compactions.estimatedSavingsUsd, 2.4);
    assert.equal(merged?.cache.entryHitPercent, 97);
    assert.equal(merged?.recentEvents[0]?.hostLabel, "Host A");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("classifies plugin compaction message IDs and per-engine turn confirmation requirements", () => {
  assert.equal(parsePluginCompactionTrigger(compactionMessageId("acp:turn-1")), "auto");
  assert.equal(parsePluginCompactionTrigger(manualCompactionMessageId(12345)), "manual");
  assert.equal(parsePluginCompactionTrigger("user-msg-1"), null);
  assert.equal(parsePluginCompactionTrigger(null), null);

  assert.equal(
    findCompactionMessageId(
      [
        { turnId: "t1", item: { type: "user_message", text: "hello", clientMessageId: "u1" } },
        {
          turnId: "t2",
          item: {
            type: "user_message",
            text: "/compact",
            clientMessageId: "paseo-idle-compact:manual:99",
          },
        },
      ],
      "t2",
    ),
    "paseo-idle-compact:manual:99",
  );
  assert.equal(
    findCompactionMessageId(
      [{ turnId: "t1", item: { type: "user_message", text: "hello", clientMessageId: "u1" } }],
      "t1",
    ),
    null,
  );

  assert.equal(requiresTurnConfirmation("antigravity"), true);
  assert.equal(requiresTurnConfirmation("claude"), true);
  assert.equal(requiresTurnConfirmation("codex"), false);
  assert.equal(requiresTurnConfirmation("omp"), true);
  assert.equal(requiresTurnConfirmation("pi"), true);
});

test("supports Pi idle compaction, JSONL transcript cache telemetry, and compaction boundaries", async () => {
  const nowMs = Date.parse("2026-12-10T08:00:00.000Z");
  assert.deepEqual(
    evaluateCompactionCandidate(
      makeCandidate({
        provider: "pi",
        completedAtMs: nowMs - 31 * 60_000,
      }),
      defaultConfig,
      nowMs,
    ),
    { action: "compact", messageId: "paseo-idle-compact:turn_42" },
  );

  assert.deepEqual(
    evaluateCompactionCandidate(
      makeCandidate({ provider: "pi" }),
      { ...defaultConfig, piIdleMinutes: 0 },
      nowMs,
    ),
    { action: "skip", reason: "provider-disabled" },
  );

  const piTranscript = [
    JSON.stringify({ type: "session", version: 3, id: "sess-pi-9", timestamp: "2026-12-10T07:00:00.000Z", cwd: "/Users/demo/notes" }),
    JSON.stringify({ type: "message", timestamp: "2026-12-10T07:01:00.000Z", message: { role: "user", content: [{ type: "text", text: "hi" }] } }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-12-10T07:01:10.000Z",
      message: {
        role: "assistant",
        provider: "google-ai-ultra",
        usage: { input: 20_000, output: 500, cacheRead: 80_000, cacheWrite: 0, totalTokens: 100_500 },
      },
    }),
    JSON.stringify({ type: "compaction", timestamp: "2026-12-10T07:20:00.000Z", tokensBefore: 240_000, firstKeptEntryId: "m2" }),
    JSON.stringify({ type: "message", timestamp: "2026-12-10T07:30:00.000Z", message: { role: "user", content: [{ type: "text", text: "next" }] } }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-12-10T07:30:10.000Z",
      message: {
        role: "assistant",
        provider: "google-ai-ultra",
        usage: { input: 10_000, output: 300, cacheRead: 90_000, cacheWrite: 0, totalTokens: 100_300 },
      },
    }),
  ].join("\n");

  const parsedTail = parsePiTranscriptTail(piTranscript);
  assert.equal(parsedTail?.hitPercent, 90);
  assert.equal(parsedTail?.turnCallCount, 1);

  const turns = extractPiTurns(piTranscript);
  assert.equal(turns.length, 2);
  assert.equal(turns[0]!.engine, "pi");
  assert.equal(turns[0]!.entryCachedTokens, 80_000);
  assert.equal(turns[1]!.entryCachedTokens, 90_000);

  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "paseo-pi-telemetry-"));
  try {
    const dir = path.join(tmpHome, ".pi", "agent", "sessions", "--Users-demo-notes--");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "2026-12-10T07-00-00-000Z_sess-pi-9.jsonl"), piTranscript, "utf8");

    const observed = await observeSessionCacheStatus(
      {
        provider: "pi",
        cwd: "/Users/demo/notes",
        persistence: { sessionId: "sess-pi-9" },
      },
      { homeDir: tmpHome },
    );
    assert.equal(observed.cacheStatus.kind, "implicit");
    assert.equal(observed.cacheStatus.hitPercent, 90);
    assert.equal(observed.cacheStatus.lastCallAtMs, Date.parse("2026-12-10T07:30:10.000Z"));
  } finally {
    await rm(tmpHome, { recursive: true, force: true });
  }
});

test("supports OMP telemetry via nativeHandle and ~/.omp/agent/sessions, defaults to observation-only, and renders read-only pill for unknown providers", async () => {
  const nowMs = Date.parse("2026-12-15T08:40:00.000Z");
  assert.deepEqual(
    evaluateCompactionCandidate(
      makeCandidate({ provider: "omp", completedAtMs: nowMs - 40 * 60_000 }),
      defaultConfig,
      nowMs,
    ),
    { action: "skip", reason: "provider-disabled" },
  );
  assert.deepEqual(
    evaluateCompactionCandidate(
      makeCandidate({ provider: "omp", completedAtMs: nowMs - 40 * 60_000 }),
      { ...defaultConfig, ompIdleMinutes: 30 },
      nowMs,
    ),
    { action: "compact", messageId: "paseo-idle-compact:turn_42" },
  );
  assert.deepEqual(
    evaluateCompactionCandidate(
      makeCandidate({ provider: "opencode", completedAtMs: nowMs - 40 * 60_000 }),
      defaultConfig,
      nowMs,
    ),
    { action: "skip", reason: "unsupported-provider" },
  );

  const ompTranscript = [
    JSON.stringify({ type: "session", version: 3, id: "sess-omp-1", timestamp: "2026-12-15T08:00:00.000Z", cwd: "/Users/demo/ws" }),
    JSON.stringify({ type: "message", timestamp: "2026-12-15T08:10:00.000Z", message: { role: "user", content: [{ type: "text", text: "check" }] } }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-12-15T08:10:12.000Z",
      message: {
        role: "assistant",
        provider: "google-ai-ultra",
        usage: { input: 12_000, output: 400, cacheRead: 108_000, cacheWrite: 0, totalTokens: 120_400 },
      },
    }),
  ].join("\n");

  const ompTurns = extractOmpTurns(ompTranscript);
  assert.equal(ompTurns.length, 1);
  assert.equal(ompTurns[0]!.engine, "omp");
  assert.equal(ompTurns[0]!.entryCachedTokens, 108_000);

  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "paseo-omp-telemetry-"));
  try {
    const dir = path.join(tmpHome, ".omp", "agent", "sessions", "-demo-ws");
    await mkdir(dir, { recursive: true });
    const filePath = path.join(dir, "2026-12-15T08-00-00-000Z_sess-omp-1.jsonl");
    await writeFile(filePath, ompTranscript, "utf8");

    const observed = await observeSessionCacheStatus(
      {
        provider: "omp",
        cwd: "/Users/demo/ws",
        persistence: { sessionId: "sess-omp-1", nativeHandle: filePath },
      },
      { homeDir: tmpHome },
    );
    assert.equal(observed.cacheStatus.kind, "implicit");
    assert.equal(observed.cacheStatus.hitPercent, 90);
    assert.equal(observed.cacheStatus.lastCallAtMs, Date.parse("2026-12-15T08:10:12.000Z"));

    const scanned = await scanLocalTranscriptTurns({
      homeDir: tmpHome,
      sinceMs: Date.parse("2026-12-15T00:00:00.000Z"),
    });
    assert.equal(scanned.some((t) => t.engine === "omp" && t.entryCachedTokens === 108_000), true);
  } finally {
    clearTelemetryCaches();
    await rm(tmpHome, { recursive: true, force: true });
  }

  const unknownFallback = resolvePillPresentation({
    entry: null,
    liveAgent: {
      provider: "opencode",
      status: "idle",
      background: false,
      createdAt: "2026-12-15T08:00:00.000Z",
      updatedAt: "2026-12-15T08:35:00.000Z",
    },
    config: defaultConfig,
    nowMs,
  });
  assert.equal(unknownFallback?.label, "-- · 5m");

  const unknownTracked = buildPillPresentation(
    {
      agentId: "agent-unknown",
      workspaceId: "wks-1",
      title: "OpenCode",
      provider: "opencode",
      model: "gpt-x",
      sessionKind: "task",
      autoOverride: "default",
      autoEnabled: false,
      isRunning: false,
      turnId: "t1",
      usedTokens: 50_000,
      completedAtMs: nowMs - 5 * 60_000,
      dueAtMs: null,
      compactedAtMs: null,
      cacheStatus: {
        kind: "implicit",
        lastCallAtMs: nowMs - 5 * 60_000,
        hitPercent: 82,
        turnHitPercent: 82,
        turnCallCount: 1,
        ttlMinutes: null,
        expiresAtMs: null,
      },
      state: "monitoring",
    },
    defaultConfig,
    nowMs,
  );
  assert.equal(unknownTracked?.label, "82% · 5m");
  assert.match(unknownTracked?.tooltip ?? "", /仅观测缓存/);
});

test("compaction turn detection matches case-insensitive /COMPACT and plugin messageId prefixes", () => {
  assert.equal(
    isCompactionTurn(
      [{ turnId: "t1", item: { type: "user_message", text: "  /COMPACT now" } }],
      "t1",
    ),
    true,
  );
  assert.equal(
    isCompactionTurn(
      [{ turnId: "t2", item: { type: "user_message", text: "compact", clientMessageId: "paseo-idle-compact:t1" } }],
      "t2",
    ),
    true,
  );
  assert.equal(
    isCompactionTurn(
      [{ turnId: "t3", item: { type: "user_message", text: "explain /compact" } }],
      "t3",
    ),
    false,
  );
  assert.equal(
    findCompactionMessageId(
      [{ turnId: "t4", item: { type: "user_message", text: "/COMPACT", clientMessageId: "paseo-idle-compact:manual:99" } }],
      "t4",
    ),
    "paseo-idle-compact:manual:99",
  );
  assert.equal(
    findCompactionMessageId(
      [{ turnId: "t5", item: { type: "user_message", text: "ordinary prompt", clientMessageId: "user:1" } }],
      "t5",
    ),
    null,
  );
});

test("only an explicitly expired cache blocks a due automatic compaction", () => {
  const now = 5_000_000;
  for (const expiresAtMs of [now - 1, now, null, now + 1]) {
    const candidate = makeCandidate({ cacheStatus: { expiresAtMs } });
    const decision = evaluateCompactionCandidate(candidate, defaultConfig, now);
    if (expiresAtMs !== null && expiresAtMs <= now) {
      assert.deepEqual(decision, { action: "skip", reason: "cache-expired" });
    } else {
      assert.equal(decision.action, "compact");
    }
  }
  assert.equal(evaluateCompactionCandidate(makeCandidate({ provider: "codex-alias" }), defaultConfig, now).action, "skip");
});
