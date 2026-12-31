import { describe, expect, jest, test } from "bun:test";
import * as fc from "fast-check";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decideRateLimitRecovery,
  detectRateLimitStop,
  evaluateUsageReadiness,
  formatBadgeLabel,
  readAgentAutoResumeState,
  selectApplicableWindows,
} from "../shared/auto-resume";
import { resolveModelFamily, type ProviderRuntimeMeta } from "../shared/provider-family";
import {
  AUTO_RESUME_METADATA_KEY,
  RECOVERY_SWITCHES_METADATA_KEY,
  SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY,
  SMART_ROUTER_ROUTE_METADATA_KEY,
  classifySessionOrigin,
  parseRecoverySwitches,
} from "../shared/route-metadata";
import { isCreditsBurnReportFresh } from "../shared/routing-engine";
import {
  normalizeSmartRouterConfigForWrite,
  parseSmartRouterConfig,
  resolveEffectiveRouteWaitPolicy,
  resolveUnifiedWaitMinutes,
} from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { readAgentErrorRetryState } from "../shared/error-retry";
import { installRecoveryClock } from "../tests/recovery-clock";
import { hasAntigravityNoCreditsLaunch } from "./account-identity";
import { ErrorRetryCoordinator } from "./error-retry";
import { InterruptedTasksCoordinator } from "./interrupted-tasks";
import { recoveryHeadline } from "../client/recovery-model";
import { AutoResumeCoordinator, type BotHandoffParams } from "./auto-resume";
import { CooldownStore } from "./cooldown-store";
import { CyberPolicyFailoverCoordinator } from "./cyber-policy-failover";
import { DecisionLogStore } from "./decision-log";
import type { FailureReporter } from "./failure-reporter";
import { PiFallbackCoordinator } from "./pi-fallback";
import type { ProviderSwitchParams } from "./provider-switch";
import { createAgentRecoveryLock } from "./recovery-switches";
import { enforceStrictNoCreditsBurnAtOpen, handleAgentCreateBefore } from "./route-hook";
import { createSwitchAgentProviderTool, executeAuthorizedLocalSwitch } from "./switch-tool";
import { SmartRouterUsageCache } from "./usage-cache";

const NOW = Date.parse("2026-12-23T00:12:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;

function makeMeta(overrides: Partial<ProviderRuntimeMeta> & { id: string }): ProviderRuntimeMeta {
  const baseFamily =
    overrides.baseFamily ??
    (overrides.id.startsWith("codex")
      ? "codex"
      : overrides.id.startsWith("claude")
        ? "claude"
        : overrides.id.startsWith("antigravity") || overrides.id.startsWith("better-paseo-antigravity")
          ? "better-paseo-antigravity"
          : overrides.id === "omp"
            ? "omp"
            : "other");
  return {
    label: overrides.label ?? overrides.id,
    extendsProvider: overrides.extendsProvider ?? null,
    baseFamily,
    enabled: true,
    isCustomProfile: overrides.isCustomProfile ?? false,
    billingMode: "subscription",
    hasApiKeyEnv: false,
    baseUrlHost: null,
    isolatedHomePath: null,
    authStatus: "authenticated",
    accountLabel: null,
    ...overrides,
  };
}

function makeReport(
  sourceId: string,
  windows: NormalizedUsageReport["windows"],
  extra: Partial<NormalizedUsageReport> = {},
): NormalizedUsageReport {
  return {
    sourceId,
    status: "available",
    planLabel: "Pro",
    observedAt: new Date(NOW).toISOString(),
    windows,
    balances: [],
    ...extra,
  };
}

function createHarness(options: {
  agent?: Record<string, unknown>;
  timelinePages?: Array<{ entries: unknown[]; gap?: boolean; error?: boolean; hasOlder?: boolean; startCursor?: string | null }>;
  catalog?: Array<{
    provider: string;
    label: string;
    available: boolean;
    disabled?: boolean;
    models: Array<{ id: string; label?: string; thinkingOptions?: Array<{ id: string; label?: string }> }>;
    modes: Array<{ id: string; label?: string; isUnattended?: boolean }>;
  }>;
}) {
  const agent = {
    id: "agent-policy-1",
    workspaceId: "ws-1",
    provider: "claude",
    model: "claude-opus-5-6",
    currentModeId: "bypassPermissions",
    thinkingOptionId: "high",
    status: "idle",
    cwd: "/tmp/repo",
    title: "Design polish",
    archivedAt: null,
    background: false,
    internal: false,
    activeTurn: null,
    lastUserMessageAt: new Date(NOW - 2 * MIN).toISOString(),
    labels: {} as Record<string, string>,
    metadata: {} as Record<string, unknown>,
    options: {} as Record<string, unknown>,
    ...options.agent,
  };

  const pages = options.timelinePages ?? [
    {
      entries: [
        { turnId: "turn-1", timestamp: new Date(NOW - MIN).toISOString(), item: { type: "user_message", text: "go" } },
      ],
      gap: false,
      hasOlder: false,
      startCursor: null,
    },
  ];
  const failures: Array<{ message: string; retrySummary?: unknown }> = [];
  const sends: Array<{ text: string; messageId?: string }> = [];

  const handle = {
    refresh: async () => ({
      agent: {
        ...agent,
        labels: { ...agent.labels },
        metadata: structuredClone(agent.metadata),
        options: { ...agent.options },
      },
    }),
    setMetadata: async (patch: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) delete agent.metadata[k];
        else agent.metadata[k] = structuredClone(v);
      }
    },
    setOptions: async (patch: Record<string, unknown>) => {
      Object.assign(agent.options, patch);
    },
    send: async (text: string, opts?: { messageId?: string }) => {
      sends.push({ text, messageId: opts?.messageId });
    },
    timeline: {
      refetch: async (req?: { direction?: string; cursor?: string }) => {
        if (req?.direction === "before" && req.cursor) {
          const idx = Number(req.cursor.replace("page-", ""));
          return pages[idx] ?? { entries: [], gap: false, hasOlder: false, startCursor: null };
        }
        return pages[0]!;
      },
    },
  };

  const defaultCatalog = options.catalog ?? [
    {
      provider: "claude",
      label: "Claude",
      available: true,
      models: [{ id: "claude-opus-5-6", thinkingOptions: [{ id: "high" }] }],
      modes: [{ id: "bypassPermissions", isUnattended: true }, { id: "default" }, { id: "plan" }],
    },
    {
      provider: "antigravity",
      label: "Antigravity",
      available: true,
      models: [
        { id: "gemini-4-neon", thinkingOptions: [{ id: "high" }, { id: "xhigh" }] },
        { id: "claude-opus-5-5", thinkingOptions: [{ id: "high" }] },
      ],
      modes: [{ id: "full-access", isUnattended: true }, { id: "default" }, { id: "plan" }],
    },
    {
      provider: "omp",
      label: "Oh My Pi",
      available: true,
      models: [{ id: "google-ai-ultra/gemini-4-neon", thinkingOptions: [{ id: "high" }, { id: "xhigh" }] }],
      modes: [{ id: "full", isUnattended: true }, { id: "ask" }],
    },
    {
      provider: "codex",
      label: "Codex",
      available: true,
      models: [{ id: "gpt-6.3-astra", thinkingOptions: [{ id: "high" }, { id: "xhigh" }, { id: "max" }] }],
      modes: [{ id: "full-access", isUnattended: true }, { id: "auto" }, { id: "auto-review" }],
    },
    {
      provider: "codex-secondary",
      label: "Codex · secondary",
      available: true,
      models: [{ id: "gpt-6.3-astra", thinkingOptions: [{ id: "high" }, { id: "xhigh" }, { id: "max" }] }],
      modes: [{ id: "full-access", isUnattended: true }, { id: "auto" }, { id: "auto-review" }],
    },
  ];

  const paseo = {
    agents: {
      ref: () => handle,
      list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false } }),
      subscribe: () => () => {},
    },
    workspaces: {
      ref: () => ({ refresh: async () => ({ id: "ws-1", background: false }) }),
    },
    hosts: {
      list: async () => ({ self: { serverId: "srv-m6" }, hosts: [] }),
    },
    providers: {
      snapshot: async () => ({ providers: defaultCatalog }),
    },
  };

  const reporter: FailureReporter = {
    reportFailure: async (_a, _turnId, message, _paseo, opts) => {
      failures.push({ message, retrySummary: opts?.retrySummary });
    },
  };

  return { agent, handle, paseo, reporter, failures, sends };
}

describe("Red-First: schema compatibility, unified threshold, and per-route failover policy", () => {
  test("unifies wait threshold around routeFailoverMinWaitMinutes (including 0) and projects rollback-safe botHandoff >= 30", () => {
    const legacy = parseSmartRouterConfig({
      recovery: { routeFailoverMinWaitMinutes: 30, botHandoffThresholdMinutes: 300 },
    });
    expect(resolveUnifiedWaitMinutes(legacy.recovery)).toBe(30);

    const immediate = parseSmartRouterConfig({
      recovery: { routeFailoverMinWaitMinutes: 0, botHandoffThresholdMinutes: 300 },
    });
    expect(resolveUnifiedWaitMinutes(immediate.recovery)).toBe(0);
    const writtenImmediate = normalizeSmartRouterConfigForWrite(immediate);
    expect(writtenImmediate.recovery.routeFailoverMinWaitMinutes).toBe(0);
    expect(writtenImmediate.recovery.botHandoffThresholdMinutes).toBe(30);

    const fifty = parseSmartRouterConfig({
      routes: [
        {
          id: "design",
          name: "Design / UI",
          failoverPolicy: { mode: "wait_only" },
          candidates: [{ provider: "claude", model: "claude-opus-5-6", tier: "primary" }],
        },
        {
          id: "feature",
          name: "Feature",
          failoverPolicy: { mode: "inherit" },
          candidates: [{ provider: "antigravity", model: "gemini-4-neon", tier: "primary" }],
        },
        {
          id: "bug",
          name: "Bug",
          failoverPolicy: { mode: "custom", minWaitMinutes: 90 },
          candidates: [{ provider: "codex", model: "gpt-6.3-astra", tier: "primary" }],
        },
      ],
      recovery: { routeFailoverMinWaitMinutes: 50 },
    });

    expect(resolveEffectiveRouteWaitPolicy(fifty.routes[0], fifty.recovery)).toEqual({ kind: "wait_only" });
    expect(resolveEffectiveRouteWaitPolicy(fifty.routes[1], fifty.recovery)).toEqual({
      kind: "threshold",
      minutes: 50,
    });
    expect(resolveEffectiveRouteWaitPolicy(fifty.routes[2], fifty.recovery)).toEqual({
      kind: "threshold",
      minutes: 90,
    });

    const written = normalizeSmartRouterConfigForWrite(fifty);
    expect(written.recovery.botHandoffThresholdMinutes).toBe(50);
    expect(written.routes[0]?.failoverPolicy).toEqual({ mode: "wait_only" });
    expect(written.routes[1]?.failoverPolicy).toBeUndefined();
    expect(written.routes[2]?.failoverPolicy).toEqual({ mode: "custom", minWaitMinutes: 90 });
  });

  test("classifies session origin without truthiness traps (false vs 'off' vs deleted route)", () => {
    const routes = parseSmartRouterConfig({
      routes: [{ id: "feature", name: "Feature", candidates: [] }],
    }).routes;
    const baseProv = {
      routeId: "feature",
      routeName: "Feature",
      decidedAt: new Date(NOW).toISOString(),
      provider: "antigravity",
      model: "gemini-4-neon",
      tier: "primary",
      reason: "primary_order",
      reasonSummary: "ok",
      switches: [],
    };
    expect(classifySessionOrigin({ [SMART_ROUTER_ROUTE_METADATA_KEY]: baseProv }, routes).kind).toBe("routed_active");
    expect(
      classifySessionOrigin(
        { [SMART_ROUTER_ROUTE_METADATA_KEY]: { ...baseProv, routeId: "deleted-route" } },
        routes,
      ).kind,
    ).toBe("routed_missing");
    expect(classifySessionOrigin({ [SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]: false }, routes).kind).toBe(
      "direct_opted_out",
    );
    expect(classifySessionOrigin({ [SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]: "off" }, routes).kind).toBe(
      "direct_opted_out",
    );
    expect(
      classifySessionOrigin(
        {
          [SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]: {
            fromProvider: "codex",
            toProvider: "codex-secondary",
            reason: "5h",
            at: new Date(NOW).toISOString(),
          },
        },
        routes,
      ).kind,
    ).toBe("direct_rerouted");
    expect(classifySessionOrigin({}, routes).kind).toBe("direct_native");
  });

  test("resolves model family independently of carrier provider (Antigravity Claude vs Gemini)", () => {
    expect(resolveModelFamily("antigravity", "gemini-4-neon")).toBe("google");
    expect(resolveModelFamily("antigravity", "claude-opus-5-5")).toBe("anthropic");
    expect(resolveModelFamily("antigravity", "gpt-6.3-astra")).toBe("openai");
    expect(resolveModelFamily("omp", "google-ai-ultra/gemini-4-neon")).toBe("google");
    expect(resolveModelFamily("codex-secondary", "gpt-6.3-astra")).toBe("openai");
  });
});

