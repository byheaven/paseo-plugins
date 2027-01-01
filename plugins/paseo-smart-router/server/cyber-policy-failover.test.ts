import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CYBER_POLICY_FAILOVER_COOLDOWN_MS,
  buildCyberPolicyFailoverPrompt,
  detectCyberPolicyStop,
  isOpenAiTarget,
  parseCyberPolicyFailoverRecord,
} from "../shared/cyber-policy-failover";
import { classifyErrorForRetry, readAgentErrorRetryState } from "../shared/error-retry";
import { detectRateLimitStop } from "../shared/auto-resume";
import { providerRuntimeMetaSchema } from "../shared/provider-family";
import {
  CYBER_POLICY_FAILOVER_METADATA_KEY,
  ERROR_ACK_AT_METADATA_KEY,
  ERROR_RETRY_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  ROUTE_FAILOVER_MESSAGE_PREFIX,
  SMART_ROUTER_ROUTE_METADATA_KEY,
  parseLastErrorMetadata,
  parseRouteProvenance,
} from "../shared/route-metadata";
import { parseSmartRouterConfig } from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { AutoResumeCoordinator } from "./auto-resume";
import { CyberPolicyFailoverCoordinator } from "./cyber-policy-failover";
import { DecisionLogStore } from "./decision-log";
import { ErrorRetryCoordinator } from "./error-retry";
import { createFailureReporter } from "./failure-reporter";
import { OMP_DATABASE } from "./omp-auth";
import type { ProviderSwitchParams } from "./provider-switch";
import { SmartRouterUsageCache } from "./usage-cache";

const NOW = Date.parse("2026-12-20T10:00:00Z");
const HOUR = 3_600_000;

const REAL_CYBER_POLICY_ERROR =
  "[System Error] This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. If you’re doing authorized security work that requires more cyber permissive safeguards, apply for Daybreak access via https://platform.openai.com/settings/organization/status-and-access before retrying.\n\ncode: cyberPolicy";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function catalogEntry(
  id: string,
  models: Array<{ id: string; thinking?: string[] }>,
  modes: string[] = ["full-access", "default", "accept-edits", "plan"],
  overrides: { available?: boolean; disabled?: boolean } = {},
) {
  return {
    provider: id,
    id,
    label: id,
    available: overrides.available ?? true,
    disabled: overrides.disabled ?? false,
    models: models.map((m) => ({
      id: m.id,
      label: m.id,
      thinkingOptions: (m.thinking ?? ["low", "medium", "high", "xhigh"]).map((t) => ({
        id: t,
        label: t,
      })),
    })),
    modes: modes.map((modeId) => ({ id: modeId, label: modeId })),
    thinkingOptions: [],
  };
}

function antigravityReport(
  sourceId: string,
  geminiUsedPct = 20,
  partnerUsedPct = 20,
  observedAt = new Date(NOW).toISOString(),
): NormalizedUsageReport {
  return {
    sourceId,
    status: "available",
    planLabel: null,
    observedAt,
    balances: [],
    windows: [
      {
        id: "gemini-weekly",
        label: "Gemini Weekly",
        usedPct: geminiUsedPct,
        remainingPct: 100 - geminiUsedPct,
        resetsAt: new Date(NOW + 48 * HOUR).toISOString(),
      },
      {
        id: "gemini-5h",
        label: "Gemini 5h",
        usedPct: geminiUsedPct,
        remainingPct: 100 - geminiUsedPct,
        resetsAt: new Date(NOW + 3 * HOUR).toISOString(),
      },
      {
        id: "3p-weekly",
        label: "Partner Weekly",
        usedPct: partnerUsedPct,
        remainingPct: 100 - partnerUsedPct,
        resetsAt: new Date(NOW + 48 * HOUR).toISOString(),
      },
      {
        id: "3p-5h",
        label: "Partner 5h",
        usedPct: partnerUsedPct,
        remainingPct: 100 - partnerUsedPct,
        resetsAt: new Date(NOW + 3 * HOUR).toISOString(),
      },
    ],
  };
}

function claudeReport(sourceId = "claude", weeklyUsedPct = 15, sessionUsedPct = 10): NormalizedUsageReport {
  return {
    sourceId,
    status: "available",
    planLabel: "Max",
    observedAt: new Date(NOW).toISOString(),
    balances: [],
    windows: [
      {
        id: "weekly",
        label: "Weekly",
        usedPct: weeklyUsedPct,
        remainingPct: 100 - weeklyUsedPct,
        resetsAt: new Date(NOW + 72 * HOUR).toISOString(),
      },
      {
        id: "five_hour",
        label: "5h",
        usedPct: sessionUsedPct,
        remainingPct: 100 - sessionUsedPct,
        resetsAt: new Date(NOW + 4 * HOUR).toISOString(),
      },
    ],
  };
}

function codexReport(sourceId = "codex", weeklyUsedPct = 10, sessionUsedPct = 10): NormalizedUsageReport {
  return {
    sourceId,
    status: "available",
    planLabel: "Plus",
    observedAt: new Date(NOW).toISOString(),
    balances: [],
    windows: [
      {
        id: "weekly",
        label: "Weekly",
        usedPct: weeklyUsedPct,
        remainingPct: 100 - weeklyUsedPct,
        resetsAt: new Date(NOW + 96 * HOUR).toISOString(),
      },
      {
        id: "five_hour",
        label: "5h",
        usedPct: sessionUsedPct,
        remainingPct: 100 - sessionUsedPct,
        resetsAt: new Date(NOW + 4 * HOUR).toISOString(),
      },
    ],
  };
}

function ompUltraReport(usedPct = 15): NormalizedUsageReport {
  return {
    sourceId: "omp",
    ompGoogleUltra: true,
    status: "available",
    planLabel: null,
    observedAt: new Date(NOW).toISOString(),
    balances: [],
    windows: [
      {
        id: "monthly",
        label: "Monthly allowance",
        usedPct,
        remainingPct: 100 - usedPct,
        resetsAt: new Date(NOW + 15 * 24 * HOUR).toISOString(),
      },
    ],
  };
}

async function createHarness(options: {
  agent?: Record<string, unknown>;
  config?: ReturnType<typeof parseSmartRouterConfig>;
  catalog?: ReturnType<typeof catalogEntry>[];
  reports?: NormalizedUsageReport[];
  providerMeta?: Array<Record<string, unknown>>;
  disabledProviders?: Set<string>;
  timelineEntries?: unknown[];
  timelinePageExtra?: Record<string, unknown>;
  duringProbe?: () => void;
  switchError?: Error;
  checkAntigravityNoCredits?: (provider: string) => Promise<boolean>;
  workspaceBackground?: boolean;
}) {
  let now = NOW;
  const dir = await mkdtemp(join(tmpdir(), "smart-router-cyber-"));
  const metadata: Record<string, unknown> = {
    ...((options.agent?.metadata as Record<string, unknown> | undefined) ?? {}),
  };
  const agent = {
    id: "agent-codex-1",
    workspaceId: "ws-1",
    provider: "codex",
    model: "gpt-6.3-astra",
    currentModeId: "full-access",
    thinkingOptionId: "max",
    status: "idle",
    cwd: dir,
    title: "Code boundary audit",
    archivedAt: null as string | null,
    background: false,
    internal: false,
    activeTurn: null as { turnId: string } | null,
    lastUserMessageAt: new Date(NOW - 30_000).toISOString(),
    labels: {} as Record<string, string>,
    options: { service_tier: "priority" } as Record<string, unknown>,
    ...options.agent,
    metadata,
  };

  const switches: ProviderSwitchParams[] = [];
  const sends: string[] = [];
  const alerts: unknown[] = [];
  const entries = options.timelineEntries ?? [
    { turnId: "turn-1", timestamp: new Date(NOW - 20_000).toISOString(), item: { type: "user_message", text: "Audit boundary checks" } },
    { turnId: null, timestamp: new Date(NOW - 1_000).toISOString(), item: { type: "assistant_message", text: REAL_CYBER_POLICY_ERROR } },
  ];

  const handle = {
    refresh: async () => ({ agent: { ...agent, metadata: { ...metadata } } }),
    setMetadata: async (patch: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) delete metadata[k];
        else metadata[k] = v;
      }
    },
    send: async (text: string) => {
      sends.push(text);
    },
    timeline: {
      refetch: async () => ({
        entries,
        gap: false,
        hasOlder: false,
        startCursor: null,
        ...(options.timelinePageExtra ?? {}),
      }),
    },
  };

  const catalog = options.catalog ?? [
    catalogEntry("codex", [{ id: "gpt-6.3-astra", thinking: ["low", "medium", "high", "xhigh", "max"] }], ["full-access", "auto", "auto-review"]),
    catalogEntry("codex-alt", [{ id: "gpt-6.3-astra", thinking: ["low", "medium", "high", "xhigh", "max"] }], ["full-access", "auto", "auto-review"]),
    catalogEntry("antigravity", [
      { id: "gemini-4-neon", thinking: ["low", "medium", "high", "xhigh"] },
      { id: "claude-opus-5-5", thinking: ["low", "medium", "high"] },
    ]),
    catalogEntry("claude", [{ id: "claude-opus-5-5", thinking: ["low", "medium", "high", "max"] }], ["bypassPermissions", "acceptEdits", "default", "plan"]),
  ];

  const paseo = {
    agents: {
      ref: () => handle,
      list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false } }),
      subscribe: () => () => {},
    },
    workspaces: {
      ref: () => ({
        refresh: async () => ({ id: "ws-1", background: options.workspaceBackground ?? false }),
      }),
    },
    hosts: {
      list: async () => ({ self: { serverId: "srv-test" }, hosts: [] }),
    },
    providers: {
      snapshot: async () => ({ entries: catalog }),
    },
  };

  const parsedMeta = (options.providerMeta ?? [
    { id: "codex", label: "Codex", baseFamily: "codex" },
    { id: "codex-alt", label: "Codex Alt", baseFamily: "codex", isCustomProfile: true, authStatus: "authenticated" },
    { id: "antigravity", label: "Antigravity", baseFamily: "better-paseo-antigravity" },
    { id: "claude", label: "Claude", baseFamily: "claude" },
  ]).map((m) => {
    const parsed = providerRuntimeMetaSchema.parse(m);
    return parsed.id === "omp" ? { ...parsed, [OMP_DATABASE]: null } : parsed;
  });

  const reports = options.reports ?? [codexReport("codex"), codexReport("codex-alt"), antigravityReport("antigravity"), claudeReport("claude")];

  const usageCache = new SmartRouterUsageCache({
    now: () => now,
    statePath: join(dir, "usage-state.json"),
    readProviderMeta: async () => parsedMeta,
    readDisabledProviders: async () => options.disabledProviders ?? new Set<string>(),
    probeUsage: async () => { options.duringProbe?.(); return reports; },
  });

  const decisionLog = new DecisionLogStore(join(dir, "decisions.json"));
  const reporter = createFailureReporter({
    notifications: { send: async (n: unknown) => alerts.push(n) },
  } as never);

  const config = options.config ?? parseSmartRouterConfig({});
  const coordinator = new CyberPolicyFailoverCoordinator(reporter, {
    now: () => now,
    getConfig: () => options.config ?? config,
    usageCache,
    decisionLog,
    checkAntigravityNoCredits: options.checkAntigravityNoCredits,
    readDisabledProviders: async () => options.disabledProviders ?? new Set<string>(),
    switchProvider: async (params) => {
      if (options.switchError) throw options.switchError;
      switches.push(params);
      agent.provider = params.provider;
      agent.model = params.model;
      if (params.modeId) agent.currentModeId = params.modeId;
    },
  });

  const errorRetry = new ErrorRetryCoordinator(reporter, {
    now: () => now,
    indexPath: join(dir, "er.json"),
    legacyIndexPath: join(dir, "legacy-er.json"),
    getConfig: () => config,
    usageCache,
    checkDiskFreeBytes: async () => 20 * 1024 ** 3,
  });

  cleanups.push(async () => {
    usageCache.dispose();
    errorRetry.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  return {
    agent,
    metadata,
    paseo,
    reporter,
    coordinator,
    errorRetry,
    decisionLog,
    usageCache,
    switches,
    sends,
    alerts,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("cyberPolicy detection & error classification", () => {
  test("detects real OpenAI cyberPolicy / Daybreak errors across message, code, and timeline variants", () => {
    expect(
      detectCyberPolicyStop({
        outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR } },
        errorMessages: [],
      }),
    ).toMatchObject({ code: "cyberPolicy" });

    expect(
      detectCyberPolicyStop({
        outcome: { kind: "failed", error: { message: "Request rejected", code: "cyber_policy" } },
        errorMessages: [],
      }),
    ).toMatchObject({ code: "cyber_policy" });

    expect(
      detectCyberPolicyStop({
        outcome: { kind: "failed", error: { message: "Turn failed" } },
        errorMessages: [REAL_CYBER_POLICY_ERROR],
      }),
    ).not.toBeNull();

    expect(
      detectCyberPolicyStop({
        outcome: {
          kind: "failed",
          error: {
            message:
              "This content was flagged for possible cybersecurity risk. Apply for Daybreak access before retrying.",
          },
        },
        errorMessages: [],
      }),
    ).not.toBeNull();
  });

  test("ignores completed prose, canceled turns, compaction turns, and unrelated errors", () => {
    expect(
      detectCyberPolicyStop({
        outcome: { kind: "completed" },
        errorMessages: [REAL_CYBER_POLICY_ERROR],
      }),
    ).toBeNull();
    expect(
      detectCyberPolicyStop({
        outcome: { kind: "canceled", reason: "cyberPolicy" },
        errorMessages: [],
      }),
    ).toBeNull();
    expect(
      detectCyberPolicyStop({
        outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR } },
        errorMessages: [],
        isCompactionTurn: true,
      }),
    ).toBeNull();
    expect(
      detectCyberPolicyStop({
        outcome: { kind: "failed", error: { message: "HTTP 503 Service Unavailable" } },
        errorMessages: [],
      }),
    ).toBeNull();
  });

  test("classifyErrorForRetry and detectRateLimitStop never retry or rate-limit-wait on cyberPolicy", () => {
    const classified = classifyErrorForRetry({
      outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR, code: "cyberPolicy" } },
      provider: "codex",
      errorMessages: [],
      noticeMessages: [],
      hasAssistantText: false,
      hasToolResults: false,
      nowMs: NOW,
    });
    expect(classified).toMatchObject({ retryable: false, category: "non_retryable" });
    expect(classified).not.toHaveProperty("ignore", true);

    const rateLimit = detectRateLimitStop({
      outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR, code: "cyberPolicy" } },
      errorMessages: [],
      closingAssistantText: "",
      nowMs: NOW,
    });
    expect(rateLimit).toBeNull();
  });

  test("identifies OpenAI providers and models accurately", () => {
    expect(isOpenAiTarget("codex", "gpt-6.3-astra")).toBe(true);
    expect(isOpenAiTarget("codex-alt", "gpt-6.3-astra")).toBe(true);
    expect(isOpenAiTarget("antigravity", "gpt-oss-120b")).toBe(true);
    expect(isOpenAiTarget("omp", "openai-codex/gpt-6.3-astra")).toBe(true);
    expect(isOpenAiTarget("antigravity", "gemini-4-neon")).toBe(false);
    expect(isOpenAiTarget("claude", "claude-opus-5-5")).toBe(false);
    expect(isOpenAiTarget("omp", "google-ai-ultra/gemini-4-neon")).toBe(false);
  });

  test("continuation prompt stays neutral with zero policy-bypass or rephrasing instructions", () => {
    const prompt = buildCyberPolicyFailoverPrompt({
      fromProvider: "codex",
      fromModel: "gpt-6.3-astra",
      toProvider: "antigravity",
      toModel: "gemini-4-neon",
      routeName: "Bug",
    });
    expect(prompt).toContain("antigravity/gemini-4-neon");
    expect(prompt).toContain("cyberPolicy");
    expect(prompt).not.toMatch(/bypass|evade|obfuscat|rephrase|jailbreak|绕过|混淆|规避/i);
  });
});