describe("Strict recovery on a live Antigravity session", () => {
  for (const path of ["wait", "retry", "interrupted", "late switch"]) {
    test.each([false, true])(path + " requires an explicit G1 opt-out, useG1Credits = %j", async useG1Credits => {
      const dir = await mkdtemp(join(tmpdir(), "recovery-policy-"));
      const provider = "antigravity";
      const model = "gemini-4-neon";
      const strict = { '"smart-router.no-credits-burn"': ' "true" ' };
      const { agent, handle, paseo, reporter, sends } = createHarness({
        agent: path === "late switch" ? {} : { provider, model, labels: strict },
      });
      const reports = [makeReport(provider, [
        { id: "gemini-5h", label: "5h", usedPct: 10, remainingPct: 90, resetsAt: null },
        { id: "gemini-weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: null },
      ])];
      const usageCache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"), homeOverride: dir, now: () => NOW,
        probeUsage: async () => reports, readDisabledProviders: async () => new Set(),
        readProviderMeta: async () => [makeMeta({ id: provider })],
      });
      const config = parseSmartRouterConfig({});
      const deps = {
        usageCache, getConfig: () => config, now: () => NOW,
        indexPath: join(dir, "index.json"), legacyIndexPath: join(dir, "legacy.json"),
        checkAntigravityNoCredits: (id: string) => hasAntigravityNoCreditsLaunch(id, dir),
      };
      const host = paseo as never;
      try {
        const command = ["agy", "--settings", JSON.stringify({ useG1Credits }), "acp"];
        await writeFile(join(dir, "config.json"), JSON.stringify({ agents: { providers: { [provider]: { command } } } }));
        if (path === "late switch") {
          const previous = [{
            id: "earlier", status: "committed", at: new Date(NOW - MIN).toISOString(),
            fromProvider: "codex", fromModel: null, trigger: "quota_failover",
            toProvider: provider, toModel: "claude-opus-5-5",
          }];
          agent.metadata[RECOVERY_SWITCHES_METADATA_KEY] = previous;
          const refresh = handle.refresh;
          handle.refresh = async () => {
            const initial = await refresh();
            agent.labels = strict;
            return initial;
          };
          const run = executeAuthorizedLocalSwitch({
            agentId: agent.id, provider, model, modeId: "full-access", prompt: "Continue",
          }, host, {
            ...deps,
            switchProvider: async () => {
              // Until the host opens the new engine, the handle still reports the source provider.
              await enforceStrictNoCreditsBurnAtOpen({
                agentId: agent.id, provider, purpose: "interactive", labels: strict, metadata: agent.metadata, env: {},
              }, { ...deps, paseo: host });
              expect(agent.metadata[RECOVERY_SWITCHES_METADATA_KEY]).toEqual(previous);
              await handle.send("switch");
            },
          });
          if (useG1Credits) await expect(run).rejects.toThrow(/useG1Credits/);
          else await run;
        } else if (path === "wait") {
          agent.metadata[AUTO_RESUME_METADATA_KEY] = {
            jobId: "wait", mode: "wait", provider, model, stopTurnId: "turn-1",
            windowId: "gemini-5h", windowLabel: "5h", reasonMessage: "Usage limit reached",
            stoppedAt: new Date(NOW - MIN).toISOString(), dueAt: new Date(NOW - 1000).toISOString(),
            resetAt: new Date(NOW - 1000).toISOString(), baseline: agent.lastUserMessageAt,
            attempts: 0, maxAttempts: 3, verifyChecks: 0, lastSentAt: null,
            status: "waiting", statusNote: "waiting", delegatedBot: null,
          };
          const coord = new AutoResumeCoordinator(reporter, deps);
          try { await coord.recover(host); } finally { coord.dispose(); }
        } else if (path === "retry") {
          const coord = new ErrorRetryCoordinator(reporter, { ...deps, checkDiskFreeBytes: async () => 10e9 });
          try {
            await coord.onTurnAfter({
              agent: agent as never, turnId: "turn-1",
              outcome: { kind: "failed", error: { message: "HTTP 503: upstream service unavailable" } },
            }, host);
            const job = readAgentErrorRetryState(agent.metadata)!;
            await coord.triggerNow({ agentId: agent.id, jobId: job.jobId }, host);
          } finally { coord.dispose(); }
        } else {
          const events = join(dir, "events");
          await mkdir(events);
          await writeFile(join(events, "event.json"), JSON.stringify({
            version: 1, eventId: "event", agentId: agent.id, reason: "session_close",
            occurredAt: new Date(NOW - 1000).toISOString(),
            commands: [{ toolCallId: "tool", label: "git status", highRisk: false }],
          }));
          const coord = new InterruptedTasksCoordinator(reporter, {
            ...deps, dir: events, settleDelayMs: 0, nowMs: deps.now, diskFreeBytes: async () => 10e9,
          });
          try { await coord.scan(host); } finally { coord.dispose(); }
        }
        expect(sends).toHaveLength(useG1Credits ? 0 : 1);
      } finally {
        usageCache.dispose();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("Red-First: M4 Design wait_only, 50m unified threshold, and direct same-family failover", () => {
  test("M4 Design wait_only waits through 218m and 302m (clock-skewed) 5h reset without switching to Neon or handing off to Bot", async () => {
    for (const waitMinutes of [218, 302]) {
      const dir = await mkdtemp(join(tmpdir(), "sr-wait-only-"));
      try {
        const cfg = parseSmartRouterConfig({
          routes: [
            {
              id: "design",
              name: "Design / UI",
              strategy: "priority",
              failoverPolicy: { mode: "wait_only" },
              candidates: [
                { provider: "claude", model: "claude-opus-5-6", modeId: "bypassPermissions", thinkingOptionId: "high", tier: "primary" },
                { provider: "antigravity", model: "gemini-4-neon", modeId: "full-access", thinkingOptionId: "xhigh", tier: "secondary" },
              ],
            },
          ],
          recovery: { enabled: true, routeFailoverEnabled: true, routeFailoverMinWaitMinutes: 50 },
        });
        const { agent, paseo, reporter } = createHarness({
          agent: {
            provider: "claude",
            model: "claude-opus-5-6",
            metadata: {
              [SMART_ROUTER_ROUTE_METADATA_KEY]: {
                routeId: "design",
                routeName: "Design / UI",
                decidedAt: new Date(NOW - HOUR).toISOString(),
                provider: "claude",
                model: "claude-opus-5-6",
                tier: "primary",
                reason: "primary_order",
                reasonSummary: "primary",
                switches: [],
              },
            },
          },
        });
        const switches: ProviderSwitchParams[] = [];
        const handoffs: BotHandoffParams[] = [];
        const reports: NormalizedUsageReport[] = [
          makeReport("claude", [
            { id: "five_hour", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + waitMinutes * MIN).toISOString(), durationSeconds: 18_000 },
            { id: "seven_day", label: "Weekly", usedPct: 26, remainingPct: 74, resetsAt: new Date(NOW + 120 * HOUR).toISOString(), durationSeconds: 604_800 },
          ]),
          makeReport("antigravity", [
            { id: "gemini-weekly", label: "Gemini Weekly", usedPct: 31, remainingPct: 69, resetsAt: new Date(NOW + 100 * HOUR).toISOString() },
            { id: "gemini-5h", label: "Gemini 5h", usedPct: 0, remainingPct: 100, resetsAt: new Date(NOW + 5 * HOUR).toISOString() },
          ]),
        ];
        const usageCache = new SmartRouterUsageCache({
          statePath: join(dir, "state.json"),
          homeOverride: dir,
          now: () => NOW,
          probeUsage: async () => reports,
          readDisabledProviders: async () => new Set(),
          readProviderMetaResult: async () => ({
            readError: false,
            meta: [makeMeta({ id: "claude" }), makeMeta({ id: "antigravity" })],
          }),
        });
        const coord = new AutoResumeCoordinator(reporter, {
          indexPath: join(dir, "idx.json"),
          legacyIndexPath: join(dir, "legacy.json"),
          now: () => NOW,
          getConfig: () => cfg,
          usageCache,
          probeUsage: async () => reports,
          switchProvider: async (p) => { switches.push(p); },
          handoffToBot: async (_p, params) => { handoffs.push(params); return { botName: "Flow", botAgentId: "bot-1" }; },
        });
        try {
          const res = await coord.onTurnAfter(
            {
              agent: agent as never,
              turnId: "turn-1",
              outcome: { kind: "failed", error: { message: "You have reached your 5-hour usage limit", code: "rate_limit_exceeded" } },
            },
            paseo as never,
          );
          expect(res.handled).toBe(true);
          expect(switches).toHaveLength(0);
          expect(handoffs).toHaveLength(0);
          const state = readAgentAutoResumeState(agent.metadata);
          expect(state?.mode).toBe("wait");
        } finally {
          coord.dispose();
          usageCache.dispose();
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  test("M4 Design wait_only escalates to Bot on weekly exhaustion (with noAutoDowngrade guard) instead of freezing for days", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-wait-only-weekly-"));
    try {
      const cfg = parseSmartRouterConfig({
        routes: [
          {
            id: "design",
            name: "Design / UI",
            failoverPolicy: { mode: "wait_only" },
            candidates: [
              { provider: "claude", model: "claude-opus-5-6", tier: "primary" },
              { provider: "antigravity", model: "gemini-4-neon", tier: "secondary" },
            ],
          },
        ],
        recovery: { enabled: true, routeFailoverEnabled: true, routeFailoverMinWaitMinutes: 50 },
      });
      const { agent, paseo, reporter } = createHarness({
        agent: {
          provider: "claude",
          model: "claude-opus-5-6",
          metadata: {
            [SMART_ROUTER_ROUTE_METADATA_KEY]: {
              routeId: "design",
              routeName: "Design / UI",
              decidedAt: new Date(NOW - HOUR).toISOString(),
              provider: "claude",
              model: "claude-opus-5-6",
              tier: "primary",
              reason: "primary_order",
              reasonSummary: "primary",
              switches: [],
            },
          },
        },
      });
      const switches: ProviderSwitchParams[] = [];
      const handoffs: BotHandoffParams[] = [];
      const reports = [
        makeReport("claude", [
          { id: "five_hour", label: "5h", usedPct: 40, remainingPct: 60, resetsAt: new Date(NOW + 2 * HOUR).toISOString(), durationSeconds: 18_000 },
          { id: "seven_day", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 72 * HOUR).toISOString(), durationSeconds: 604_800 },
        ]),
      ];
      const usageCache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [makeMeta({ id: "claude" })] }),
      });
      const coord = new AutoResumeCoordinator(reporter, {
        indexPath: join(dir, "idx.json"),
        legacyIndexPath: join(dir, "legacy.json"),
        now: () => NOW,
        getConfig: () => cfg,
        usageCache,
        probeUsage: async () => reports,
        switchProvider: async (p) => { switches.push(p); },
        handoffToBot: async (_p, params) => { handoffs.push(params); return { botName: "Flow", botAgentId: "bot-1" }; },
      });
      try {
        await coord.onTurnAfter(
          {
            agent: agent as never,
            turnId: "turn-1",
            outcome: { kind: "failed", error: { message: "You have reached your weekly usage limit", code: "rate_limit_exceeded" } },
          },
          paseo as never,
        );
        expect(switches).toHaveLength(0);
        expect(handoffs).toHaveLength(1);
        const state = readAgentAutoResumeState(agent.metadata);
        expect(state?.mode).toBe("delegated");
        expect(state?.delegationGuard?.noAutoDowngrade).toBe(true);
        expect(state?.statusNote).not.toContain("超过 5 小时");
      } finally {
        coord.dispose();
        usageCache.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("direct Codex session auto-switches mid-session to healthy same-family sibling when wait >= 50m, preserving model and mode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-direct-same-family-"));
    try {
      const cfg = parseSmartRouterConfig({
        routes: [],
        recovery: { enabled: true, routeFailoverEnabled: true, routeFailoverMinWaitMinutes: 50 },
      });
      const { agent, paseo, reporter } = createHarness({
        agent: {
          provider: "codex",
          model: "gpt-6.3-astra",
          currentModeId: "auto",
          thinkingOptionId: "high",
          metadata: {},
        },
      });
      const switches: ProviderSwitchParams[] = [];
      const handoffs: BotHandoffParams[] = [];
      const reports = [
        makeReport(
          "codex",
          [
            { id: "five_hour", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 90 * MIN).toISOString(), durationSeconds: 18_000 },
            { id: "weekly", label: "Weekly", usedPct: 50, remainingPct: 50, resetsAt: new Date(NOW + 80 * HOUR).toISOString(), durationSeconds: 604_800 },
          ],
          { planLabel: "plus", accountLabel: "acct-slot-a" },
        ),
        makeReport(
          "codex-secondary",
          [
            { id: "five_hour", label: "5h", usedPct: 10, remainingPct: 90, resetsAt: new Date(NOW + 4 * HOUR).toISOString(), durationSeconds: 18_000 },
            { id: "weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: new Date(NOW + 80 * HOUR).toISOString(), durationSeconds: 604_800 },
          ],
          { planLabel: "prolite", accountLabel: "acct-slot-b" },
        ),
      ];
      const usageCache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [
            makeMeta({ id: "codex", accountLabel: "acct-slot-a" }),
            makeMeta({
              id: "codex-secondary",
              extendsProvider: "codex",
              isCustomProfile: true,
              accountLabel: "acct-slot-b",
            }),
          ],
        }),
      });
      const log = new DecisionLogStore(join(dir, "decisions.json"));
      const coord = new AutoResumeCoordinator(reporter, {
        indexPath: join(dir, "idx.json"),
        legacyIndexPath: join(dir, "legacy.json"),
        now: () => NOW,
        getConfig: () => cfg,
        usageCache,
        decisionLog: log,
        probeUsage: async () => reports,
        switchProvider: async (p) => { switches.push(p); },
        handoffToBot: async (_p, params) => { handoffs.push(params); return { botName: "Flow", botAgentId: "bot-1" }; },
      });
      try {
        await coord.onTurnAfter(
          {
            agent: agent as never,
            turnId: "turn-1",
            outcome: { kind: "failed", error: { message: "You have reached your 5-hour usage limit", code: "rate_limit_exceeded" } },
          },
          paseo as never,
        );
        expect(handoffs).toHaveLength(0);
        expect(switches).toHaveLength(1);
        expect(switches[0]).toMatchObject({
          provider: "codex-secondary",
          model: "gpt-6.3-astra",
          modeId: "auto",
          thinkingOptionId: "high",
        });
        const recSwitches = parseRecoverySwitches(agent.metadata[RECOVERY_SWITCHES_METADATA_KEY]);
        expect(recSwitches).toHaveLength(1);
        expect(recSwitches[0]?.status).toBe("committed");
        expect(recSwitches[0]?.trigger).toBe("direct_same_family_failover");
      } finally {
        coord.dispose();
        usageCache.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("direct session with no healthy same-family sibling hands off to Bot at >= 50m (not 300m) with familyLocked guard", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-direct-handoff-"));
    try {
      const cfg = parseSmartRouterConfig({
        routes: [],
        recovery: { enabled: true, routeFailoverEnabled: true, routeFailoverMinWaitMinutes: 50 },
      });
      const { agent, paseo, reporter } = createHarness({
        agent: { provider: "claude", model: "claude-opus-5-6", currentModeId: "default", metadata: {} },
      });
      const switches: ProviderSwitchParams[] = [];
      const handoffs: BotHandoffParams[] = [];
      const reports = [
        makeReport("claude", [
          { id: "five_hour", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 90 * MIN).toISOString(), durationSeconds: 18_000 },
        ]),
        makeReport("antigravity", [
          { id: "gemini-5h", label: "Gemini 5h", usedPct: 0, remainingPct: 100, resetsAt: new Date(NOW + 4 * HOUR).toISOString() },
          { id: "gemini-weekly", label: "Gemini Weekly", usedPct: 10, remainingPct: 90, resetsAt: new Date(NOW + 100 * HOUR).toISOString() },
        ]),
      ];
      const usageCache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [makeMeta({ id: "claude" }), makeMeta({ id: "antigravity" })],
        }),
      });
      const coord = new AutoResumeCoordinator(reporter, {
        indexPath: join(dir, "idx.json"),
        legacyIndexPath: join(dir, "legacy.json"),
        now: () => NOW,
        getConfig: () => cfg,
        usageCache,
        probeUsage: async () => reports,
        switchProvider: async (p) => { switches.push(p); },
        handoffToBot: async (_p, params) => { handoffs.push(params); return { botName: "Flow", botAgentId: "bot-1" }; },
      });
      try {
        await coord.onTurnAfter(
          {
            agent: agent as never,
            turnId: "turn-1",
            outcome: { kind: "failed", error: { message: "You have reached your 5-hour usage limit", code: "rate_limit_exceeded" } },
          },
          paseo as never,
        );
        // Never silently crosses family on direct sessions!
        expect(switches).toHaveLength(0);
        // Hands off at 90m (>= 50m), NOT dead-waiting until 300m!
        expect(handoffs).toHaveLength(1);
        expect(handoffs[0]?.familyLocked).toBe(true);
        const state = readAgentAutoResumeState(agent.metadata);
        expect(state?.mode).toBe("delegated");
        expect(state?.delegationGuard?.familyLocked).toBe(true);
        expect(state?.delegationGuard?.sourceModelFamily).toBe("anthropic");
        expect(recoveryHeadline({ kind: "quota", agentId: agent.id, workspaceId: "ws-1", title: "t", state: state! })).not.toContain("5 小时");
      } finally {
        coord.dispose();
        usageCache.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("probe-lag hard usage_limit_reached with unknown reset treats wait as long-wait and hands off instead of waitMs=0", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-probe-lag-"));
    try {
      const cfg = parseSmartRouterConfig({
        routes: [],
        recovery: { enabled: true, routeFailoverEnabled: true, routeFailoverMinWaitMinutes: 50 },
      });
      const { agent, paseo, reporter } = createHarness({
        agent: { provider: "codex", model: "gpt-6.3-astra", currentModeId: "full-access", metadata: {} },
      });
      const handoffs: BotHandoffParams[] = [];
      // Lagged probe still reports ready (92% used) while upstream already returned usage_limit_reached with no reset time
      const reports = [
        makeReport("codex", [
          { id: "five_hour", label: "5h", usedPct: 92, remainingPct: 8, resetsAt: new Date(NOW + 2 * HOUR).toISOString(), durationSeconds: 18_000 },
        ], { planLabel: "plus" }),
      ];
      const usageCache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [makeMeta({ id: "codex" })] }),
      });
      const coord = new AutoResumeCoordinator(reporter, {
        indexPath: join(dir, "idx.json"),
        legacyIndexPath: join(dir, "legacy.json"),
        now: () => NOW,
        getConfig: () => cfg,
        usageCache,
        probeUsage: async () => reports,
        handoffToBot: async (_p, params) => { handoffs.push(params); return { botName: "Flow", botAgentId: "bot-1" }; },
      });
      try {
        await coord.onTurnAfter(
          {
            agent: agent as never,
            turnId: "turn-1",
            outcome: { kind: "failed", error: { message: "You have reached your usage limit", code: "usage_limit_reached" } },
          },
          paseo as never,
        );
        expect(handoffs).toHaveLength(1);
      } finally {
        coord.dispose();
        usageCache.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Red-First: P0/P1 red-team counterexamples", () => {
  test("60s credits freshness fails closed on missing observedAt (without fresh snapshot), invalid observedAt, future skew, and 61s age", () => {
    const baseReport = makeReport("codex", [], { observedAt: undefined });
    expect(isCreditsBurnReportFresh({ report: baseReport, nowMs: NOW, freshTtlMs: 60_000 })).toBe(false);
    expect(
      isCreditsBurnReportFresh({ report: { ...baseReport, observedAt: "not-a-date" }, nowMs: NOW, freshTtlMs: 60_000 }),
    ).toBe(false);
    expect(
      isCreditsBurnReportFresh({
        report: { ...baseReport, observedAt: new Date(NOW + 30_000).toISOString() },
        nowMs: NOW,
        freshTtlMs: 60_000,
      }),
    ).toBe(false);
    expect(
      isCreditsBurnReportFresh({
        report: { ...baseReport, observedAt: new Date(NOW - 59_000).toISOString() },
        nowMs: NOW,
        freshTtlMs: 60_000,
      }),
    ).toBe(true);
    expect(
      isCreditsBurnReportFresh({
        report: { ...baseReport, observedAt: new Date(NOW - 61_000).toISOString() },
        nowMs: NOW,
        freshTtlMs: 60_000,
      }),
    ).toBe(false);
  });

  test.each(["ordinary", "denied", "revoked", "allowed"])("route switch on a shorter wait threshold, admission %s", async state => {
    const dir = await mkdtemp(join(tmpdir(), "sr-tick-reeval-"));
    try {
      const cfg = parseSmartRouterConfig({
        routes: [
          {
            id: "feature",
            name: "Feature",
            candidates: [
              { provider: "codex", model: "gpt-6.3-astra", tier: "primary" },
              { provider: "antigravity", model: "gemini-4-neon", tier: "secondary" },
            ],
          },
        ],
        recovery: { enabled: true, routeFailoverEnabled: true, routeFailoverMinWaitMinutes: 50 },
      });
      const { agent, paseo, reporter } = createHarness({
        agent: {
          labels: state === "ordinary" ? {} : { "smart-router.no-credits-burn": "true" },
          provider: "codex",
          model: "gpt-6.3-astra",
          currentModeId: "full-access",
          lastUserMessageAt: new Date(NOW - 6 * MIN).toISOString(),
          metadata: {
            [SMART_ROUTER_ROUTE_METADATA_KEY]: {
              routeId: "feature",
              routeName: "Feature",
              decidedAt: new Date(NOW - HOUR).toISOString(),
              provider: "codex",
              model: "gpt-6.3-astra",
              tier: "primary",
              reason: "primary_order",
              reasonSummary: "init",
              switches: [],
            },
            [AUTO_RESUME_METADATA_KEY]: {
              jobId: "old-wait-job",
              stopTurnId: "turn-1",
              mode: "wait",
              provider: "codex",
              model: "gpt-6.3-astra",
              windowId: "five_hour",
              windowLabel: "5h",
              reasonMessage: "You have reached your 5-hour usage limit",
              stoppedAt: new Date(NOW - 5 * MIN).toISOString(),
              dueAt: new Date(NOW + 240 * MIN).toISOString(),
              resetAt: new Date(NOW + 240 * MIN).toISOString(),
              baseline: new Date(NOW - 6 * MIN).toISOString(),
              attempts: 0,
              maxAttempts: 3,
              verifyChecks: 0,
              lastSentAt: null,
              status: "waiting",
              statusNote: "waiting",
              delegatedBot: null,
            },
          },
        },
      });
      const cooldownStore = new CooldownStore(join(dir, "cooldowns.json"));
      await cooldownStore.setCooldown({
        provider: "codex",
        untilMs: NOW + 240 * MIN,
        reason: "5h 窗口已用满",
        nowMs: NOW,
      });
      const reports = [
        makeReport("codex", [
          { id: "five_hour", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 240 * MIN).toISOString(), durationSeconds: 18_000 },
        ]),
        makeReport("antigravity", [
          { id: "gemini-5h", label: "Gemini 5h", usedPct: 5, remainingPct: 95, resetsAt: new Date(NOW + 4 * HOUR).toISOString() },
          { id: "gemini-weekly", label: "Gemini Weekly", usedPct: 15, remainingPct: 85, resetsAt: new Date(NOW + 100 * HOUR).toISOString() },
        ]),
      ];
      const usageCache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [makeMeta({ id: "codex" }), makeMeta({ id: "antigravity" })],
        }),
      });
      let checks = 0;
      const switches: ProviderSwitchParams[] = [];
      const coord = new AutoResumeCoordinator(reporter, {
        indexPath: join(dir, "idx.json"),
        legacyIndexPath: join(dir, "legacy.json"),
        now: () => NOW,
        getConfig: () => cfg,
        usageCache,
        cooldownStore,
        checkAntigravityNoCredits: async () => {
          checks++;
          return state === "allowed" || (state === "revoked" && checks === 1);
        },
        switchProvider: async (p) => { switches.push(p); },
      });
      try {
        await coord.recover(paseo as never);
        if (state === "denied" || state === "revoked") {
          expect(checks).toBeGreaterThanOrEqual(state === "denied" ? 1 : 2);
          expect(switches).toHaveLength(0);
          return;
        }
        expect(checks).toBe(state === "ordinary" ? 0 : 2);
        expect(switches).toHaveLength(1);
        expect(switches[0]?.provider).toBe("antigravity");
        expect(switches[0]?.model).toBe("gemini-4-neon");
      } finally {
        coord.dispose();
        usageCache.dispose();
        cooldownStore.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("unsettled high-risk tool in interrupted turn (even after compaction shifts tail) blocks Bot handoff and failover", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-side-effect-compact-"));
    try {
      const cfg = parseSmartRouterConfig({
        routes: [],
        recovery: { enabled: true, routeFailoverEnabled: true, routeFailoverMinWaitMinutes: 50 },
      });
      const { agent, paseo, reporter, failures } = createHarness({
        agent: {
          provider: "claude",
          model: "claude-opus-5-6",
          metadata: {},
        },
        timelinePages: [
          {
            // Tail page has a compaction turn only; interrupted turn-1 is on older page!
            entries: [
              { turnId: "turn-compact", item: { type: "user_message", text: "/compact" } },
              { turnId: "turn-compact", item: { type: "assistant_message", text: "compacted" } },
            ],
            hasOlder: true,
            startCursor: "page-1",
          },
          {
            entries: [
              { turnId: "turn-1", item: { type: "user_message", text: "deploy" } },
              {
                turnId: "turn-1",
                item: {
                  type: "tool_call",
                  callId: "tc-1",
                  name: "run_command",
                  status: "running",
                  detail: { command: "git push origin HEAD:main" },
                },
              },
            ],
            hasOlder: false,
            startCursor: null,
          },
        ],
      });
      const handoffs: BotHandoffParams[] = [];
      const reports = [
        makeReport("claude", [
          { id: "five_hour", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 90 * MIN).toISOString(), durationSeconds: 18_000 },
        ]),
      ];
      const coord = new AutoResumeCoordinator(reporter, {
        indexPath: join(dir, "idx.json"),
        legacyIndexPath: join(dir, "legacy.json"),
        now: () => NOW,
        getConfig: () => cfg,
        probeUsage: async () => reports,
        handoffToBot: async (_p, params) => { handoffs.push(params); return { botName: "Flow", botAgentId: "bot-1" }; },
      });
      try {
        await coord.onTurnAfter(
          {
            agent: agent as never,
            turnId: "turn-1",
            outcome: { kind: "failed", error: { message: "You have reached your 5-hour usage limit", code: "rate_limit_exceeded" } },
          },
          paseo as never,
        );
        expect(handoffs).toHaveLength(0);
        expect(failures).toHaveLength(1);
        expect(failures[0]?.message).toContain("高风险操作");
      } finally {
        coord.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("switch_agent_provider enforces expectedJobId, route membership, familyLocked crossFamilyReason, and unified loop cap during active quota delegation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-switch-guard-"));
    try {
      const cfg = parseSmartRouterConfig({
        routes: [
          {
            id: "feature",
            name: "Feature",
            candidates: [
              { provider: "antigravity", model: "gemini-4-neon", tier: "primary" },
              { provider: "codex", model: "gpt-6.3-astra", tier: "secondary" },
            ],
          },
        ],
        recovery: { enabled: true, routeFailoverEnabled: true, routeFailoverMinWaitMinutes: 50 },
      });
      const reports = [
        makeReport("claude", [
          { id: "five_hour", label: "5h", usedPct: 10, remainingPct: 90, resetsAt: new Date(NOW + 4 * HOUR).toISOString() },
        ]),
        makeReport("antigravity", [
          { id: "gemini-5h", label: "Gemini 5h", usedPct: 10, remainingPct: 90, resetsAt: new Date(NOW + 4 * HOUR).toISOString() },
          { id: "gemini-weekly", label: "Gemini Weekly", usedPct: 10, remainingPct: 90, resetsAt: new Date(NOW + 100 * HOUR).toISOString() },
          { id: "3p-5h", label: "Partner 5h", usedPct: 10, remainingPct: 90, resetsAt: new Date(NOW + 4 * HOUR).toISOString() },
          { id: "3p-weekly", label: "Partner Weekly", usedPct: 10, remainingPct: 90, resetsAt: new Date(NOW + 100 * HOUR).toISOString() },
        ]),
      ];
      const usageCache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [makeMeta({ id: "claude" }), makeMeta({ id: "antigravity" }), makeMeta({ id: "codex" })],
        }),
      });
      const switches: ProviderSwitchParams[] = [];
      const tool = createSwitchAgentProviderTool({
        now: () => NOW,
        getConfig: () => cfg,
        usageCache,
        switchProvider: async (p) => { switches.push(p); },
      });

      // Case 1: active routed delegation — omitting expectedJobId OR trying to pull Claude into non-Claude Feature route MUST reject!
      const routedHarness = createHarness({
        agent: {
          provider: "codex",
          model: "gpt-6.3-astra",
          currentModeId: "full-access",
          lastUserMessageAt: new Date(NOW - 6 * MIN).toISOString(),
          metadata: {
            [AUTO_RESUME_METADATA_KEY]: {
              jobId: "job-route-1",
              mode: "delegated",
              provider: "codex",
              model: "gpt-6.3-astra",
              windowId: "five_hour",
              windowLabel: "5h",
              reasonMessage: "5h limit",
              stoppedAt: new Date(NOW - MIN).toISOString(),
              dueAt: new Date(NOW + 14 * MIN).toISOString(),
              resetAt: new Date(NOW + 2 * HOUR).toISOString(),
              baseline: new Date(NOW - 2 * MIN).toISOString(),
              attempts: 0,
              maxAttempts: 3,
              verifyChecks: 0,
              lastSentAt: new Date(NOW - MIN).toISOString(),
              status: "waiting",
              statusNote: "delegated",
              delegatedBot: "Flow",
              delegationGuard: {
                scope: "in_route",
                routeId: "feature",
                familyLocked: false,
                sourceModelFamily: "openai",
                noAutoDowngrade: false,
              },
            },
          },
        },
      });
      await expect(
        tool.execute(
          {
            agentId: routedHarness.agent.id,
            provider: "antigravity",
            model: "gemini-4-neon",
            modeId: "full-access",
            prompt: "continue",
          },
          { paseo: routedHarness.paseo as never } as never,
        ),
      ).rejects.toThrow(/expectedJobId/);

      await expect(
        tool.execute(
          {
            agentId: routedHarness.agent.id,
            expectedJobId: "job-route-1",
            provider: "claude",
            model: "claude-opus-5-6",
            modeId: "bypassPermissions",
            prompt: "continue",
          },
          { paseo: routedHarness.paseo as never } as never,
        ),
      ).rejects.toThrow(/路由|候选/);

      // Case 2: active direct familyLocked delegation — switching across model families without crossFamilyReason MUST reject!
      const directHarness = createHarness({
        agent: {
          provider: "codex",
          model: "gpt-6.3-astra",
          currentModeId: "full-access",
          lastUserMessageAt: new Date(NOW - 6 * MIN).toISOString(),
          metadata: {
            [AUTO_RESUME_METADATA_KEY]: {
              jobId: "job-direct-1",
              mode: "delegated",
              provider: "codex",
              model: "gpt-6.3-astra",
              windowId: "five_hour",
              windowLabel: "5h",
              reasonMessage: "5h limit",
              stoppedAt: new Date(NOW - MIN).toISOString(),
              dueAt: new Date(NOW + 14 * MIN).toISOString(),
              resetAt: new Date(NOW + 2 * HOUR).toISOString(),
              baseline: new Date(NOW - 2 * MIN).toISOString(),
              attempts: 0,
              maxAttempts: 3,
              verifyChecks: 0,
              lastSentAt: new Date(NOW - MIN).toISOString(),
              status: "waiting",
              statusNote: "delegated",
              delegatedBot: "Flow",
              delegationGuard: {
                scope: "direct_same_family",
                routeId: null,
                familyLocked: true,
                sourceModelFamily: "openai",
                noAutoDowngrade: false,
              },
            },
          },
        },
      });

      await expect(
        tool.execute(
          {
            agentId: directHarness.agent.id,
            expectedJobId: "job-direct-1",
            provider: "antigravity",
            model: "claude-opus-5-5",
            modeId: "full-access",
            prompt: "continue",
          },
          { paseo: directHarness.paseo as never } as never,
        ),
      ).rejects.toThrow(/跨家族|crossFamilyReason/);

      // With explicit crossFamilyReason on healthy subscription slot -> succeeds & records unified switch budget!
      await tool.execute(
        {
          agentId: directHarness.agent.id,
          expectedJobId: "job-direct-1",
          provider: "antigravity",
          model: "gemini-4-neon",
          modeId: "full-access",
          crossFamilyReason: "Confirmed ordinary user task, not an Independent Judge or Stage 1 seat",
          prompt: "continue",
        },
        { paseo: directHarness.paseo as never } as never,
      );
      expect(switches).toHaveLength(1);
      expect(parseRecoverySwitches(directHarness.agent.metadata[RECOVERY_SWITCHES_METADATA_KEY])).toHaveLength(1);
      usageCache.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("PiFallback does not intercept short renewable 429 on omp/google-ai-ultra when monthly window is healthy", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-pi-short-429-"));
    try {
      const cfg = parseSmartRouterConfig({
        routes: [
          {
            id: "design",
            name: "Design / UI",
            failoverPolicy: { mode: "wait_only" },
            candidates: [
              { provider: "omp", model: "google-ai-ultra/gemini-4-neon", tier: "primary" },
              { provider: "antigravity", model: "gemini-4-neon", tier: "secondary" },
            ],
          },
        ],
      });
      const { agent, paseo } = createHarness({
        agent: {
          provider: "omp",
          model: "google-ai-ultra/gemini-4-neon",
          currentModeId: "full",
          thinkingOptionId: "xhigh",
          metadata: {},
        },
      });
      const reports = [
        makeReport("omp", [
          { id: "monthly", label: "Monthly", usedPct: 30, remainingPct: 70, resetsAt: new Date(NOW + 200 * HOUR).toISOString() },
        ], { ompGoogleUltra: true }),
        makeReport("antigravity", [
          { id: "gemini-5h", label: "Gemini 5h", usedPct: 0, remainingPct: 100, resetsAt: new Date(NOW + 4 * HOUR).toISOString() },
          { id: "gemini-weekly", label: "Gemini Weekly", usedPct: 10, remainingPct: 90, resetsAt: new Date(NOW + 100 * HOUR).toISOString() },
        ]),
      ];
      const usageCache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [makeMeta({ id: "omp" }), makeMeta({ id: "antigravity" })],
        }),
      });
      const switches: ProviderSwitchParams[] = [];
      const coord = new PiFallbackCoordinator({
        now: () => NOW,
        getConfig: () => cfg,
        usageCache,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
        switchProvider: async (p) => { switches.push(p); },
      });
      const res = await coord.onTurnAfter(
        {
          agent: agent as never,
          turnId: "turn-1",
          outcome: { kind: "failed", error: { message: "HTTP 429 Too many requests, try again in 5 minutes" } },
        },
        paseo as never,
      );
      expect(res.handled).toBe(false);
      expect(switches).toHaveLength(0);
      usageCache.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("selectApplicableWindows isolates Antigravity 3p vs gemini pools and excludes Codex specialty windows", () => {
    const agyWindows = selectApplicableWindows("antigravity", "claude-opus-5-5", [
      { id: "gemini-weekly", label: "Gemini Weekly", usedPct: 5, remainingPct: 95, resetsAt: null },
      { id: "gemini-5h", label: "Gemini 5h", usedPct: 5, remainingPct: 95, resetsAt: null },
    ]);
    expect(agyWindows).toEqual([]);

    const codexWindows = selectApplicableWindows("codex", "gpt-6.3-astra", [
      { id: "code_review:weekly", label: "Code Review Weekly", usedPct: 100, remainingPct: 0, resetsAt: null },
      { id: "five_hour", label: "5h", usedPct: 10, remainingPct: 90, resetsAt: null, durationSeconds: 18_000 },
    ]);
    expect(codexWindows.map((w) => w.id)).toEqual(["five_hour"]);

    const readiness = evaluateUsageReadiness({
      provider: "codex",
      model: "gpt-6.3-astra",
      reports: [
        makeReport("codex", [
          { id: "code_review:weekly", label: "Code Review Weekly", usedPct: 100, remainingPct: 0, resetsAt: null },
          { id: "five_hour", label: "5h", usedPct: 10, remainingPct: 90, resetsAt: null, durationSeconds: 18_000 },
        ]),
      ],
      nowMs: NOW,
    });
    expect(readiness.status).toBe("ready");
  });

  test("stale cancel(oldJobId) never untracks a newer live job", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-stale-cancel-"));
    try {
      const { agent, paseo, reporter } = createHarness({
        agent: {
          metadata: {
            [AUTO_RESUME_METADATA_KEY]: {
              jobId: "new-job-2",
              mode: "delegated",
              provider: "claude",
              model: "claude-opus-5-6",
              windowId: "five_hour",
              windowLabel: "5h",
              reasonMessage: "limit",
              stoppedAt: new Date(NOW).toISOString(),
              dueAt: new Date(NOW + 15 * MIN).toISOString(),
              resetAt: new Date(NOW + 2 * HOUR).toISOString(),
              baseline: new Date(NOW - MIN).toISOString(),
              attempts: 0,
              maxAttempts: 3,
              verifyChecks: 0,
              lastSentAt: new Date(NOW).toISOString(),
              status: "waiting",
              statusNote: "delegated",
              delegatedBot: "Flow",
            },
          },
        },
      });
      const coord = new AutoResumeCoordinator(reporter, {
        indexPath: join(dir, "idx.json"),
        legacyIndexPath: join(dir, "legacy.json"),
        now: () => NOW,
      });
      try {
        await coord.recover(paseo as never);
        expect(coord.snapshot().entries.map((e) => e.state.jobId)).toEqual(["new-job-2"]);
        const res = await coord.cancel({ agentId: agent.id, jobId: "old-job-1" }, paseo as never);
        expect(res.canceled).toBe(false);
        expect(coord.snapshot().entries.map((e) => e.state.jobId)).toEqual(["new-job-2"]);
      } finally {
        coord.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Red-First: fast-check state-machine invariants & paired liveness", () => {
  test("decideRateLimitRecovery upholds all safety and liveness invariants across 1500 multi-window random inputs", () => {
    let sawWait = 0;
    let sawInRouteFailover = 0;
    let sawDirectFailover = 0;
    let sawBotHandoff = 0;
    let sawBlocked = 0;

    const blockingWindowArb = fc.record({
      kind: fc.constantFrom<"session" | "weekly" | "monthly" | "unknown">(
        "session",
        "weekly",
        "monthly",
        "unknown",
      ),
      resetMin: fc.oneof(fc.constant(null), fc.integer({ min: 1, max: 600 })),
    });

    fc.assert(
      fc.property(
        fc.constantFrom("routed_active", "routed_missing", "direct_native", "direct_rerouted", "direct_opted_out"),
        fc.constantFrom("inherit", "wait_only", "custom"),
        fc.integer({ min: 0, max: 180 }),
        fc.integer({ min: 0, max: 180 }),
        fc.array(blockingWindowArb, { minLength: 1, maxLength: 3 }),
        fc.oneof(fc.constant(null), fc.integer({ min: 1, max: 600 })),
        fc.constantFrom<"session" | "weekly" | "monthly" | "unknown">("session", "weekly", "monthly", "unknown"),
        fc.constantFrom("exhausted", "ready", "unverifiable", "blocked"),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (
          originKind,
          policyMode,
          globalMin,
          customMin,
          rawBlocking,
          detectedResetMin,
          detectedWindowKind,
          readinessStatus,
          transient,
          sideEffectBlocked,
          loopBudgetExhausted,
          routeFailoverEnabled,
        ) => {
          const isRoutedActive = originKind === "routed_active";
          const routeWaitPolicy = !isRoutedActive
            ? ({ kind: "threshold", minutes: globalMin } as const)
            : policyMode === "wait_only"
              ? ({ kind: "wait_only" } as const)
              : policyMode === "custom"
                ? ({ kind: "threshold", minutes: customMin } as const)
                : ({ kind: "threshold", minutes: globalMin } as const);

          const blockingWindows = rawBlocking.map((w, idx) => ({
            id: `${w.kind}-${idx}`,
            label: w.kind,
            kind: w.kind,
            resetsAtMs: w.resetMin === null ? null : NOW + w.resetMin * MIN,
          }));
          const anyBlockingUnknown = blockingWindows.some((w) => w.resetsAtMs === null);
          const maxBlockingResetMs = anyBlockingUnknown
            ? null
            : Math.max(...blockingWindows.map((w) => w.resetsAtMs!));
          const detectedResetAtMs = detectedResetMin === null ? null : NOW + detectedResetMin * MIN;

          const readiness =
            readinessStatus === "blocked"
              ? ({ status: "blocked", reason: "protected_credits", detail: "protected" } as const)
              : readinessStatus === "exhausted"
                ? ({
                    status: "exhausted",
                    windowId: blockingWindows[0]!.id,
                    windowLabel: blockingWindows[0]!.label,
                    windowKind: blockingWindows[0]!.kind,
                    resetsAtMs: maxBlockingResetMs,
                    blockingWindows,
                  } as const)
                : readinessStatus === "unverifiable"
                  ? ({ status: "unverifiable", detail: "missing" } as const)
                  : ({ status: "ready", windowLabel: "5h" } as const);

          const decision = decideRateLimitRecovery({
            originKind,
            routeWaitPolicy,
            globalThresholdMinutes: globalMin,
            routeFailoverEnabled,
            readiness,
            detected: { transient, resetAtMs: detectedResetAtMs, windowKind: detectedWindowKind },
            sideEffectBlocked,
            loopBudgetExhausted,
            nowMs: NOW,
          });

          if (sideEffectBlocked) {
            expect(decision.kind).toBe("side_effect_blocked");
            sawBlocked += 1;
            return;
          }
          if (readinessStatus === "blocked") {
            expect(decision.kind).toBe("blocked_protected_credits");
            sawBlocked += 1;
            return;
          }
          if (routeWaitPolicy.kind === "wait_only") {
            expect(decision.kind).not.toBe("try_failover");
            if (
              readinessStatus === "exhausted" &&
              blockingWindows.every((w) => w.kind === "session" && w.resetsAtMs !== null && w.resetsAtMs - NOW <= 315 * MIN)
            ) {
              expect(decision.kind).toBe("wait");
            }
            if (
              readinessStatus === "exhausted" &&
              blockingWindows.some((w) => w.kind !== "session" && (w.resetsAtMs === null || w.resetsAtMs - NOW >= globalMin * MIN))
            ) {
              expect(decision.kind).toBe("bot_handoff");
            }
          }
          if (!routeFailoverEnabled || loopBudgetExhausted) {
            expect(decision.kind).not.toBe("try_failover");
          }
          if (originKind === "direct_opted_out" || originKind === "routed_missing") {
            expect(decision.kind).not.toBe("try_failover");
          }
          if (decision.kind === "try_failover") {
            if (originKind === "routed_active") {
              expect(decision.scope).toBe("in_route");
              sawInRouteFailover += 1;
            } else {
              expect(decision.scope).toBe("direct_same_family");
              sawDirectFailover += 1;
            }
          } else if (decision.kind === "bot_handoff") {
            sawBotHandoff += 1;
            if (originKind === "direct_native" || originKind === "direct_rerouted" || originKind === "direct_opted_out") {
              expect(decision.familyLocked).toBe(true);
            }
          } else if (decision.kind === "wait") {
            sawWait += 1;
            const isHard =
              readinessStatus === "exhausted" ||
              !transient ||
              detectedWindowKind === "weekly" ||
              detectedWindowKind === "monthly";
            if (routeWaitPolicy.kind === "threshold" && isHard) {
              const effMs =
                readinessStatus === "exhausted"
                  ? maxBlockingResetMs === null
                    ? Infinity
                    : maxBlockingResetMs - NOW
                  : detectedResetAtMs === null
                    ? Infinity
                    : detectedResetAtMs - NOW;
              expect(effMs).toBeLessThan(routeWaitPolicy.minutes * MIN);
            }
          }
        },
      ),
      { numRuns: 1500, seed: 20261223 },
    );

    expect(sawWait).toBeGreaterThan(20);
    expect(sawInRouteFailover).toBeGreaterThan(10);
    expect(sawDirectFailover).toBeGreaterThan(10);
    expect(sawBotHandoff).toBeGreaterThan(20);
    expect(sawBlocked).toBeGreaterThan(20);
  });
});

describe("Cross-family review regression settlement (F1-F19)", () => {
  function makeDelegatedMeta(overrides: Record<string, unknown> = {}) {
    return {
      [AUTO_RESUME_METADATA_KEY]: {
        jobId: "job-1",
        stopTurnId: "turn-1",
        mode: "delegated",
        provider: "codex",
        model: "gpt-6.3-astra",
        windowId: "five_hour",
        windowLabel: "5h",
        reasonMessage: "5h limit",
        stoppedAt: new Date(NOW - MIN).toISOString(),
        dueAt: new Date(NOW + 14 * MIN).toISOString(),
        resetAt: new Date(NOW + 2 * HOUR).toISOString(),
        baseline: new Date(NOW - 2 * MIN).toISOString(),
        attempts: 0,
        maxAttempts: 3,
        verifyChecks: 0,
        lastSentAt: new Date(NOW - MIN).toISOString(),
        status: "waiting",
        statusNote: "delegated",
        delegatedBot: "Flow",
        deliveryStatus: "delivered",
        delegationGuard: {
          scope: "in_route",
          routeId: "feature",
          familyLocked: false,
          sourceModelFamily: "openai",
          noAutoDowngrade: false,
        },
        ...overrides,
      },
    };
  }

  test("missing source mode requires an explicit mode", async () => {
    const h = createHarness({ agent: { provider: "pi", currentModeId: null } });
    const switches: ProviderSwitchParams[] = [];
    const change = (modeId?: string) => executeAuthorizedLocalSwitch({
      agentId: h.agent.id, provider: "claude", model: "claude-opus-5-6", prompt: "resume", modeId,
    }, h.paseo as never, {
      getConfig: () => parseSmartRouterConfig({ policy: { nativeUnattendedModeGuard: false } }),
      switchProvider: async p => { switches.push(p); },
    });
    await expect(change()).rejects.toThrow(/modeId/);
    await change("default");
    expect(switches.map(p => p.modeId)).toEqual(["default"]);
  });

  test("skipped remote handoff preserves the actual result", async () => {
    const h = createHarness({});
    const text = "The quota handoff has ended.";
    const tool = createSwitchAgentProviderTool({
      executeRemoteSwitch: async () => ({ ok: false, skipped: true, text }),
    });
    const result = await tool.execute({
      agentId: h.agent.id, serverId: "peer", expectedJobId: "ended",
      provider: "claude", model: "claude-opus-5-6", prompt: "resume",
    }, { paseo: h.paseo } as never);
    expect(result.structuredContent).toMatchObject({ ok: false, skipped: true, serverId: "peer" });
    expect(result.text).toBe(text);
  });

  test.each(["initial", "reservation"])("delegated switch keeps prior provider restriction at %s", async stage => {
    const dir = await mkdtemp(join(tmpdir(), "handoff-"));
    const target = { provider: "codex", model: "gpt-6.3-astra" };
    const source = { provider: "claude", model: "claude-opus-5-6" };
    const history = {
      "smart-router.cyberPolicyFailover": {
        at: new Date(NOW - HOUR).toISOString(), turnId: "prior", count: 1,
        fromProvider: target.provider, fromModel: target.model, toProvider: source.provider, toModel: source.model,
      },
    };
    const h = createHarness({ agent: {
      ...source, lastUserMessageAt: new Date(NOW - 6 * MIN).toISOString(),
      metadata: { ...makeDelegatedMeta(source), ...(stage === "initial" ? history : {}) },
    } });
    const write = h.handle.setMetadata;
    h.handle.setMetadata = async patch => {
      await write(patch);
      if (patch[RECOVERY_SWITCHES_METADATA_KEY]) Object.assign(h.agent.metadata, history);
    };
    const config = parseSmartRouterConfig({ routes: [{
      id: "feature", name: "Feature", candidates: [{ ...target, tier: "primary" }, { ...source, tier: "secondary" }],
    }] });
    const usageCache = new SmartRouterUsageCache({
      now: () => NOW, statePath: join(dir, "state.json"), homeOverride: dir,
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: async () => ({ readError: false, meta: [makeMeta({ id: "codex" }), makeMeta({ id: "claude" })] }),
      probeUsage: async () => [makeReport("codex", [
        { id: "five_hour", label: "5h", usedPct: 10, resetsAt: new Date(NOW + HOUR).toISOString() },
        { id: "weekly", label: "Weekly", usedPct: 10, resetsAt: new Date(NOW + 80 * HOUR).toISOString() },
      ])],
    });
    try {
      const switches: ProviderSwitchParams[] = [];
      await expect(executeAuthorizedLocalSwitch({
        agentId: h.agent.id, ...target, expectedJobId: "job-1", modeId: "full-access", prompt: "resume",
      }, h.paseo as never, {
        now: () => NOW, usageCache, getConfig: () => config, switchProvider: async p => { switches.push(p); },
      })).rejects.toThrow(/OpenAI/);
      expect(parseRecoverySwitches(h.agent.metadata[RECOVERY_SWITCHES_METADATA_KEY])).toHaveLength(0);
      expect(switches).toHaveLength(0);
    } finally {
      usageCache.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F1: cross-host quota delegation delegates authorization to target host RPC and fails closed if missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-f1-remote-"));
    try {
      const targetCfg = parseSmartRouterConfig({
        routes: [
          {
            id: "feature",
            name: "Feature",
            candidates: [
              { provider: "codex", model: "gpt-6.3-astra", tier: "primary" },
              { provider: "codex-api", model: "gpt-6.3-astra", tier: "fallback" },
            ],
          },
        ],
        providerControls: { "codex-api": { paused: false, billingMode: "metered", allowCreditsBurn: false, note: "" } },
      });
      const targetMeta = [
        makeMeta({ id: "codex" }),
        makeMeta({ id: "codex-api", extendsProvider: "codex", isCustomProfile: true, billingMode: "metered", hasApiKeyEnv: true }),
      ];
      const targetCache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => [],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: targetMeta }),
      });
      const targetHarness = createHarness({
        agent: {
          provider: "codex",
          model: "gpt-6.3-astra",
          currentModeId: "full-access",
          lastUserMessageAt: new Date(NOW - 6 * MIN).toISOString(),
          metadata: makeDelegatedMeta(),
        },
      });
      const targetSwitches: ProviderSwitchParams[] = [];

      // Case 1: Remote RPC executes target host's authoritative checks and rejects metered API slot
      const toolWithRemoteRpc = createSwitchAgentProviderTool({
        now: () => NOW,
        executeRemoteSwitch: async (_serverId, payload) =>
          executeAuthorizedLocalSwitch(payload, targetHarness.paseo as never, {
            now: () => NOW,
            getConfig: () => targetCfg,
            isSettingsUsable: () => true,
            usageCache: targetCache,
            switchProvider: async (p) => { targetSwitches.push(p); },
          }),
      });
      await expect(
        toolWithRemoteRpc.execute(
          {
            agentId: targetHarness.agent.id,
            serverId: "srv-remote",
            expectedJobId: "job-1",
            provider: "codex-api",
            model: "gpt-6.3-astra",
            modeId: "full-access",
            prompt: "continue",
          },
          { paseo: targetHarness.paseo as never } as never,
        ),
      ).rejects.toThrow(/按量付费/);
      expect(targetSwitches).toHaveLength(0);

      // Case 2: Remote host missing authoritative RPC fails closed for expectedJobId delegation
      const toolMissingRpc = createSwitchAgentProviderTool({
        now: () => NOW,
        executeRemoteSwitch: async () => {
          throw new Error("Method not found: smart-router.execute-switch");
        },
      });
      await expect(
        toolMissingRpc.execute(
          {
            agentId: targetHarness.agent.id,
            serverId: "srv-remote",
            expectedJobId: "job-1",
            provider: "antigravity",
            model: "gemini-4-neon",
            modeId: "full-access",
            prompt: "continue",
          },
          { paseo: targetHarness.paseo as never } as never,
        ),
      ).rejects.toThrow(/权威恢复切模/);

      targetCache.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F2: local Bot delegation rejects stale/zero credits & cooldown errors, while admitting healthy OMP Ultra", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-f2-credits-omp-"));
    try {
      const cfg = parseSmartRouterConfig({
        routes: [
          {
            id: "feature",
            name: "Feature",
            candidates: [
              { provider: "codex", model: "gpt-6.3-astra", tier: "primary" },
              { provider: "codex-burn", model: "gpt-6.3-astra", tier: "primary" },
              { provider: "omp", model: "google-ai-ultra/gemini-4-neon", tier: "secondary" },
            ],
          },
        ],
        providerControls: {
          "codex-burn": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
        },
      });
      let reports: NormalizedUsageReport[] = [
        makeReport(
          "codex-burn",
          [
            { id: "five_hour", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 2 * HOUR).toISOString(), durationSeconds: 18_000 },
            { id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 80 * HOUR).toISOString(), durationSeconds: 604_800 },
          ],
          {
            planLabel: "plus",
            observedAt: new Date(NOW - 10 * MIN).toISOString(),
            balances: [{ id: "credits", label: "Credits", remaining: 500, unit: "credits" }],
          },
        ),
        makeReport(
          "omp",
          [{ id: "monthly", label: "Monthly", usedPct: 10, remainingPct: 90, resetsAt: new Date(NOW + 200 * HOUR).toISOString() }],
          { ompGoogleUltra: true, observedAt: new Date(NOW).toISOString() },
        ),
      ];
      const meta = [
        makeMeta({ id: "codex" }),
        makeMeta({ id: "codex-burn", extendsProvider: "codex", isCustomProfile: true }),
        makeMeta({ id: "omp" }),
      ];
      const usageCache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta }),
      });
      await usageCache.refreshUsage(null);
      const switches: ProviderSwitchParams[] = [];

      const makeHarness = () =>
        createHarness({
          agent: {
            provider: "codex",
            model: "gpt-6.3-astra",
            currentModeId: "full-access",
            lastUserMessageAt: new Date(NOW - 6 * MIN).toISOString(),
            metadata: makeDelegatedMeta(),
          },
        });

      const tool = createSwitchAgentProviderTool({
        now: () => NOW,
        getConfig: () => cfg,
        isSettingsUsable: () => true,
        usageCache,
        switchProvider: async (p) => { switches.push(p); },
      });

      // 1) Stale (10m old) positive credits rejected
      await expect(
        tool.execute(
          {
            agentId: "agent-1",
            expectedJobId: "job-1",
            provider: "codex-burn",
            model: "gpt-6.3-astra",
            modeId: "full-access",
            prompt: "continue",
          },
          { paseo: makeHarness().paseo as never } as never,
        ),
      ).rejects.toThrow(/耗尽|credits|核实/);

      // 2) Fresh zero credits rejected
      reports = [
        makeReport(
          "codex-burn",
          [
            { id: "five_hour", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 2 * HOUR).toISOString(), durationSeconds: 18_000 },
          ],
          {
            planLabel: "plus",
            observedAt: new Date(NOW).toISOString(),
            balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
          },
        ),
        reports[1]!,
      ];
      await usageCache.refreshUsage(null, { forceRefresh: true });
      await expect(
        tool.execute(
          {
            agentId: "agent-1",
            expectedJobId: "job-1",
            provider: "codex-burn",
            model: "gpt-6.3-astra",
            modeId: "full-access",
            prompt: "continue",
          },
          { paseo: makeHarness().paseo as never } as never,
        ),
      ).rejects.toThrow(/耗尽|credits|核实/);

      // 3) Failing cooldown store fails closed
      const toolBadCooldown = createSwitchAgentProviderTool({
        now: () => NOW,
        getConfig: () => cfg,
        isSettingsUsable: () => true,
        usageCache,
        cooldownStore: {
          listActive: async () => {
            throw new Error("disk error");
          },
        } as never,
        switchProvider: async (p) => { switches.push(p); },
      });
      await expect(
        toolBadCooldown.execute(
          {
            agentId: "agent-1",
            expectedJobId: "job-1",
            provider: "omp",
            model: "google-ai-ultra/gemini-4-neon",
            modeId: "full",
            prompt: "continue",
          },
          { paseo: makeHarness().paseo as never } as never,
        ),
      ).rejects.toThrow(/冷却/);

      // 4) Healthy OMP Ultra (10% monthly) is NOT falsely rejected as Codex protected credits
      const ompHarness = makeHarness();
      const res = await tool.execute(
        {
          agentId: "agent-1",
          expectedJobId: "job-1",
          provider: "omp",
          model: "google-ai-ultra/gemini-4-neon",
          modeId: "full",
          prompt: "continue",
        },
        { paseo: ompHarness.paseo as never } as never,
      );
      expect((res.structuredContent as { ok?: boolean })?.ok).toBe(true);
      expect(switches).toHaveLength(1);
      expect(switches[0]?.provider).toBe("omp");

      usageCache.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F3 & F4: single-snapshot auth prevents replace/cancel races & atomic lock blocks concurrent budget double-spend", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-f3-f4-"));
    try {
      const cfg = parseSmartRouterConfig({
        routes: [
          {
            id: "feature",
            name: "Feature",
            candidates: [
              { provider: "codex", model: "gpt-6.3-astra", tier: "primary" },
              { provider: "antigravity", model: "gemini-4-neon", tier: "secondary" },
              { provider: "claude", model: "claude-opus-5-6", tier: "secondary" },
            ],
          },
        ],
      });
      const reports = [
        makeReport("antigravity", [
          { id: "gemini-5h", label: "Gemini 5h", usedPct: 10, remainingPct: 90, resetsAt: new Date(NOW + 4 * HOUR).toISOString() },
          { id: "gemini-weekly", label: "Gemini Weekly", usedPct: 10, remainingPct: 90, resetsAt: new Date(NOW + 80 * HOUR).toISOString() },
        ]),
        makeReport("claude", [
          { id: "five_hour", label: "5h", usedPct: 10, remainingPct: 90, resetsAt: new Date(NOW + 4 * HOUR).toISOString() },
        ]),
      ];
      const meta = [makeMeta({ id: "codex" }), makeMeta({ id: "antigravity" }), makeMeta({ id: "claude" })];
      const usageCache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta }),
      });
      await usageCache.refreshUsage(null);

      // F3: Mid-flight replacement of job-1 -> job-2 prevents stale switch and preserves job-2 metadata
      let replaced = false;
      const hReplace = createHarness({
        agent: {
          provider: "codex",
          model: "gpt-6.3-astra",
          currentModeId: "full-access",
          lastUserMessageAt: new Date(NOW - 6 * MIN).toISOString(),
          metadata: makeDelegatedMeta({ jobId: "job-1" }),
        },
      });
      const origSnapshot = hReplace.paseo.providers.snapshot;
      hReplace.paseo.providers.snapshot = async () => {
        if (!replaced) {
          replaced = true;
          hReplace.agent.metadata[AUTO_RESUME_METADATA_KEY] = {
            ...(hReplace.agent.metadata[AUTO_RESUME_METADATA_KEY] as Record<string, unknown>),
            jobId: "job-2",
          };
        }
        return origSnapshot();
      };
      const replaceSwitches: ProviderSwitchParams[] = [];
      const lock = createAgentRecoveryLock();
      const tool = createSwitchAgentProviderTool({
        now: () => NOW,
        getConfig: () => cfg,
        isSettingsUsable: () => true,
        recoveryLock: lock,
        usageCache,
        switchProvider: async (p) => { replaceSwitches.push(p); },
      });
      const replaceRes = await tool.execute(
        {
          agentId: hReplace.agent.id,
          expectedJobId: "job-1",
          provider: "antigravity",
          model: "gemini-4-neon",
          modeId: "full-access",
          prompt: "continue",
        },
        { paseo: hReplace.paseo as never } as never,
      );
      expect((replaceRes.structuredContent as { skipped?: boolean })?.skipped).toBe(true);
      expect(replaceSwitches).toHaveLength(0);
      expect(readAgentAutoResumeState(hReplace.agent.metadata)?.jobId).toBe("job-2");

      // F4: With 1 existing switch recorded, two concurrent calls allow AT MOST ONE through
      const hRace = createHarness({
        agent: {
          provider: "codex",
          model: "gpt-6.3-astra",
          currentModeId: "full-access",
          lastUserMessageAt: new Date(NOW - 6 * MIN).toISOString(),
          metadata: {
            ...makeDelegatedMeta({ jobId: "job-race" }),
            [RECOVERY_SWITCHES_METADATA_KEY]: [
              {
                id: "sw-prev",
                at: new Date(NOW - 5 * MIN).toISOString(),
                status: "committed",
                trigger: "quota_failover",
                fromProvider: "omp",
                fromModel: "google-ai-ultra/gemini-4-neon",
                toProvider: "codex",
                toModel: "gpt-6.3-astra",
              },
            ],
          },
        },
      });
      const raceSwitches: ProviderSwitchParams[] = [];
      const switchStarted = Promise.withResolvers<void>();
      const contenderQueued = Promise.withResolvers<void>();
      const releaseSwitch = Promise.withResolvers<void>();
      const recoveryLock = createAgentRecoveryLock();
      let attempts = 0;
      let entries = 0;
      const raceTool = createSwitchAgentProviderTool({
        now: () => NOW,
        getConfig: () => cfg,
        isSettingsUsable: () => true,
        recoveryLock: {
          run(agentId, work) {
            const result = recoveryLock.run(agentId, () => {
              entries++;
              return work();
            });
            if (++attempts === 2) contenderQueued.resolve();
            return result;
          },
        },
        usageCache,
        switchProvider: async (p) => {
          switchStarted.resolve();
          await releaseSwitch.promise;
          raceSwitches.push(p);
          hRace.agent.provider = p.provider;
          hRace.agent.model = p.model;
        },
      });

      const settled = Promise.allSettled([
        raceTool.execute(
          {
            agentId: hRace.agent.id,
            expectedJobId: "job-race",
            provider: "antigravity",
            model: "gemini-4-neon",
            modeId: "full-access",
            prompt: "continue 1",
          },
          { paseo: hRace.paseo as never } as never,
        ),
        raceTool.execute(
          {
            agentId: hRace.agent.id,
            expectedJobId: "job-race",
            provider: "claude",
            model: "claude-opus-5-6",
            modeId: "bypassPermissions",
            prompt: "continue 2",
          },
          { paseo: hRace.paseo as never } as never,
        ),
      ]);
      const entriesWhileSwitchPending = await Promise.race([
        Promise.all([switchStarted.promise, contenderQueued.promise]).then(() => entries),
        settled.then(() => 0),
      ]);
      releaseSwitch.resolve();
      const [r1, r2] = await settled;
      expect(entriesWhileSwitchPending).toBe(1);
      expect(raceSwitches).toHaveLength(1);
      expect(parseRecoverySwitches(hRace.agent.metadata[RECOVERY_SWITCHES_METADATA_KEY])).toHaveLength(2);
      // Second concurrent caller either skipped (delegation ended) or rejected (budget exceeded)
      expect(
        r2.status === "rejected" ||
          (r2.status === "fulfilled" && (r2.value.structuredContent as { skipped?: boolean })?.skipped === true),
      ).toBe(true);
      expect(r1.status).toBe("fulfilled");

      usageCache.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F5: null stopTurnId + trailing /compact still detects older running high-risk tool in both tick() and delegated switch", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-f5-compact-"));
    try {
      const cfg = parseSmartRouterConfig({
        routes: [
          {
            id: "feature",
            name: "Feature",
            candidates: [
              { provider: "codex", model: "gpt-6.3-astra", tier: "primary" },
              { provider: "antigravity", model: "gemini-4-neon", tier: "secondary" },
            ],
          },
        ],
      });
      const pages = [
        {
          entries: [
            { turnId: "turn-compact", timestamp: new Date(NOW - 30_000).toISOString(), item: { type: "user_message", text: "/compact" } },
            { turnId: "turn-compact", timestamp: new Date(NOW - 20_000).toISOString(), item: { type: "assistant_message", text: "Compacted." } },
          ],
          hasOlder: true,
          startCursor: "page-1" as never,
        },
        {
          entries: [
            { turnId: null, timestamp: new Date(NOW - 3 * MIN).toISOString(), item: { type: "user_message", text: "Deploy changes" } },
            {
              turnId: null,
              timestamp: new Date(NOW - 2 * MIN).toISOString(),
              item: {
                type: "tool_call",
                callId: "c-push",
                name: "shell",
                status: "running",
                detail: { command: "git push origin main" },
              },
            },
          ],
          hasOlder: false,
          startCursor: null,
        },
      ];

      // 1) tick() pauses in-place resume when stopTurnId is absent and older page has running write_file
      const waitHarness = createHarness({
        agent: {
          provider: "codex",
          model: "gpt-6.3-astra",
          lastUserMessageAt: new Date(NOW - 30_000).toISOString(),
          metadata: {
            [AUTO_RESUME_METADATA_KEY]: {
              jobId: "wait-no-turnid",
              mode: "wait",
              provider: "codex",
              model: "gpt-6.3-astra",
              windowId: "five_hour",
              windowLabel: "5h",
              reasonMessage: "5h limit",
              stoppedAt: new Date(NOW - MIN).toISOString(),
              dueAt: new Date(NOW - 5_000).toISOString(),
              resetAt: new Date(NOW - 5_000).toISOString(),
              baseline: new Date(NOW - 2 * MIN).toISOString(),
              attempts: 0,
              maxAttempts: 3,
              verifyChecks: 0,
              lastSentAt: null,
              status: "waiting",
              statusNote: "waiting",
              delegatedBot: null,
            },
          },
        },
        timelinePages: pages,
      });
      const coord = new AutoResumeCoordinator(waitHarness.reporter, {
        indexPath: join(dir, "idx.json"),
        legacyIndexPath: join(dir, "legacy.json"),
        now: () => NOW,
        getConfig: () => cfg,
        probeUsage: async () => [
          makeReport("codex", [{ id: "five_hour", label: "5h", usedPct: 5, remainingPct: 95, resetsAt: new Date(NOW + 4 * HOUR).toISOString() }]),
        ],
      });
      await coord.recover(waitHarness.paseo as never);
      expect(waitHarness.sends).toHaveLength(0);
      expect(waitHarness.failures.some((f) => f.message.includes("高风险操作"))).toBe(true);
      coord.dispose();

      // 2) Delegated switch_agent_provider also re-checks and rejects!
      const delHarness = createHarness({
        agent: {
          provider: "codex",
          model: "gpt-6.3-astra",
          currentModeId: "full-access",
          lastUserMessageAt: new Date(NOW - 30_000).toISOString(),
          metadata: makeDelegatedMeta({ stopTurnId: undefined }),
        },
        timelinePages: pages,
      });
      const tool = createSwitchAgentProviderTool({
        now: () => NOW,
        getConfig: () => cfg,
        isSettingsUsable: () => true,
        switchProvider: async () => { throw new Error("must not switch"); },
      });
      await expect(
        tool.execute(
          {
            agentId: delHarness.agent.id,
            expectedJobId: "job-1",
            provider: "antigravity",
            model: "gemini-4-neon",
            modeId: "full-access",
            prompt: "continue",
          },
          { paseo: delHarness.paseo as never } as never,
        ),
      ).rejects.toThrow(/未落盘高风险操作/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F6: credits report expiring from 59s -> 61s during async stillStopped/safety rejects failover & tick resume", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-f6-ttl-"));
    try {
      let currentNow = NOW;
      const cfg = parseSmartRouterConfig({
        routes: [
          {
            id: "feature",
            name: "Feature",
            candidates: [
              { provider: "claude", model: "claude-opus-5-6", tier: "primary" },
              { provider: "codex-burn", model: "gpt-6.3-astra", tier: "secondary" },
            ],
          },
        ],
        providerControls: {
          "codex-burn": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
        },
        recovery: { enabled: true, routeFailoverEnabled: true, routeFailoverMinWaitMinutes: 50 },
      });

      // Credits report starts at 59s old; during refresh/stillStopped clock advances by 2s -> 61s stale!
      const reports = [
        makeReport("claude", [
          { id: "five_hour", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 2 * HOUR).toISOString(), durationSeconds: 18_000 },
        ]),
        makeReport(
          "codex-burn",
          [
            { id: "five_hour", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 2 * HOUR).toISOString(), durationSeconds: 18_000 },
            { id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 80 * HOUR).toISOString(), durationSeconds: 604_800 },
          ],
          {
            planLabel: "plus",
            observedAt: new Date(NOW - 59_000).toISOString(),
            balances: [{ id: "credits", label: "Credits", remaining: 100, unit: "credits" }],
          },
        ),
      ];
      const h = createHarness({
        agent: {
          provider: "claude",
          model: "claude-opus-5-6",
          currentModeId: "bypassPermissions",
          metadata: {
            [SMART_ROUTER_ROUTE_METADATA_KEY]: {
              routeId: "feature",
              routeName: "Feature",
              decidedAt: new Date(NOW - HOUR).toISOString(),
              provider: "claude",
              model: "claude-opus-5-6",
              tier: "primary",
              reason: "primary_order",
              reasonSummary: "init",
              switches: [],
            },
          },
        },
        catalog: [
          { id: "claude", provider: "claude", available: true, disabled: false, models: [{ id: "claude-opus-5-6" }], modes: [{ id: "bypassPermissions" }] },
          { id: "codex-burn", provider: "codex-burn", available: true, disabled: false, models: [{ id: "gpt-6.3-astra" }], modes: [{ id: "full-access" }] },
        ],
      });
      let refreshCount = 0;
      const origRefresh = h.handle.refresh;
      h.handle.refresh = async () => {
        refreshCount += 1;
        // Advance clock past 60s right as pre-commit checks run
        if (refreshCount >= 3) currentNow = NOW + 3_000;
        return origRefresh();
      };
      const usageCache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => currentNow,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [makeMeta({ id: "claude" }), makeMeta({ id: "codex-burn", extendsProvider: "codex", isCustomProfile: true })],
        }),
      });
      const switches: ProviderSwitchParams[] = [];
      const handoffs: BotHandoffParams[] = [];
      const coord = new AutoResumeCoordinator(h.reporter, {
        indexPath: join(dir, "idx.json"),
        legacyIndexPath: join(dir, "legacy.json"),
        now: () => currentNow,
        getConfig: () => cfg,
        usageCache,
        probeUsage: async () => reports,
        switchProvider: async (p) => { switches.push(p); },
        handoffToBot: async (_p, params) => { handoffs.push(params); return { botName: "Flow", botAgentId: "bot-1" }; },
      });
      await coord.onTurnAfter(
        {
          agent: h.agent as never,
          turnId: "turn-1",
          outcome: { kind: "failed", error: { message: "5-hour usage limit reached", code: "rate_limit_exceeded" } },
        },
        h.paseo as never,
      );
      expect(switches).toHaveLength(0);
      expect(parseRecoverySwitches(h.agent.metadata[RECOVERY_SWITCHES_METADATA_KEY])).toHaveLength(0);
      expect(handoffs).toHaveLength(1);
      coord.dispose();
      usageCache.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F7 & F10: wait_only_long_horizon, deleted route, legacy delegation, and unusable settings fail closed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-f7-f10-"));
    try {
      const cfg = parseSmartRouterConfig({
        routes: [
          {
            id: "design",
            name: "Design / UI",
            failoverPolicy: { mode: "wait_only" },
            candidates: [
              { provider: "claude", model: "claude-opus-5-6", tier: "primary" },
              { provider: "antigravity", model: "gemini-4-neon", tier: "secondary" },
            ],
          },
        ],
      });
      let usable = true;
      const tool = createSwitchAgentProviderTool({
        now: () => NOW,
        getConfig: () => cfg,
        isSettingsUsable: () => usable,
        switchProvider: async () => { throw new Error("must not switch"); },
      });

      // 1) wait_only_long_horizon cannot escape its route into Codex
      const hWaitOnly = createHarness({
        agent: {
          provider: "claude",
          model: "claude-opus-5-6",
          currentModeId: "bypassPermissions",
          lastUserMessageAt: new Date(NOW - 6 * MIN).toISOString(),
          metadata: makeDelegatedMeta({
            provider: "claude",
            model: "claude-opus-5-6",
            delegationGuard: {
              scope: "wait_only_long_horizon",
              routeId: "design",
              familyLocked: false,
              sourceModelFamily: "anthropic",
              noAutoDowngrade: true,
            },
          }),
        },
      });
      await expect(
        tool.execute(
          {
            agentId: "agent-1",
            expectedJobId: "job-1",
            provider: "codex",
            model: "gpt-6.3-astra",
            modeId: "full-access",
            prompt: "continue",
          },
          { paseo: hWaitOnly.paseo as never } as never,
        ),
      ).rejects.toThrow(/路由|候选/);

      // 2) Deleted route fails closed
      const hDeleted = createHarness({
        agent: {
          provider: "codex",
          model: "gpt-6.3-astra",
          currentModeId: "full-access",
          lastUserMessageAt: new Date(NOW - 6 * MIN).toISOString(),
          metadata: makeDelegatedMeta({
            delegationGuard: {
              scope: "routed_missing",
              routeId: "gone-route",
              familyLocked: false,
              sourceModelFamily: "openai",
              noAutoDowngrade: false,
            },
          }),
        },
      });
      await expect(
        tool.execute(
          {
            agentId: "agent-1",
            expectedJobId: "job-1",
            provider: "claude",
            model: "claude-opus-5-6",
            modeId: "bypassPermissions",
            prompt: "continue",
          },
          { paseo: hDeleted.paseo as never } as never,
        ),
      ).rejects.toThrow(/已不存在/);

      // 3) Legacy direct delegation without delegationGuard still requires crossFamilyReason
      const hLegacyDirect = createHarness({
        agent: {
          provider: "codex",
          model: "gpt-6.3-astra",
          currentModeId: "full-access",
          lastUserMessageAt: new Date(NOW - 6 * MIN).toISOString(),
          metadata: makeDelegatedMeta({ delegationGuard: undefined }),
        },
      });
      await expect(
        tool.execute(
          {
            agentId: "agent-1",
            expectedJobId: "job-1",
            provider: "claude",
            model: "claude-opus-5-6",
            modeId: "bypassPermissions",
            prompt: "continue",
          },
          { paseo: hLegacyDirect.paseo as never } as never,
        ),
      ).rejects.toThrow(/crossFamilyReason/);

      // 4) F10: unusable settings block switch_agent_provider immediately
      usable = false;
      await expect(
        tool.execute(
          {
            agentId: "agent-1",
            expectedJobId: "job-1",
            provider: "antigravity",
            model: "gemini-4-neon",
            modeId: "full-access",
            prompt: "continue",
          },
          { paseo: hWaitOnly.paseo as never } as never,
        ),
      ).rejects.toThrow(/不可用|损坏/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each([undefined, "off", { optOut: true }])("route membership survives direct opt-out marker %j", async marker => {
    const dir = await mkdtemp(join(tmpdir(), "sr-f8-cyber-"));
    try {
      const cfg = parseSmartRouterConfig({
        routes: [
          {
            id: "codex-only",
            name: "Codex Only",
            candidates: [
              { provider: "codex", model: "gpt-6.3-astra", tier: "primary" },
              { provider: "claude", model: "claude-opus-5-6", tier: "secondary", enabled: false },
            ],
          },
          {
            id: "design",
            name: "Design",
            candidates: [{ provider: "claude", model: "claude-opus-5-6", tier: "primary" }],
          },
        ],
      });
      const h = createHarness({
        agent: {
          provider: "codex",
          model: "gpt-6.3-astra",
          currentModeId: "full-access",
          metadata: {
            "smart-router.directReroute": marker,
            [SMART_ROUTER_ROUTE_METADATA_KEY]: {
              routeId: "codex-only",
              routeName: "Codex Only",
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
          { id: "codex", provider: "codex", available: true, disabled: false, models: [{ id: "gpt-6.3-astra" }], modes: [{ id: "full-access" }] },
          { id: "claude", provider: "claude", available: true, disabled: false, models: [{ id: "claude-opus-5-6" }], modes: [{ id: "bypassPermissions" }] },
          { id: "antigravity", provider: "antigravity", available: true, disabled: false, models: [{ id: "gemini-4-neon" }], modes: [{ id: "full-access" }] },
        ],
      });
      const reports = [
        makeReport("claude", [{ id: "five_hour", label: "5h", usedPct: 5, remainingPct: 95, resetsAt: new Date(NOW + 4 * HOUR).toISOString() }]),
        makeReport("antigravity", [
          { id: "gemini-5h", label: "Gemini 5h", usedPct: 5, remainingPct: 95, resetsAt: new Date(NOW + 4 * HOUR).toISOString() },
          { id: "gemini-weekly", label: "Gemini Weekly", usedPct: 5, remainingPct: 95, resetsAt: new Date(NOW + 80 * HOUR).toISOString() },
        ]),
      ];
      const usageCache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [makeMeta({ id: "codex" }), makeMeta({ id: "claude" }), makeMeta({ id: "antigravity" })],
        }),
      });
      const switches: ProviderSwitchParams[] = [];
      const cyber = new CyberPolicyFailoverCoordinator(h.reporter, {
        now: () => NOW,
        getConfig: () => cfg,
        usageCache,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
        switchProvider: async (p) => { switches.push(p); },
      });
      const res = await cyber.onTurnAfter(
        {
          agent: h.agent as never,
          turnId: "turn-1",
          outcome: { kind: "failed", error: { message: "flagged for possible cybersecurity risk", code: "cyberPolicy" } },
        },
        h.paseo as never,
      );
      expect(res.handled).toBe(true);
      expect(switches).toHaveLength(0);
      expect(h.failures).toHaveLength(1);
      usageCache.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F9: mid-probe switch of route to wait_only aborts stale failover and schedules wait instead", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-f9-config-"));
    try {
      let cfg = parseSmartRouterConfig({
        routes: [
          {
            id: "design",
            name: "Design / UI",
            candidates: [
              { provider: "claude", model: "claude-opus-5-6", tier: "primary" },
              { provider: "antigravity", model: "gemini-4-neon", tier: "secondary" },
            ],
          },
        ],
        recovery: { enabled: true, routeFailoverEnabled: true, routeFailoverMinWaitMinutes: 50 },
      });
      const h = createHarness({
        agent: {
          provider: "claude",
          model: "claude-opus-5-6",
          currentModeId: "bypassPermissions",
          metadata: {
            [SMART_ROUTER_ROUTE_METADATA_KEY]: {
              routeId: "design",
              routeName: "Design / UI",
              decidedAt: new Date(NOW - HOUR).toISOString(),
              provider: "claude",
              model: "claude-opus-5-6",
              tier: "primary",
              reason: "primary_order",
              reasonSummary: "init",
              switches: [],
            },
          },
        },
      });
      const reports = [
        makeReport("claude", [
          { id: "five_hour", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 2 * HOUR).toISOString(), durationSeconds: 18_000 },
        ]),
        makeReport("antigravity", [
          { id: "gemini-5h", label: "Gemini 5h", usedPct: 10, remainingPct: 90, resetsAt: new Date(NOW + 4 * HOUR).toISOString() },
          { id: "gemini-weekly", label: "Gemini Weekly", usedPct: 10, remainingPct: 90, resetsAt: new Date(NOW + 80 * HOUR).toISOString() },
        ]),
      ];
      const origSnap = h.paseo.providers.snapshot;
      h.paseo.providers.snapshot = async () => {
        // Flip Design to wait_only while failover is fetching host catalog!
        cfg = parseSmartRouterConfig({
          ...cfg,
          routes: [{ ...cfg.routes[0]!, failoverPolicy: { mode: "wait_only" } }],
        });
        return origSnap();
      };
      const usageCache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [makeMeta({ id: "claude" }), makeMeta({ id: "antigravity" })],
        }),
      });
      const switches: ProviderSwitchParams[] = [];
      const coord = new AutoResumeCoordinator(h.reporter, {
        indexPath: join(dir, "idx.json"),
        legacyIndexPath: join(dir, "legacy.json"),
        now: () => NOW,
        getConfig: () => cfg,
        usageCache,
        probeUsage: async () => reports,
        switchProvider: async (p) => { switches.push(p); },
      });
      await coord.onTurnAfter(
        {
          agent: h.agent as never,
          turnId: "turn-1",
          outcome: { kind: "failed", error: { message: "5-hour usage limit reached", code: "rate_limit_exceeded" } },
        },
        h.paseo as never,
      );
      expect(switches).toHaveLength(0);
      const state = readAgentAutoResumeState(h.agent.metadata);
      expect(state?.mode).toBe("wait");
      expect(state?.waitPolicyKind).toBe("wait_only");
      coord.dispose();
      usageCache.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F11: Pi renewable 429 & OMP monthly on wait_only flow to AutoResume; deleted route OAuth fails closed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-f11-pi-"));
    try {
      const cfg = parseSmartRouterConfig({
        routes: [
          {
            id: "design",
            name: "Design / UI",
            failoverPolicy: { mode: "wait_only" },
            candidates: [
              { provider: "omp", model: "google-ai-ultra/gemini-4-neon", tier: "primary" },
              { provider: "antigravity", model: "gemini-4-neon", tier: "secondary" },
            ],
          },
        ],
      });
      const reports = [
        makeReport("omp", [
          { id: "monthly", label: "Monthly", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 200 * HOUR).toISOString() },
        ], { ompGoogleUltra: true }),
        makeReport("antigravity", [
          { id: "gemini-5h", label: "Gemini 5h", usedPct: 5, remainingPct: 95, resetsAt: new Date(NOW + 4 * HOUR).toISOString() },
          { id: "gemini-weekly", label: "Gemini Weekly", usedPct: 5, remainingPct: 95, resetsAt: new Date(NOW + 80 * HOUR).toISOString() },
        ]),
      ];
      const usageCache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [makeMeta({ id: "omp" }), makeMeta({ id: "antigravity" })],
        }),
      });
      const switches: ProviderSwitchParams[] = [];
      const pi = new PiFallbackCoordinator({
        now: () => NOW,
        getConfig: () => cfg,
        isSettingsUsable: () => true,
        usageCache,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
        switchProvider: async (p) => { switches.push(p); },
      });

      // 1) Pi renewable 12m 429 returns handled: false (belongs to AutoResume)
      const piHarness = createHarness({
        agent: { provider: "pi", model: "google-ai-ultra/gemini-4-neon", currentModeId: "default", metadata: {} },
      });
      const piRes = await pi.onTurnAfter(
        { agent: piHarness.agent as never, turnId: "turn-1", outcome: { kind: "failed", error: { message: "HTTP 429 retry in 12 minutes" } } },
        piHarness.paseo as never,
      );
      expect(piRes.handled).toBe(false);

      // 2) OMP monthly on wait_only route does NOT auto-downgrade in PiFallback -> AutoResume hands off to Bot with noAutoDowngrade
      const ompHarness = createHarness({
        agent: {
          provider: "omp",
          model: "google-ai-ultra/gemini-4-neon",
          currentModeId: "full",
          metadata: {
            [SMART_ROUTER_ROUTE_METADATA_KEY]: {
              routeId: "design",
              routeName: "Design / UI",
              decidedAt: new Date(NOW - HOUR).toISOString(),
              provider: "omp",
              model: "google-ai-ultra/gemini-4-neon",
              tier: "primary",
              reason: "primary_order",
              reasonSummary: "init",
              switches: [],
            },
          },
        },
      });
      const ompMonthlyEvent = {
        agent: ompHarness.agent as never,
        turnId: "turn-1",
        outcome: { kind: "failed" as const, error: { message: "You've reached your monthly Google AI Ultra allowance" } },
      };
      expect((await pi.onTurnAfter(ompMonthlyEvent, ompHarness.paseo as never)).handled).toBe(false);
      const handoffs: BotHandoffParams[] = [];
      const ar = new AutoResumeCoordinator(ompHarness.reporter, {
        indexPath: join(dir, "idx.json"),
        legacyIndexPath: join(dir, "legacy.json"),
        now: () => NOW,
        getConfig: () => cfg,
        usageCache,
        probeUsage: async () => reports,
        handoffToBot: async (_p, params) => { handoffs.push(params); return { botName: "Flow", botAgentId: "bot-1" }; },
      });
      await ar.onTurnAfter(ompMonthlyEvent, ompHarness.paseo as never);
      expect(switches).toHaveLength(0);
      expect(handoffs).toHaveLength(1);
      expect(handoffs[0]?.noAutoDowngrade).toBe(true);

      // 3) Deleted route OAuth expiry fails closed (does not search full catalog)
      const delHarness = createHarness({
        agent: {
          provider: "omp",
          model: "google-ai-ultra/gemini-4-neon",
          currentModeId: "full",
          metadata: {
            [SMART_ROUTER_ROUTE_METADATA_KEY]: {
              routeId: "deleted-route",
              routeName: "Deleted",
              decidedAt: new Date(NOW - HOUR).toISOString(),
              provider: "omp",
              model: "google-ai-ultra/gemini-4-neon",
              tier: "primary",
              reason: "primary_order",
              reasonSummary: "init",
              switches: [],
            },
          },
        },
      });
      expect(
        (await pi.onTurnAfter(
          { agent: delHarness.agent as never, turnId: "turn-1", outcome: { kind: "failed", error: { message: "invalid_grant" } } },
          delHarness.paseo as never,
        )).handled,
      ).toBe(false);
      expect(switches).toHaveLength(0);

      ar.dispose();
      usageCache.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F12, F13, F14, F15, F16, F18: window kinds, mixed origins, threshold=0 due recovery, transient cancel error, empty catalog, and honest copy", async () => {
    // F12a: Upstream weekly 120m with ready probe + unknown 120m both escalate under wait_only
    const detectedWeekly = detectRateLimitStop({
      outcome: { kind: "failed", error: { message: "Weekly usage limit reached, resets in 120 minutes", code: "rate_limit_exceeded" } },
      errorMessages: [],
      closingAssistantText: "",
      nowMs: NOW,
    });
    expect(detectedWeekly?.windowKind).toBe("weekly");
    const weeklyWaitOnly = decideRateLimitRecovery({
      originKind: "routed_active",
      routeWaitPolicy: { kind: "wait_only" },
      globalThresholdMinutes: 50,
      routeFailoverEnabled: true,
      readiness: { status: "ready", windowLabel: "5h" },
      detected: { transient: false, resetAtMs: NOW + 120 * MIN, windowKind: "weekly" },
      sideEffectBlocked: false,
      loopBudgetExhausted: false,
      nowMs: NOW,
    });
    expect(weeklyWaitOnly.kind).toBe("bot_handoff");

    const unknownWaitOnly = decideRateLimitRecovery({
      originKind: "routed_active",
      routeWaitPolicy: { kind: "wait_only" },
      globalThresholdMinutes: 50,
      routeFailoverEnabled: true,
      readiness: { status: "ready", windowLabel: null },
      detected: { transient: false, resetAtMs: NOW + 120 * MIN, windowKind: "unknown" },
      sideEffectBlocked: false,
      loopBudgetExhausted: false,
      nowMs: NOW,
    });
    expect(unknownWaitOnly.kind).toBe("bot_handoff");

    // F12b: Mixed blocking windows (10m session + unknown weekly) -> wait is Infinity (must failover, not wait 10m!)
    const mixedReadiness = evaluateUsageReadiness({
      provider: "codex",
      model: "gpt-6.3-astra",
      reports: [
        makeReport("codex", [
          { id: "five_hour", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 10 * MIN).toISOString(), durationSeconds: 18_000 },
          { id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: null, durationSeconds: 604_800 },
        ]),
      ],
      nowMs: NOW,
    });
    expect(mixedReadiness.status).toBe("exhausted");
    if (mixedReadiness.status === "exhausted") {
      expect(mixedReadiness.resetsAtMs).toBeNull();
    }
    const mixedDecision = decideRateLimitRecovery({
      originKind: "routed_active",
      routeWaitPolicy: { kind: "threshold", minutes: 50 },
      globalThresholdMinutes: 50,
      routeFailoverEnabled: true,
      readiness: mixedReadiness,
      detected: { transient: false, resetAtMs: NOW + 10 * MIN },
      sideEffectBlocked: false,
      loopBudgetExhausted: false,
      nowMs: NOW,
    });
    expect(mixedDecision.kind).toBe("try_failover");

    // F13: Route provenance takes precedence over stray directReroute: false, and create hook strips directReroute
    const routes = parseSmartRouterConfig({
      routes: [{ id: "design", name: "Design / UI", failoverPolicy: { mode: "wait_only" }, candidates: [{ provider: "claude", model: "claude-opus-5-6", tier: "primary" }] }],
    }).routes;
    expect(
      classifySessionOrigin(
        {
          [SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]: false,
          [SMART_ROUTER_ROUTE_METADATA_KEY]: {
            routeId: "design",
            routeName: "Design / UI",
            decidedAt: new Date(NOW).toISOString(),
            provider: "claude",
            model: "claude-opus-5-6",
            tier: "primary",
            reason: "primary_order",
            reasonSummary: "init",
            switches: [],
          },
        },
        routes,
      ).kind,
    ).toBe("routed_active");

    const dir = await mkdtemp(join(tmpdir(), "sr-f13-f16-"));
    try {
      const createCfg = parseSmartRouterConfig({
        routes: [{ id: "design", name: "Design / UI", failoverPolicy: { mode: "wait_only" }, candidates: [{ provider: "claude", model: "claude-opus-5-6", tier: "primary" }] }],
      });
      const createCache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => [makeReport("claude", [{ id: "five_hour", label: "5h", usedPct: 5, remainingPct: 95, resetsAt: new Date(NOW + 4 * HOUR).toISOString() }])],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [makeMeta({ id: "claude" })] }),
      });
      await createCache.refreshUsage(null);
      const createRes = await handleAgentCreateBefore(
        {
          request: {
            config: { provider: "smart-router" as never, model: "design", cwd: dir },
            metadata: { [SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]: false },
            workspaceId: "ws-1",
          },
        },
        {
          paseo: createHarness({}).paseo as never,
          getConfig: () => createCfg,
          usageCache: createCache,
          decisionLog: new DecisionLogStore(join(dir, "dec.json")),
          now: () => NOW,
        },
      );
      expect(createRes?.metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]).toBeUndefined();
      expect(createRes?.metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY]).toBeDefined();

      // F14: threshold=0 on an already-due wait job whose quota recovered resumes in-place (never fails over!)
      const hDue = createHarness({
        agent: {
          provider: "claude",
          model: "claude-opus-5-6",
          lastUserMessageAt: new Date(NOW - 5 * MIN).toISOString(),
          metadata: {
            [AUTO_RESUME_METADATA_KEY]: {
              jobId: "due-job",
              stopTurnId: "turn-1",
              mode: "wait",
              provider: "claude",
              model: "claude-opus-5-6",
              windowId: "five_hour",
              windowLabel: "5h",
              reasonMessage: "5h limit",
              stoppedAt: new Date(NOW - 10 * MIN).toISOString(),
              dueAt: new Date(NOW - 1_000).toISOString(),
              resetAt: new Date(NOW - 1_000).toISOString(),
              baseline: new Date(NOW - 5 * MIN).toISOString(),
              attempts: 0,
              maxAttempts: 3,
              verifyChecks: 0,
              lastSentAt: null,
              status: "waiting",
              statusNote: "waiting",
              delegatedBot: null,
            },
          },
        },
      });
      const dueSwitches: ProviderSwitchParams[] = [];
      const dueCoord = new AutoResumeCoordinator(hDue.reporter, {
        indexPath: join(dir, "due-idx.json"),
        legacyIndexPath: join(dir, "due-legacy.json"),
        now: () => NOW,
        getConfig: () =>
          parseSmartRouterConfig({
            recovery: { enabled: true, routeFailoverEnabled: true, routeFailoverMinWaitMinutes: 0 },
          }),
        probeUsage: async () => [
          makeReport("claude", [{ id: "five_hour", label: "5h", usedPct: 0, remainingPct: 100, resetsAt: new Date(NOW + 5 * HOUR).toISOString() }]),
        ],
        switchProvider: async (p) => { dueSwitches.push(p); },
      });
      await dueCoord.recover(hDue.paseo as never);
      expect(dueSwitches).toHaveLength(0);
      expect(hDue.sends).toHaveLength(1);
      dueCoord.dispose();

      // F15 split into dedicated test below (exercises full refreshForRecovery 5.35s transient-retry window).

      // F16: In-route failover skips candidate with empty unverified catalog models when verified candidate exists
      const f16Cfg = parseSmartRouterConfig({
        routes: [
          {
            id: "feature",
            name: "Feature",
            strategy: "priority",
            candidates: [
              { provider: "claude", model: "claude-opus-5-6", tier: "primary" },
              { provider: "codex", model: "gpt-6.3-astra", tier: "primary" },
              { provider: "antigravity", model: "gemini-4-neon", tier: "secondary" },
            ],
          },
        ],
        recovery: { enabled: true, routeFailoverEnabled: true, routeFailoverMinWaitMinutes: 50 },
      });
      const hCat = createHarness({
        agent: {
          provider: "claude",
          model: "claude-opus-5-6",
          currentModeId: "bypassPermissions",
          metadata: {
            [SMART_ROUTER_ROUTE_METADATA_KEY]: {
              routeId: "feature",
              routeName: "Feature",
              decidedAt: new Date(NOW - HOUR).toISOString(),
              provider: "claude",
              model: "claude-opus-5-6",
              tier: "primary",
              reason: "primary_order",
              reasonSummary: "init",
              switches: [],
            },
          },
        },
        catalog: [
          { id: "claude", provider: "claude", available: true, disabled: false, models: [{ id: "claude-opus-5-6" }], modes: [{ id: "bypassPermissions" }] },
          { id: "codex", provider: "codex", available: true, disabled: false, models: [], modes: [{ id: "full-access" }] },
          { id: "antigravity", provider: "antigravity", available: true, disabled: false, models: [{ id: "gemini-4-neon" }], modes: [{ id: "full-access" }] },
        ],
      });
      const catReports = [
        makeReport("claude", [{ id: "five_hour", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 2 * HOUR).toISOString(), durationSeconds: 18_000 }]),
        makeReport("codex", [{ id: "five_hour", label: "5h", usedPct: 5, remainingPct: 95, resetsAt: new Date(NOW + 4 * HOUR).toISOString(), durationSeconds: 18_000 }]),
        makeReport("antigravity", [
          { id: "gemini-5h", label: "Gemini 5h", usedPct: 5, remainingPct: 95, resetsAt: new Date(NOW + 4 * HOUR).toISOString() },
          { id: "gemini-weekly", label: "Gemini Weekly", usedPct: 5, remainingPct: 95, resetsAt: new Date(NOW + 80 * HOUR).toISOString() },
        ]),
      ];
      const catCache = new SmartRouterUsageCache({
        statePath: join(dir, "cat-state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => catReports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [makeMeta({ id: "claude" }), makeMeta({ id: "codex" }), makeMeta({ id: "antigravity" })],
        }),
      });
      const catSwitches: ProviderSwitchParams[] = [];
      const catCoord = new AutoResumeCoordinator(hCat.reporter, {
        indexPath: join(dir, "cat-idx.json"),
        legacyIndexPath: join(dir, "cat-legacy.json"),
        now: () => NOW,
        getConfig: () => f16Cfg,
        usageCache: catCache,
        probeUsage: async () => catReports,
        switchProvider: async (p) => { catSwitches.push(p); },
      });
      await catCoord.onTurnAfter(
        { agent: hCat.agent as never, turnId: "turn-1", outcome: { kind: "failed", error: { message: "5-hour usage limit reached", code: "rate_limit_exceeded" } } },
        hCat.paseo as never,
      );
      expect(catSwitches).toHaveLength(1);
      expect(catSwitches[0]?.provider).toBe("antigravity");
      catCoord.dispose();
      catCache.dispose();
      createCache.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    // F18: deliveryStatus "sending" badge/headline & failover_disabled handoffReason copy
    const sendingState = {
      jobId: "j-send",
      mode: "delegated" as const,
      provider: "codex",
      model: "gpt-6.3-astra",
      windowId: null,
      windowLabel: null,
      reasonMessage: "5h limit",
      stoppedAt: new Date(NOW).toISOString(),
      dueAt: new Date(NOW + 15 * MIN).toISOString(),
      resetAt: new Date(NOW + 2 * HOUR).toISOString(),
      baseline: new Date(NOW - MIN).toISOString(),
      attempts: 0,
      maxAttempts: 3,
      verifyChecks: 0,
      lastSentAt: new Date(NOW).toISOString(),
      status: "waiting" as const,
      statusNote: "正在通知归属 Bot 处理本次限额",
      delegatedBot: null,
      deliveryStatus: "sending" as const,
      thresholdMinutes: 50,
      delegationGuard: {
        scope: "direct_same_family" as const,
        familyLocked: true,
        sourceModelFamily: "openai" as const,
        noAutoDowngrade: false,
        handoffReason: "failover_disabled" as const,
      },
    };
    expect(formatBadgeLabel(sendingState, NOW)).toBe("通知 Bot 中");
    expect(
      recoveryHeadline({ kind: "quota", agentId: "a", workspaceId: null, title: "t", state: sendingState }),
    ).toContain("正在通知");
    expect(
      recoveryHeadline({
        kind: "quota",
        agentId: "a",
        workspaceId: null,
        title: "t",
        state: { ...sendingState, deliveryStatus: "delivered", delegatedBot: "Flow" },
      }),
    ).toContain("自动切模已关闭");
  });

  test(
    "F15: transient refresh error during stale cancel() preserves newer tracked job across full refreshForRecovery window",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "sr-f15-refresh-"));
      const restoreClock = installRecoveryClock(NOW);
      try {
        const hErr = createHarness({
          agent: {
            metadata: {
              [AUTO_RESUME_METADATA_KEY]: {
                jobId: "live-job-9",
                mode: "delegated",
                provider: "claude",
                model: "claude-opus-5-6",
                windowId: "five_hour",
                windowLabel: "5h",
                reasonMessage: "limit",
                stoppedAt: new Date(NOW).toISOString(),
                dueAt: new Date(NOW + 15 * MIN).toISOString(),
                resetAt: new Date(NOW + 2 * HOUR).toISOString(),
                baseline: new Date(NOW - MIN).toISOString(),
                attempts: 0,
                maxAttempts: 3,
                verifyChecks: 0,
                lastSentAt: new Date(NOW).toISOString(),
                status: "waiting",
                statusNote: "delegated",
                delegatedBot: "Flow",
              },
            },
          },
        });
        const errCoord = new AutoResumeCoordinator(hErr.reporter, {
          indexPath: join(dir, "err-idx.json"),
          legacyIndexPath: join(dir, "err-legacy.json"),
          now: () => NOW,
        });
        try {
          await errCoord.recover(hErr.paseo as never);
          const reads: number[] = [];
          hErr.handle.refresh = async () => {
            reads.push(Date.now() - NOW);
            throw new Error("transient network blip");
          };
          const canceled = errCoord.cancel(
            { agentId: hErr.agent.id, jobId: "old-job-1" },
            hErr.paseo as never,
          );
          await jest.advanceTimersByTimeAsync(5_349);
          expect(reads).toEqual([0, 100, 350, 850, 1_850, 3_350]);
          await jest.advanceTimersByTimeAsync(1);
          const cancelRes = await canceled;
          expect(reads.slice(6)).toEqual([5_350]);
          expect(cancelRes.canceled).toBe(false);
          expect(errCoord.snapshot().entries.map((e) => e.state.jobId)).toEqual(["live-job-9"]);
        } finally {
          errCoord.dispose();
        }
      } finally {
        restoreClock();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