describe("CyberPolicyFailoverCoordinator end-to-end failover", () => {
  test("stops Codex retries and switches a routed Codex session to healthy official antigravity/gemini-4-neon", async () => {
    const config = parseSmartRouterConfig({
      routes: [
        {
          id: "bug",
          name: "Bug",
          strategy: "priority",
          candidates: [
            { provider: "codex", model: "gpt-6.3-astra", modeId: "full-access", thinkingOptionId: "max", tier: "primary" },
            { provider: "codex-alt", model: "gpt-6.3-astra", modeId: "full-access", thinkingOptionId: "max", tier: "primary" },
            { provider: "antigravity", model: "gemini-4-neon", modeId: "full-access", thinkingOptionId: "xhigh", tier: "secondary" },
          ],
        },
      ],
      cluster: { disabledFamilies: ["claude"] },
    });

    const h = await createHarness({
      config,
      agent: {
        metadata: {
          [SMART_ROUTER_ROUTE_METADATA_KEY]: {
            routeId: "bug",
            routeName: "Bug",
            decidedAt: new Date(NOW - HOUR).toISOString(),
            provider: "codex",
            model: "gpt-6.3-astra",
            tier: "primary",
            reason: "primary_order",
            reasonSummary: "init",
            switches: [],
          },
        },
      },
    });

    const res = await h.coordinator.onTurnAfter(
      {
        agent: h.agent as never,
        turnId: "turn-1",
        outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR, code: "cyberPolicy" } },
      },
      h.paseo as never,
    );

    expect(res).toEqual({ handled: true });
    expect(h.sends).toHaveLength(0);
    expect(h.switches).toHaveLength(1);
    expect(h.switches[0]).toMatchObject({
      agentId: "agent-codex-1",
      provider: "antigravity",
      model: "gemini-4-neon",
      modeId: "full-access",
      thinkingOptionId: "xhigh",
    });
    expect(h.switches[0]!.messageId.startsWith(ROUTE_FAILOVER_MESSAGE_PREFIX)).toBe(true);
    expect(h.switches[0]!.providerOptions).toBeNull();

    expect(parseCyberPolicyFailoverRecord(h.metadata[CYBER_POLICY_FAILOVER_METADATA_KEY])).toMatchObject({
      turnId: "turn-1",
      fromProvider: "codex",
      fromModel: "gpt-6.3-astra",
      toProvider: "antigravity",
      toModel: "gemini-4-neon",
      count: 1,
    });
    expect(h.metadata[LAST_ERROR_METADATA_KEY]).toBeUndefined();
    expect(h.metadata[ERROR_ACK_AT_METADATA_KEY]).toBeTruthy();

    const routeProv = parseRouteProvenance(h.metadata[SMART_ROUTER_ROUTE_METADATA_KEY]);
    expect(routeProv?.switches).toHaveLength(1);
    expect(routeProv?.switches[0]).toMatchObject({
      fromProvider: "codex",
      toProvider: "antigravity",
      toModel: "gemini-4-neon",
      trigger: "cyber_policy_failover",
    });

    const decisions = await h.decisionLog.list(5);
    expect(decisions[0]).toMatchObject({
      kind: "failover",
      provider: "antigravity",
      model: "gemini-4-neon",
      fromProvider: "codex",
      reason: "mid_session_failover",
    });

    // Duplicate delivery for the same turnId must be idempotent (never double-switch).
    const dup = await h.coordinator.onTurnAfter(
      {
        agent: { ...h.agent, provider: "codex" } as never,
        turnId: "turn-1",
        outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR, code: "cyberPolicy" } },
      },
      h.paseo as never,
    );
    expect(dup.handled).toBe(true);
    expect(h.switches).toHaveLength(1);
  });

  test("switches an unrouted direct Codex session to healthy non-OpenAI slot, skipping disabled families and exhausted pools", async () => {
    const config = parseSmartRouterConfig({
      routes: [],
      cluster: { disabledFamilies: ["claude"] },
    });
    const h = await createHarness({
      config,
      agent: { currentModeId: "auto", thinkingOptionId: "max" },
      reports: [codexReport("codex"), antigravityReport("antigravity", 25, 100), claudeReport("claude")],
    });

    const res = await h.coordinator.onTurnAfter(
      {
        agent: h.agent as never,
        turnId: "turn-1",
        outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR } },
      },
      h.paseo as never,
    );

    expect(res).toEqual({ handled: true });
    expect(h.switches).toHaveLength(1);
    expect(h.switches[0]).toMatchObject({
      provider: "antigravity",
      model: "gemini-4-neon",
      // Preserves restrictive Codex `auto` as attended `default` (never escalates to full-access).
      modeId: "default",
      // Clamps Codex `max` to Antigravity's highest supported `xhigh`.
      thinkingOptionId: "xhigh",
    });
  });

  test("never selects exhausted weekly/5h non-OpenAI pools, Free plans, or metered API slots; reports non_retryable when none healthy", async () => {
    const config = parseSmartRouterConfig({
      routes: [
        {
          id: "bug",
          name: "Bug",
          strategy: "priority",
          candidates: [
            { provider: "codex", model: "gpt-6.3-astra", tier: "primary" },
            { provider: "codex-alt", model: "gpt-6.3-astra", tier: "primary" },
            { provider: "antigravity", model: "gemini-4-neon", tier: "secondary" },
            { provider: "claude", model: "claude-opus-5-5", tier: "secondary" },
          ],
        },
      ],
      policy: { weeklyCutoffPct: 95, sessionCutoffPct: 95, exhaustionBehavior: "allow_fallback_tier" },
    });

    const h = await createHarness({
      config,
      reports: [
        codexReport("codex", 10, 10),
        codexReport("codex-alt", 5, 5),
        antigravityReport("antigravity", 96, 98),
        { ...claudeReport("claude", 10, 10), billingHint: "metered" },
      ],
    });

    const res = await h.coordinator.onTurnAfter(
      {
        agent: h.agent as never,
        turnId: "turn-1",
        outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR, code: "cyberPolicy" } },
      },
      h.paseo as never,
    );

    expect(res).toEqual({ handled: true });
    expect(h.switches).toHaveLength(0);
    expect(readAgentErrorRetryState(h.metadata)).toBeNull();
    const lastErr = parseLastErrorMetadata(h.metadata[LAST_ERROR_METADATA_KEY]);
    expect(lastErr?.turnId).toBe("turn-1");
    expect(lastErr?.message).toContain("cyberPolicy");
    expect(lastErr?.retrySummary).toMatchObject({
      disposition: "non_retryable",
      category: "non_retryable",
      attempts: 0,
    });
  });

  test("enforces bounded anti-loop guard when a second cyberPolicy error occurs within cooldown", async () => {
    const h = await createHarness({
      agent: {
        provider: "codex-alt",
        model: "gpt-6.3-astra",
        metadata: {
          [CYBER_POLICY_FAILOVER_METADATA_KEY]: {
            at: new Date(NOW - 60_000).toISOString(),
            turnId: "turn-1",
            fromProvider: "codex",
            fromModel: "gpt-6.3-astra",
            toProvider: "antigravity",
            toModel: "gemini-4-neon",
            count: 1,
          },
        },
      },
      timelineEntries: [
        { turnId: "turn-2", timestamp: new Date(NOW - 5_000).toISOString(), item: { type: "user_message", text: "Continue" } },
      ],
    });

    const res = await h.coordinator.onTurnAfter(
      {
        agent: h.agent as never,
        turnId: "turn-2",
        outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR, code: "cyberPolicy" } },
      },
      h.paseo as never,
    );

    expect(res).toEqual({ handled: true });
    expect(h.switches).toHaveLength(0);
    const lastErr = parseLastErrorMetadata(h.metadata[LAST_ERROR_METADATA_KEY]);
    expect(lastErr?.retrySummary).toMatchObject({
      disposition: "non_retryable",
      category: "non_retryable",
    });

    // After cooldown expires, a second switch is still bounded by CYBER_POLICY_FAILOVER_MAX_SWITCHES.
    h.advance(CYBER_POLICY_FAILOVER_COOLDOWN_MS + 60_000);
    h.metadata[CYBER_POLICY_FAILOVER_METADATA_KEY] = {
      at: new Date(NOW - CYBER_POLICY_FAILOVER_COOLDOWN_MS - 60_000).toISOString(),
      turnId: "turn-1",
      fromProvider: "codex",
      fromModel: "gpt-6.3-astra",
      toProvider: "antigravity",
      toModel: "gemini-4-neon",
      count: 2,
    };
    const res2 = await h.coordinator.onTurnAfter(
      {
        agent: h.agent as never,
        turnId: "turn-3",
        outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR, code: "cyberPolicy" } },
      },
      h.paseo as never,
    );
    expect(res2).toEqual({ handled: true });
    expect(h.switches).toHaveLength(0);
  });

  test.each([94, 96])("strict failover enforces the non-expiring weekly line at %i percent", async used => {
    const h = await createHarness({
      agent: { labels: { "smart-router.no-credits-burn": "true" } },
      catalog: [catalogEntry("claude", [{ id: "claude-opus-5-6" }], ["bypassPermissions"])],
      reports: [claudeReport("claude", used)],
    });
    await h.coordinator.onTurnAfter({
      agent: h.agent as never, turnId: "turn-1",
      outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR, code: "cyberPolicy" } },
    }, h.paseo as never);
    expect(h.switches).toHaveLength(used < 95 ? 1 : 0);
  });

  test("strict failover tries the next eligible tier when G1 protection is absent", async () => {
    const checked: string[] = [];
    const h = await createHarness({
      agent: { labels: { "smart-router.no-credits-burn": "true" } },
      config: parseSmartRouterConfig({ routes: [{
        id: "work", name: "Work", strategy: "priority", candidates: [
          { provider: "antigravity", model: "gemini-4-neon", tier: "primary" },
          { provider: "claude", model: "claude-opus-5-6", tier: "secondary" },
        ],
      }] }),
      checkAntigravityNoCredits: async id => { checked.push(id); return false; },
    });
    await h.coordinator.onTurnAfter({
      agent: h.agent as never, turnId: "turn-1",
      outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR, code: "cyberPolicy" } },
    }, h.paseo as never);
    expect(checked).toContain("antigravity");
    expect(h.switches.map(s => s.provider)).toEqual(["claude"]);
  });

  test("blocks automatic cross-family switch when turn left an unsettled high-risk tool", async () => {
    const h = await createHarness({
      timelineEntries: [
        { turnId: "turn-1", timestamp: new Date(NOW - 20_000).toISOString(), item: { type: "user_message", text: "Deploy" } },
        {
          turnId: "turn-1",
          timestamp: new Date(NOW - 5_000).toISOString(),
          item: {
            type: "tool_call",
            callId: "call-1",
            name: "shell",
            status: "running",
            detail: { command: "git push origin main" },
          },
        },
      ],
    });

    const res = await h.coordinator.onTurnAfter(
      {
        agent: h.agent as never,
        turnId: "turn-1",
        outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR, code: "cyberPolicy" } },
      },
      h.paseo as never,
    );

    expect(res).toEqual({ handled: true });
    expect(h.switches).toHaveLength(0);
    const lastErr = parseLastErrorMetadata(h.metadata[LAST_ERROR_METADATA_KEY]);
    expect(lastErr?.retrySummary).toMatchObject({
      disposition: "side_effect_blocked",
      category: "side_effect_blocked",
      blockedTool: "shell: git push",
    });
  });

  test("does not silently switch an ineligible same-workspace child (e.g. cross-family reviewer) and ErrorRetry schedules zero retries", async () => {
    const h = await createHarness({
      agent: {
        labels: { "paseo.parent-agent-id": "parent-owner" },
      },
    });

    const cyberRes = await h.coordinator.onTurnAfter(
      {
        agent: h.agent as never,
        turnId: "turn-1",
        outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR, code: "cyberPolicy" } },
      },
      h.paseo as never,
    );
    expect(cyberRes).toEqual({ handled: false });
    expect(h.switches).toHaveLength(0);

    const retryRes = await h.errorRetry.onTurnAfter(
      {
        agent: h.agent as never,
        turnId: "turn-1",
        outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR, code: "cyberPolicy" } },
      },
      h.paseo as never,
    );
    expect(retryRes).toEqual({ handled: false });
    expect(readAgentErrorRetryState(h.metadata)).toBeNull();
    expect(h.metadata[ERROR_RETRY_METADATA_KEY]).toBeUndefined();
  });

  test("AutoResume never bounces a cyberPolicy-switched session back onto OpenAI/Codex on later quota limit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-cyber-ar-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const config = parseSmartRouterConfig({
      routes: [
        {
          id: "bug",
          name: "Bug",
          strategy: "priority",
          candidates: [
            { provider: "codex", model: "gpt-6.3-astra", modeId: "full-access", tier: "primary" },
            { provider: "antigravity", model: "gemini-4-neon", modeId: "full-access", tier: "secondary" },
            { provider: "omp", model: "google-ai-ultra/gemini-4-neon", modeId: "full", tier: "secondary" },
          ],
        },
      ],
      recovery: {
        enabled: true,
        routeFailoverEnabled: true,
        routeFailoverMinWaitMinutes: 30,
        botHandoffThresholdMinutes: 300,
      },
    });

    const h = await createHarness({
      config,
      agent: {
        provider: "antigravity",
        model: "gemini-4-neon",
        metadata: {
          [SMART_ROUTER_ROUTE_METADATA_KEY]: {
            routeId: "bug",
            routeName: "Bug",
            decidedAt: new Date(NOW - 2 * HOUR).toISOString(),
            provider: "codex",
            model: "gpt-6.3-astra",
            tier: "primary",
            reason: "primary_order",
            reasonSummary: "init",
            switches: [
              {
                at: new Date(NOW - HOUR).toISOString(),
                fromProvider: "codex",
                fromModel: "gpt-6.3-astra",
                toProvider: "antigravity",
                toModel: "gemini-4-neon",
                reason: "OpenAI cyberPolicy",
                trigger: "cyber_policy_failover",
              },
            ],
          },
          [CYBER_POLICY_FAILOVER_METADATA_KEY]: {
            at: new Date(NOW - HOUR).toISOString(),
            turnId: "turn-1",
            fromProvider: "codex",
            fromModel: "gpt-6.3-astra",
            toProvider: "antigravity",
            toModel: "gemini-4-neon",
            count: 1,
          },
        },
      },
      timelineEntries: [
        { turnId: "turn-2", timestamp: new Date(NOW - 10_000).toISOString(), item: { type: "user_message", text: "Continue task" } },
      ],
      catalog: [
        catalogEntry("codex", [{ id: "gpt-6.3-astra" }], ["full-access", "auto"]),
        catalogEntry("antigravity", [{ id: "gemini-4-neon" }], ["full-access", "default", "plan"]),
        catalogEntry("omp", [{ id: "google-ai-ultra/gemini-4-neon" }], ["full", "write", "ask"]),
      ],
      providerMeta: [
        { id: "codex", label: "Codex", baseFamily: "codex" },
        { id: "antigravity", label: "Antigravity", baseFamily: "better-paseo-antigravity" },
        { id: "omp", label: "OMP", baseFamily: "omp" },
      ],
    });

    const arSwitches: ProviderSwitchParams[] = [];
    const reports: NormalizedUsageReport[] = [
      codexReport("codex", 5, 5),
      antigravityReport("antigravity", 20, 20),
      ompUltraReport(15),
    ];
    // Exhaust antigravity 5h window for 2 hours while Codex is 95% free and OMP Ultra is healthy.
    reports[1]!.windows[1] = {
      id: "gemini-5h",
      label: "Gemini 5h",
      usedPct: 100,
      remainingPct: 0,
      resetsAt: new Date(NOW + 2 * HOUR).toISOString(),
    };

    const autoResume = new AutoResumeCoordinator(h.reporter, {
      indexPath: join(dir, "ar.json"),
      legacyIndexPath: join(dir, "legacy-ar.json"),
      now: () => NOW,
      getConfig: () => config,
      usageCache: h.usageCache,
      probeUsage: async () => reports,
      switchProvider: async (params) => {
        arSwitches.push(params);
      },
    });
    cleanups.push(async () => autoResume.dispose());

    await autoResume.onTurnAfter(
      {
        agent: h.agent as never,
        turnId: "turn-2",
        outcome: {
          kind: "failed",
          error: { message: "You have reached your 5-hour usage limit", code: "rate_limit_exceeded" },
        },
      },
      h.paseo as never,
    );

    // Must switch to OMP (non-OpenAI), NEVER bounce back to Codex!
    expect(arSwitches).toHaveLength(1);
    expect(arSwitches[0]?.provider).toBe("omp");
    expect(arSwitches[0]?.model).toBe("google-ai-ultra/gemini-4-neon");
  });

  test("skips mode-incompatible candidate (OMP on Plan mode) and switches to mode-preserving Antigravity Plan", async () => {
    const config = parseSmartRouterConfig({
      routes: [
        {
          id: "bug",
          name: "Bug",
          strategy: "priority",
          candidates: [
            { provider: "codex", model: "gpt-6.3-astra", tier: "primary" },
            { provider: "omp", model: "google-ai-ultra/gemini-4-neon", modeId: "full", tier: "secondary" },
            { provider: "antigravity", model: "gemini-4-neon", modeId: "full-access", tier: "secondary" },
          ],
        },
      ],
      cluster: { disabledFamilies: ["claude"] },
    });

    const h = await createHarness({
      config,
      agent: {
        currentModeId: "auto",
        options: { plan_mode: true },
        metadata: {
          [SMART_ROUTER_ROUTE_METADATA_KEY]: {
            routeId: "bug",
            routeName: "Bug",
            decidedAt: new Date(NOW - HOUR).toISOString(),
            provider: "codex",
            model: "gpt-6.3-astra",
            tier: "primary",
            reason: "primary_order",
            reasonSummary: "init",
            switches: [],
          },
        },
      },
      catalog: [
        catalogEntry("codex", [{ id: "gpt-6.3-astra" }], ["full-access", "auto"]),
        catalogEntry("omp", [{ id: "google-ai-ultra/gemini-4-neon" }], ["full", "write", "ask"]),
        catalogEntry("antigravity", [{ id: "gemini-4-neon" }], ["full-access", "default", "plan"]),
      ],
      providerMeta: [
        { id: "codex", label: "Codex", baseFamily: "codex" },
        { id: "omp", label: "OMP", baseFamily: "omp" },
        { id: "antigravity", label: "Antigravity", baseFamily: "better-paseo-antigravity" },
      ],
      reports: [codexReport("codex"), ompUltraReport(10), antigravityReport("antigravity", 20, 20)],
    });

    const res = await h.coordinator.onTurnAfter(
      {
        agent: h.agent as never,
        turnId: "turn-1",
        outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR, code: "cyberPolicy" } },
      },
      h.paseo as never,
    );

    expect(res).toEqual({ handled: true });
    expect(h.switches).toHaveLength(1);
    expect(h.switches[0]).toMatchObject({
      provider: "antigravity",
      model: "gemini-4-neon",
      modeId: "plan",
    });
  });

  test("rejects stale Antigravity reports and falls back to healthy Claude when allowed", async () => {
    const h = await createHarness({
      reports: [
        codexReport("codex"),
        antigravityReport("antigravity", 10, 10, new Date(NOW - 10 * 60_000).toISOString()),
        claudeReport("claude", 20, 15),
      ],
    });

    const res = await h.coordinator.onTurnAfter(
      {
        agent: h.agent as never,
        turnId: "turn-1",
        outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR, code: "cyberPolicy" } },
      },
      h.paseo as never,
    );

    expect(res).toEqual({ handled: true });
    expect(h.switches).toHaveLength(1);
    expect(h.switches[0]).toMatchObject({
      provider: "claude",
      model: "claude-opus-5-5",
      modeId: "bypassPermissions",
    });
  });

  test("reports non_retryable when switchProvider fails or routeFailoverEnabled is false", async () => {
    const hFail = await createHarness({
      switchError: new Error("provider unavailable"),
    });
    const resFail = await hFail.coordinator.onTurnAfter(
      {
        agent: hFail.agent as never,
        turnId: "turn-1",
        outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR, code: "cyberPolicy" } },
      },
      hFail.paseo as never,
    );
    expect(resFail).toEqual({ handled: true });
    expect(parseLastErrorMetadata(hFail.metadata[LAST_ERROR_METADATA_KEY])?.retrySummary).toMatchObject({
      disposition: "non_retryable",
      category: "non_retryable",
    });

    const hDisabled = await createHarness({
      config: parseSmartRouterConfig({ recovery: { routeFailoverEnabled: false } }),
    });
    const resDisabled = await hDisabled.coordinator.onTurnAfter(
      {
        agent: hDisabled.agent as never,
        turnId: "turn-1",
        outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR, code: "cyberPolicy" } },
      },
      hDisabled.paseo as never,
    );
    expect(resDisabled).toEqual({ handled: true });
    expect(hDisabled.switches).toHaveLength(0);
    expect(parseLastErrorMetadata(hDisabled.metadata[LAST_ERROR_METADATA_KEY])?.retrySummary).toMatchObject({
      disposition: "non_retryable",
      category: "non_retryable",
    });
  });

  test("serializes concurrent turn.after deliveries and switches exactly once", async () => {
    const h = await createHarness({});
    const run = () =>
      h.coordinator.onTurnAfter(
        {
          agent: h.agent as never,
          turnId: "turn-1",
          outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR, code: "cyberPolicy" } },
        },
        h.paseo as never,
      );
    const results = await Promise.all([run(), run()]);
    expect(results).toEqual([{ handled: true }, { handled: true }]);
    expect(h.switches).toHaveLength(1);
  });

  test("ErrorRetryCoordinator classifies [System Error]-only cyberPolicy timeline payload as non_retryable with zero retries", async () => {
    const h = await createHarness({
      timelineEntries: [
        { turnId: "turn-1", timestamp: new Date(NOW - 20_000).toISOString(), item: { type: "user_message", text: "Audit checks" } },
        { turnId: null, timestamp: new Date(NOW - 1_000).toISOString(), item: { type: "assistant_message", text: REAL_CYBER_POLICY_ERROR } },
      ],
    });
    const res = await h.errorRetry.onTurnAfter(
      {
        agent: h.agent as never,
        turnId: "turn-1",
        outcome: { kind: "failed", error: { message: "Turn failed" } },
      },
      h.paseo as never,
    );
    expect(res).toEqual({ handled: true });
    expect(readAgentErrorRetryState(h.metadata)).toBeNull();
    expect(h.sends).toHaveLength(0);
    expect(parseLastErrorMetadata(h.metadata[LAST_ERROR_METADATA_KEY])?.retrySummary).toMatchObject({
      disposition: "non_retryable",
      category: "non_retryable",
      attempts: 0,
    });
  });

  test("direct Codex session uses configured non-OpenAI route pool before raw catalog order", async () => {
    const config = parseSmartRouterConfig({
      routes: [
        {
          id: "feature",
          name: "Feature",
          strategy: "priority",
          candidates: [
            { provider: "claude", model: "claude-opus-5-5", modeId: "bypassPermissions", thinkingOptionId: "high", tier: "primary" },
            { provider: "antigravity", model: "gemini-4-neon", modeId: "full-access", thinkingOptionId: "xhigh", tier: "secondary" },
          ],
        },
      ],
    });
    const h = await createHarness({ config });
    const res = await h.coordinator.onTurnAfter(
      {
        agent: h.agent as never,
        turnId: "turn-1",
        outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR, code: "cyberPolicy" } },
      },
      h.paseo as never,
    );
    expect(res).toEqual({ handled: true });
    expect(h.switches).toHaveLength(1);
    expect(h.switches[0]).toMatchObject({
      provider: "claude",
      model: "claude-opus-5-5",
      modeId: "bypassPermissions",
      thinkingOptionId: "high",
    });
  });

  test("ignores stale prior-turn [System Error] rows on autonomous non-OpenAI turns and preserves ErrorRetry transport retry (P2 & P3)", async () => {
    const timelineEntries = [
      {
        turnId: null,
        timestamp: new Date(NOW - 60_000).toISOString(),
        item: { type: "assistant_message", text: REAL_CYBER_POLICY_ERROR },
      },
      {
        turnId: "autonomous-2",
        timestamp: new Date(NOW - 2_000).toISOString(),
        item: { type: "tool_call", callId: "c1", name: "read_file", status: "completed" },
      },
    ];
    const h = await createHarness({
      agent: {
        provider: "antigravity",
        model: "gemini-4-neon",
        currentModeId: "full-access",
      },
      timelineEntries,
    });

    const outcome = {
      kind: "failed" as const,
      error: { message: "stream disconnected unexpectedly: connection reset by peer" },
    };

    const cyberRes = await h.coordinator.onTurnAfter(
      { agent: h.agent as never, turnId: "autonomous-2", outcome },
      h.paseo as never,
    );
    expect(cyberRes).toEqual({ handled: false });
    expect(h.switches).toHaveLength(0);

    const retryRes = await h.errorRetry.onTurnAfter(
      { agent: h.agent as never, turnId: "autonomous-2", outcome },
      h.paseo as never,
    );
    expect(retryRes).toEqual({ handled: true });
    expect(readAgentErrorRetryState(h.metadata)).toMatchObject({
      category: "transport_disconnect",
      status: "waiting",
      attempts: 0,
    });
  });

  test("never triggers cyberPolicy failover on a non-OpenAI source session even if error text mentions cyberPolicy", async () => {
    const h = await createHarness({
      agent: {
        provider: "antigravity",
        model: "gemini-4-neon",
        currentModeId: "full-access",
      },
      timelineEntries: [
        { turnId: "turn-1", timestamp: new Date(NOW - 10_000).toISOString(), item: { type: "user_message", text: "Check logs" } },
      ],
    });

    const res = await h.coordinator.onTurnAfter(
      {
        agent: h.agent as never,
        turnId: "turn-1",
        outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR, code: "cyberPolicy" } },
      },
      h.paseo as never,
    );
    expect(res).toEqual({ handled: false });
    expect(h.switches).toHaveLength(0);
  });

  test("unconditionally excludes Free-plan non-OpenAI slots even when host policy disables excludeFreePlans", async () => {
    const config = parseSmartRouterConfig({
      policy: { excludeFreePlans: false },
      cluster: { disabledFamilies: ["claude"] },
    });
    const h = await createHarness({
      config,
      reports: [
        codexReport("codex", 10, 10),
        { ...antigravityReport("antigravity", 10, 10), planLabel: "Free" },
        claudeReport("claude", 10, 10),
      ],
    });

    const res = await h.coordinator.onTurnAfter(
      {
        agent: h.agent as never,
        turnId: "turn-1",
        outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR, code: "cyberPolicy" } },
      },
      h.paseo as never,
    );

    expect(res).toEqual({ handled: true });
    expect(h.switches).toHaveLength(0);
    expect(parseLastErrorMetadata(h.metadata[LAST_ERROR_METADATA_KEY])?.retrySummary).toMatchObject({
      disposition: "non_retryable",
      category: "non_retryable",
    });
  });

  test("recover() catches a recent missed cyberPolicy failure after plugin reload and switches to healthy non-OpenAI slot", async () => {
    const h = await createHarness({
      agent: {
        provider: "codex",
        model: "gpt-6.3-astra",
        status: "idle",
        attentionReason: "error",
        attentionTimestamp: new Date(NOW - 5_000).toISOString(),
        lastError: REAL_CYBER_POLICY_ERROR,
        lastUserMessageAt: new Date(NOW - 30_000).toISOString(),
      },
      timelineEntries: [
        { turnId: "turn-1", timestamp: new Date(NOW - 30_000).toISOString(), item: { type: "user_message", text: "Audit checks" } },
        { turnId: null, timestamp: new Date(NOW - 5_000).toISOString(), item: { type: "assistant_message", text: REAL_CYBER_POLICY_ERROR } },
      ],
    });

    await h.coordinator.recover(h.paseo as never);
    expect(h.switches).toHaveLength(1);
    expect(h.switches[0]).toMatchObject({
      agentId: "agent-codex-1",
      provider: "antigravity",
      model: "gemini-4-neon",
    });
    expect(parseCyberPolicyFailoverRecord(h.metadata[CYBER_POLICY_FAILOVER_METADATA_KEY])).toMatchObject({
      fromProvider: "codex",
      toProvider: "antigravity",
      count: 1,
    });
  });

  test("ignores stale prior-turn [System Error] rows even on an OpenAI autonomous turn and preserves ErrorRetry transport retry", async () => {
    const timelineEntries = [
      {
        turnId: null,
        timestamp: new Date(NOW - 60_000).toISOString(),
        item: { type: "assistant_message", text: REAL_CYBER_POLICY_ERROR },
      },
      {
        turnId: "autonomous-2",
        timestamp: new Date(NOW - 2_000).toISOString(),
        item: { type: "tool_call", callId: "c1", name: "read_file", status: "completed" },
      },
    ];
    const h = await createHarness({
      agent: {
        provider: "codex",
        model: "gpt-6.3-astra",
      },
      timelineEntries,
    });

    const outcome = {
      kind: "failed" as const,
      error: { message: "stream disconnected unexpectedly: connection reset by peer" },
    };

    const cyberRes = await h.coordinator.onTurnAfter(
      { agent: h.agent as never, turnId: "autonomous-2", outcome },
      h.paseo as never,
    );
    expect(cyberRes).toEqual({ handled: false });
    expect(h.switches).toHaveLength(0);

    const retryRes = await h.errorRetry.onTurnAfter(
      { agent: h.agent as never, turnId: "autonomous-2", outcome },
      h.paseo as never,
    );
    expect(retryRes).toEqual({ handled: true });
    expect(readAgentErrorRetryState(h.metadata)).toMatchObject({
      category: "transport_disconnect",
      status: "waiting",
      attempts: 0,
    });
  });

  test("recover() skips stale (>10m), acknowledged, or non-OpenAI errors", async () => {
    const hStale = await createHarness({
      agent: {
        provider: "codex",
        model: "gpt-6.3-astra",
        attentionReason: "error",
        attentionTimestamp: new Date(NOW - 15 * 60_000).toISOString(),
        lastError: REAL_CYBER_POLICY_ERROR,
        lastUserMessageAt: new Date(NOW - 20 * 60_000).toISOString(),
      },
    });
    await hStale.coordinator.recover(hStale.paseo as never);
    expect(hStale.switches).toHaveLength(0);

    const hAcked = await createHarness({
      agent: {
        provider: "codex",
        model: "gpt-6.3-astra",
        attentionReason: "error",
        attentionTimestamp: new Date(NOW - 10_000).toISOString(),
        lastError: REAL_CYBER_POLICY_ERROR,
        lastUserMessageAt: new Date(NOW - 30_000).toISOString(),
        metadata: { [ERROR_ACK_AT_METADATA_KEY]: new Date(NOW - 5_000).toISOString() },
      },
    });
    await hAcked.coordinator.recover(hAcked.paseo as never);
    expect(hAcked.switches).toHaveLength(0);

    const hNonOpenAi = await createHarness({
      agent: {
        provider: "antigravity",
        model: "gemini-4-neon",
        attentionReason: "error",
        attentionTimestamp: new Date(NOW - 5_000).toISOString(),
        lastError: REAL_CYBER_POLICY_ERROR,
        lastUserMessageAt: new Date(NOW - 30_000).toISOString(),
      },
    });
    await hNonOpenAi.coordinator.recover(hNonOpenAi.paseo as never);
    expect(hNonOpenAi.switches).toHaveLength(0);
  });
});

test.each(["switch", "family"])("probe invalidation revokes %s authorization", async kind => {
  const opts = {
    config: parseSmartRouterConfig({ routes: [] }),
    reports: [codexReport(), claudeReport()],
    duringProbe: () => {
      opts.config = parseSmartRouterConfig({ routes: [], ...(kind === "switch"
        ? { recovery: { routeFailoverEnabled: false } } : { cluster: { disabledFamilies: ["claude"] } }) });
    },
  };
  const h = await createHarness(opts);
  await h.coordinator.onTurnAfter({
    agent: h.agent as never, turnId: "turn-1",
    outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR } },
  }, h.paseo as never);
  expect(h.switches).toHaveLength(0);
});

test("review independence survives reload, remote parents, multi-turn review prompts, and missing role labels", async () => {
  const googleOnlyCatalog = [
    catalogEntry("codex", [{ id: "gpt-6.3-astra", thinking: ["low", "medium", "high", "xhigh", "max"] }], ["full-access", "auto", "auto-review"]),
    catalogEntry("antigravity", [{ id: "gemini-4-neon", thinking: ["low", "medium", "high", "xhigh"] }]),
  ];
  for (const labels of [
    { "workflow.role": "judge" }, { "workflow.role": "verifier" }, { "workflow.role": "reviewer" },
    { "paseo.parent-agent-id": "owner", "paseo.parent-server-id": "remote" },
    { "workflow.producer-family": "gemini" }, { familyLocked: "true" },
  ]) {
    const h = await createHarness({
      // Leave only the producer family (Google/Gemini) in catalog when testing producer-family exhaustion block.
      catalog: labels["workflow.producer-family"] ? googleOnlyCatalog : undefined,
      agent: {
        labels, attentionReason: "error", attentionTimestamp: new Date(NOW - 5000).toISOString(),
        lastError: REAL_CYBER_POLICY_ERROR,
      },
    });
    await h.coordinator.recover(h.paseo as never);
    expect(h.switches).toHaveLength(0);
    expect(h.metadata[LAST_ERROR_METADATA_KEY]).toMatchObject({
      retrySummary: { disposition: "non_retryable", policyReason: expect.any(String) },
    });
  }

  // Multi-turn prompt-only review (turn 1 has review prompt, turn 2 hits cyberPolicy) stays locked.
  const multiTurn = await createHarness({
    agent: { title: "PR #194", labels: {} },
    timelineEntries: [
      { turnId: "turn-2", timestamp: new Date(NOW - 10_000).toISOString(), item: { type: "user_message", text: "Also inspect server/auth.ts." } },
      { turnId: "turn-2", timestamp: new Date(NOW - 1_000).toISOString(), item: { type: "assistant_message", text: REAL_CYBER_POLICY_ERROR } },
    ],
  });
  const origRefetch = multiTurn.paseo.agents.ref().timeline.refetch;
  multiTurn.paseo.agents.ref().timeline.refetch = async (opts?: { direction?: string }) => {
    if (opts?.direction === "before") {
      return {
        entries: [{ turnId: "turn-1", timestamp: new Date(NOW - 60_000).toISOString(), item: { type: "user_message", text: "Review this diff for correctness and security bugs." } }],
        gap: false,
        hasOlder: false,
        startCursor: null,
      };
    }
    const tail = await origRefetch();
    return { ...tail, hasOlder: true, startCursor: { epoch: "e1", seq: 10 } };
  };
  await multiTurn.coordinator.onTurnAfter({
    agent: multiTurn.agent as never, turnId: "turn-2",
    outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR } },
  }, multiTurn.paseo as never);
  expect(multiTurn.switches).toHaveLength(0);
  expect(multiTurn.metadata[LAST_ERROR_METADATA_KEY]).toMatchObject({
    retrySummary: { disposition: "non_retryable", policyReason: expect.stringContaining("Review independence") },
  });
});

test("an unlabeled child cannot fail over to its producer across workspaces, but can switch to another independent family", async () => {
  // When only the producer family (Google/Gemini) is available, failover blocks and alerts owner.
  const googleOnlyCatalog = [
    catalogEntry("codex", [{ id: "gpt-6.3-astra", thinking: ["low", "medium", "high", "xhigh", "max"] }], ["full-access", "auto", "auto-review"]),
    catalogEntry("antigravity", [{ id: "gemini-4-neon", thinking: ["low", "medium", "high", "xhigh"] }]),
  ];
  const blocked = await createHarness({
    catalog: googleOnlyCatalog,
    agent: { labels: { "paseo.parent-agent-id": "owner" } },
  });
  const blockedRef = blocked.paseo.agents.ref;
  const blockedPaseo = { ...blocked.paseo, agents: { ...blocked.paseo.agents, ref: (id: string) => id === "owner"
    ? { refresh: async () => ({ agent: { id, workspaceId: "other", provider: "antigravity", model: "gemini-4-neon" } }) }
    : blockedRef() } };
  await blocked.coordinator.onTurnAfter({
    agent: blocked.agent as never, turnId: "turn-1",
    outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR } },
  }, blockedPaseo as never);
  expect(blocked.switches).toHaveLength(0);
  expect(blocked.alerts[0]).toMatchObject({ open: { agentId: "owner" } });

  // Paired availability: when an independent third family (Anthropic) is healthy, skip producer (Google/Gemini) and switch to independent family.
  const allowed = await createHarness({
    agent: { title: "Fix parser bug", labels: { "paseo.parent-agent-id": "owner" } },
    timelineEntries: [
      { turnId: "turn-1", timestamp: new Date(NOW - 20_000).toISOString(), item: { type: "user_message", text: "Fix parser bug in utils.ts" } },
      { turnId: null, timestamp: new Date(NOW - 1_000).toISOString(), item: { type: "assistant_message", text: REAL_CYBER_POLICY_ERROR } },
    ],
  });
  const allowedRef = allowed.paseo.agents.ref;
  const allowedPaseo = { ...allowed.paseo, agents: { ...allowed.paseo.agents, ref: (id: string) => id === "owner"
    ? { refresh: async () => ({ agent: { id, workspaceId: "other", provider: "antigravity", model: "gemini-4-neon" } }) }
    : allowedRef() } };
  await allowed.coordinator.onTurnAfter({
    agent: allowed.agent as never, turnId: "turn-1",
    outcome: { kind: "failed", error: { message: REAL_CYBER_POLICY_ERROR } },
  }, allowedPaseo as never);
  expect(allowed.switches).toHaveLength(1);
  expect(allowed.switches[0]?.model).toContain("claude");
});
