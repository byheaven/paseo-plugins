import { afterEach, describe, expect, jest, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTO_RESUME_METADATA_KEY, parseRecoverySwitches, RECOVERY_SWITCHES_METADATA_KEY, SMART_ROUTER_ROUTE_METADATA_KEY } from "../shared/route-metadata";
import { parseSmartRouterConfig } from "../shared/settings";
import { resolveSmartRoute, selectPoolWindows } from "../shared/routing-engine";
import { classifyAntigravityPool } from "../shared/antigravity-pool";
import { evaluateStrictSubscriptionAdmission } from "../shared/quota-rebound";
import { hasAntigravityNoCreditsLaunch } from "./account-identity";
import { AntigravityUsage } from "./antigravity-usage";
import { DecisionLogStore } from "./decision-log";
import { parseAntigravityUsagePayload } from "./engine-profile-probes";
import { readHostProviderMetaResult } from "./provider-profile-store";
import { handleAgentCreateBefore, enforceStrictNoCreditsBurnAtOpen } from "./route-hook";
import { CooldownStore } from "./cooldown-store";
import { createAntigravitySidebarUsageSource } from "./antigravity-usage-source";
import { PiFallbackCoordinator } from "./pi-fallback";
import { ErrorRetryCoordinator } from "./error-retry";
import { classifyErrorForRetry, readAgentErrorRetryState } from "../shared/error-retry";
import { AutoResumeCoordinator } from "./auto-resume";
import { detectRateLimitStop } from "../shared/auto-resume";
import type { ProviderSwitchParams } from "./provider-switch";
import { SmartRouterUsageCache } from "./usage-cache";
import { createSmartRouterUsageSource } from "./usage-source";

const official = "antigravity";
const isolated = "antigravity-work";
const demand = { antigravityProviders: [official] };
const manual = { antigravityProviders: "all", forceAntigravity: true } as const;
const now = Date.parse("2026-09-20T16:00:00Z");
const reset = "2026-09-21T08:00:00Z";

afterEach(() => { jest.useRealTimers(); });

function envelope(remaining = 0.86) {
  return {
    status: "SUCCESS",
    num_turns: 0,
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: remaining, reset_time: reset },
              { id: "gemini-5h", window: "5h", remaining_fraction: 0.75 },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 0.4, reset_time: reset },
              { id: "3p-5h", window: "5h", remaining_fraction: 0 },
            ],
          },
        ],
      },
    },
  };
}

const settings = parseSmartRouterConfig({
  routes: [
    { id: "work", name: "Work", strategy: "priority", candidates: [
      { provider: official, model: "gemini-4-neon", tier: "primary" },
      { provider: isolated, model: "gemini-4-neon", tier: "secondary" },
    ] },
  ],
});

async function setup(onlyOfficial = false, clock?: () => number) {
  const home = await mkdtemp(join(tmpdir(), "smart-router-usage-"));
  const paseoHome = join(home, ".paseo");
  const slot = join(home, "accounts/work");
  const data = join(slot, ".gemini", "antigravity-cli");
  await mkdir(data, { recursive: true, mode: 0o700 });
  await chmod(slot, 0o700);
  await chmod(data, 0o700);
  await mkdir(paseoHome);
  await writeFile(join(data, "antigravity-oauth-token"), "test-presence");
  const providers = {
    [official]: { enabled: true, command: ["agy", "--settings", '{"useG1Credits":false}', "acp", "--disable-telemetry"] },
    [isolated]: {
      command: ["agy", "acp", "--gemini-dir", join(slot, ".gemini"), "--app-data-dir", "antigravity-cli"],
      env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
    },
  };
  const save = () => writeFile(join(paseoHome, "config.json"), JSON.stringify({ agents: { providers } }));
  await save();
  const host = {
    providers: {
      snapshot: async () => ({ providers: Object.keys(providers).map(provider => ({
        provider, available: true, models: [{ id: "gemini-4-neon" }],
      })) }),
    },
  };
  const state = {
    now,
    account: "private-user",
    isolatedAccount: "isolated-user",
    disabled: false,
    configured: [] as string[],
    identityChecks: 0,
    metadataError: false,
    onIdentity: async () => {},
    remaining: 0.86,
    partnerSession: "active",
    fail: false,
    queried: [] as string[],
    onQuery: async () => {},
    adjustUsage: (_payload: ReturnType<typeof envelope>) => {},
  };
  const nowMs = clock ?? (() => state.now);
  const cache = new SmartRouterUsageCache({
    statePath: join(home, "state.json"),
    homeOverride: home,
    now: nowMs,
    getAntigravityProviders: () => state.configured,
    getDisabledFamilies: () => state.disabled ? ["better-paseo-antigravity"] : [],
    readDisabledProviders: async () => new Set(),
    readProviderMetaResult: async () => state.metadataError
      ? { readError: true, meta: [] }
      : readHostProviderMetaResult({ paseoHome, homeOverride: home }),
    probeUsage: async () => onlyOfficial ? [] : [{
      sourceId: "codex", status: "available", windows: [], balances: [], planLabel: null,
    }, {
      sourceId: official, status: "available", accountLabel: "stale-private", planLabel: null,
      windows: parseAntigravityUsagePayload(envelope(1)).windows, balances: [],
      observedAt: "2024-01-01T00:00:00Z",
    }],
    antigravity: {
      identity: async (dir: string) => {
        state.identityChecks++;
        await state.onIdentity();
        return dir === slot ? state.isolatedAccount : state.account;
      },
      usage: async (dir: string) => {
        state.queried.push(dir);
        await state.onQuery();
        if (state.fail) throw new Error("private-credential");
        const payload = envelope(dir === slot ? 0.66 : state.remaining);
        state.adjustUsage(payload);
        const partner = payload.command.data.groups[1]!.buckets;
        if (state.partnerSession === "unactivated") {
          partner[0]!.remaining_fraction = 1;
          partner.pop();
        } else if (state.partnerSession === "disabled") {
          Object.assign(partner[1]!, { disabled: true, remaining_fraction: 1 });
        }
        return parseAntigravityUsagePayload(payload).windows;
      },
    },
  });
  const source = createSmartRouterUsageSource({ usageCache: cache, getConfig: () => settings, now: nowMs });
  const read = () => cache.peekReports().filter(r => r.sourceId !== "codex");
  const close = async () => { cache.dispose(); await rm(home, { recursive: true, force: true }); };
  return { home, slot, paseoHome, host: host as never, state, providers, save, cache, source, read, close };
}

describe("Antigravity completed turns", () => {
  const session = "⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 4h32m29s.";
  const weekly = "⚠ Weekly third-party usage limit reached. Resets in 2d3h.";
  const novel = "⚠ Model access paused until the next refresh.";
  const partner = "claude-opus-5-5";
  const neon = "gemini-4-neon";
  const sessionReset = new Date(now + 4 * 3_600_000).toISOString();

  async function run(text: string, options: {
    model?: string | null;
    omitReset?: boolean;
    exhausted?: "3p-weekly" | "3p-5h" | "gemini-5h" | "none";
    before?: Record<string, unknown>;
    waitOnly?: boolean;
    failProbe?: boolean;
    takeover?: boolean;
    budgetSpent?: boolean;
  } = {}) {
    const { cache, home, paseoHome, state, close } = await setup(true);
    const cooldownStore = new CooldownStore(join(home, "cooldowns.json"));
    const modeId = "full-access";
    const model = options.model === undefined ? partner : options.model;
    const config = parseSmartRouterConfig({
      routes: [{ id: "design", name: "Design", strategy: "priority",
        failoverPolicy: { mode: options.waitOnly ? "wait_only" : "inherit" },
        candidates: [
          { provider: official, model: partner, modeId, tier: "primary", thinkingOptionId: "high" },
          { provider: official, model: neon, modeId, tier: "secondary", thinkingOptionId: "xhigh" },
        ],
      }],
      recovery: { enabled: true, routeFailoverEnabled: true, routeFailoverMinWaitMinutes: 50 },
    });
    const agent = {
      id: "worker", provider: official, model, currentModeId: modeId, status: "idle",
      lastUserMessageAt: new Date(now - 10_000).toISOString(),
      labels: { "smart-router.no-credits-burn": "true" },
      metadata: { [SMART_ROUTER_ROUTE_METADATA_KEY]: {
        routeId: "design", routeName: "Design", decidedAt: new Date(now - 60_000).toISOString(),
        provider: official, model, tier: "primary", reason: "primary_order", reasonSummary: "initial", switches: [],
      } } as Record<string, unknown>,
    };
    if (options.budgetSpent) {
      agent.metadata[RECOVERY_SWITCHES_METADATA_KEY] = [1, 2].map(n => ({
        id: String(n), status: "committed", at: new Date(now - n * 60_000).toISOString(),
        fromProvider: "codex", fromModel: null, trigger: "quota_failover", toProvider: official, toModel: model,
      }));
    }
    const turnId = "turn";
    const entries = [
      { type: "user_message", text: "Continue" },
      ...(options.before ? [options.before] : []),
      { type: "assistant_message", text },
    ].map(item => ({ turnId, item, provider: official }));
    const handle = {
      refresh: async () => ({ agent: { ...agent, metadata: { ...agent.metadata } } }),
      setMetadata: async (patch: Record<string, unknown>) => { Object.assign(agent.metadata, patch); },
      timeline: { refetch: async () => ({ entries }) },
    };
    const paseo = {
      providers: { snapshot: async () => ({ entries: [{
        id: official, label: official, available: true, disabled: false,
        models: [partner, neon].map(id => ({ id, label: id, thinkingOptions: [{ id: "xhigh", label: "Extra" }] })),
        modes: [{ id: modeId, label: "Full" }], thinkingOptions: [],
      }] }) },
      agents: { ref: () => handle, subscribe: () => () => {} },
    };
    const switches: ProviderSwitchParams[] = [];
    const failures: unknown[] = [];
    const handoffs: string[] = [];
    const retry = new ErrorRetryCoordinator({
      reportFailure: async (_agent, _turn, _message, _paseo, details) => { failures.push(details?.failureKind); },
    }, {
      usageCache: cache, cooldownStore, now: () => state.now, getConfig: () => config,
      indexPath: join(home, "retry.json"), legacyIndexPath: join(home, "retry-legacy.json"),
    });
    const coordinator = new AutoResumeCoordinator({
      reportFailure: async (_agent, _turn, _message, _paseo, details) => { failures.push(details?.retrySummary); },
    }, {
      usageCache: cache, cooldownStore, now: () => state.now, getConfig: () => config, paseoHome,
      indexPath: join(home, "index.json"), legacyIndexPath: join(home, "legacy.json"),
      handoffToBot: async (_, request) => {
        handoffs.push(request.handoffReason ?? "");
        return { botName: "Owner", botAgentId: "owner" };
      },
      switchProvider: async request => { switches.push(request); },
    });
    try {
      // Warm the cache with the opposite verdict. A generic forceRefresh alone reuses this reading.
      state.partnerSession = options.exhausted === "none" || options.failProbe ? "active" : "unactivated";
      await cache.refreshUsage(paseo as never, demand);
      state.partnerSession = "active";
      state.now += 1_000;
      state.fail = !!options.failProbe;
      state.adjustUsage = payload => {
        if (options.takeover) agent.lastUserMessageAt = new Date(state.now).toISOString();
        for (const group of payload.command.data.groups) {
          for (const bucket of group.buckets) {
            bucket.remaining_fraction = bucket.id === (options.exhausted ?? "3p-5h") ? 0
              : bucket.id === "3p-5h" && options.exhausted === "none" ? 0.001 : 0.75;
            if (bucket.window === "5h" && !options.omitReset) Object.assign(bucket, { reset_time: sessionReset });
          }
        }
      };
      const event = { agent: agent as never, turnId, outcome: { kind: "completed" as const } };
      const { handled } = await coordinator.onTurnAfter(event, paseo as never);
      if (!handled) await retry.onTurnAfter(event, paseo as never);
      return { handled, switches, failures, handoffs, probes: state.queried.length - 1,
        retryJob: readAgentErrorRetryState(agent.metadata),
        wait: agent.metadata[AUTO_RESUME_METADATA_KEY], cooldowns: cooldownStore.peekActive(state.now) };
    } finally {
      coordinator.dispose();
      retry.dispose();
      cooldownStore.dispose();
      await close();
    }
  }

  test.each([
    [session, "session", 16_349],
    ["⚠ 5-hour third-party usage limit reached.\nResets in 4h32m29s.", "session", 16_349],
    ["⚠ Weekly third-party usage limit reached. Quota refreshes in 2d3h.", "weekly", 183_600],
    [weekly, "weekly", 183_600],
    ["⚠️ 5-hour usage limit reached. Resets in 32m29s.", "session", 1_949],
    ["⚠ 5-hour third-party usage limit reached. Try again when your quota resets in 2h.", "session", 7_200],
    ["⚠ 5h 3p usage limit exceeded. Resets in 29s.", "session", 29],
    ["⚠ Third-party usage limit reached. Resets in 3m.", "unknown", 180],
  ] as const)("parses the reset independently of probe availability: %s", (text, windowKind, seconds) => {
    expect(detectRateLimitStop({
      outcome: { kind: "completed" }, errorMessages: [], closingAssistantText: text, nowMs: now,
    })).toMatchObject({ windowKind, resetAtMs: now + seconds * 1_000, transient: false });
  });

  test.each([
    [session, "3p-5h"], [weekly, "3p-weekly"], [novel, "3p-5h"],
    ["⚠ Partner capacity depleted for this cycle.", "3p-5h"],
    ["⚠ 5-hour third-party usage limit reached.\nResets in 4h32m29s.", "3p-5h"],
    ["Provider warning: ⚠ 5-hour third-party usage limit reached. Resets in 4h32m29s.", "3p-5h"],
    ["⚠5-hour third-party usage limit reached. Resets in 4h32m29s.", "3p-5h"],
    ["⚠ 5-hour third-party usage limit reached. Use Gemini models or wait for reset. Resets in 4h32m29s.", "3p-5h"],
    ["⚠ 5-hour third-party usage limit reached. You can switch to Gemini models. Resets in 4h32m29s.", "3p-5h"],
    ["⚠ 5-hour third-party usage limit reached. Allocation refreshes in 3h.", "3p-5h"],
    ["Let me check the repo.\n⚠ HTTP 429: too many requests", "3p-5h"],
    ["好的，我先排查一下。\n⚠ You have exhausted your capacity on this model. Your quota will reset after 2h30m.", "3p-5h"],
    ["⚠ You have exhausted your capacity. Try again when your quota resets in 2h.", "3p-5h"],
    ["⚠ Requests throttled. Retry in 30m.", "3p-weekly"],
    ["Provider warning: Model access paused until the next refresh.", "3p-weekly"],
  ] as const)("switches in route once for %s", async (text, exhausted) => {
    const result = await run(text, { exhausted });
    expect(result.switches).toMatchObject([{ provider: official, model: neon, modeId: "full-access", thinkingOptionId: "xhigh" }]);
    expect(result.probes).toBe(1);
    expect(result.cooldowns).toMatchObject([{ modelPool: "3p", windowId: exhausted,
      windowKind: exhausted === "3p-5h" ? "session" : "weekly",
      resetsAt: exhausted === "3p-5h" ? sessionReset : new Date(reset).toISOString() }]);
  });

  test("wait-only uses the actual session reset and a failed send blocks even an explicit stop", async () => {
    const waiting = await run(novel, { waitOnly: true });
    expect(waiting.switches).toEqual([]);
    expect(waiting.wait).toMatchObject({ mode: "wait", windowKind: "session", resetAt: sessionReset });
    const blocked = await run(session, { before: { type: "tool_call", name: "send_message", status: "failed" } });
    expect(blocked.switches).toEqual([]);
    expect(blocked.failures).toMatchObject([{ disposition: "side_effect_blocked" }]);
  });

  test.each([
    [novel, { exhausted: "none" }], [novel, { failProbe: true }],
    [novel, { model: neon }], [novel, { exhausted: "gemini-5h" }],
  ] as const)("no fallback without fresh exhaustion of this model's pool: %s %j", async (text, options) => {
    expect(await run(text, options)).toMatchObject({ handled: false, probes: 1, switches: [], cooldowns: [] });
  });

  test("an explicit five-hour stop still schedules a wait if the probe is unavailable", async () => {
    const result = await run(session, { waitOnly: true, failProbe: true });
    expect(result.wait).toMatchObject({
      mode: "wait", windowKind: "session", resetAt: new Date(now + 1_000 + 16_349_000).toISOString(),
    });
  });

  test("only an explicit matching stop can supply a missing session reset", async () => {
    const resetAt = new Date(now + 1_000 + 16_349_000).toISOString();
    expect(await run(session, { waitOnly: true, omitReset: true })).toMatchObject({
      switches: [], handoffs: [], wait: { mode: "wait", windowKind: "session", resetAt },
      cooldowns: [{ windowId: "3p-5h", resetsAt: resetAt }],
    });
    expect(await run(novel, { omitReset: true })).toMatchObject({ handled: false, switches: [], cooldowns: [] });
    expect(await run(weekly, { omitReset: true, waitOnly: true })).toMatchObject({
      switches: [], handoffs: ["wait_only_long_horizon"],
    });
  });

  test("model-independent notices survive missing model metadata but probe fallback does not", async () => {
    expect(await run("⚠ HTTP 429: too many requests", { model: null })).toMatchObject({ handled: true });
    expect(await run(novel, { model: null })).toMatchObject({ handled: false, probes: 0, switches: [] });
  });

  test.each([
    [session, neon],
    ["⚠ 5-hour Gemini usage limit reached. Resets in 2h.", partner],
    ["⚠ 5-hour third-party usage limit exhausted. Please try again in a minute.", neon],
    ["⚠ 5-hour third-party usage limit. Please try again in a minute.", neon],
  ])("neither recovery nor generic retry acts on a foreign pool: %s", async (text, model) => {
    expect(await run(text, { model })).toMatchObject({
      handled: false, probes: 0, switches: [], cooldowns: [], failures: [], retryJob: null,
    });
  });

  test.each([
    "⚠ 5-hour third-party usage limit exhausted. Please try again in a minute.",
    "⚠ 5-hour third-party usage limit. Resets in 4h32m29s.",
  ])("quota notices cannot fall through to transient retry: %s", text => {
    expect(classifyErrorForRetry({
      provider: official, model: partner, outcome: { kind: "completed" }, nowMs: now,
      closingAssistantText: text, hasAssistantText: true, hasToolResults: false, errorMessages: [], noticeMessages: [],
    })).toMatchObject({ retryable: false, isRateLimit: true });
  });

  test("an explicitly named foreign pool cannot trigger fallback when the local pool is exhausted", async () => {
    const ignored = { handled: false, probes: 0, switches: [], cooldowns: [], retryJob: null };
    expect(await run("⚠ Partner capacity depleted.", { model: neon, exhausted: "gemini-5h" })).toMatchObject(ignored);
    expect(await run("⚠ Gemini capacity depleted.")).toMatchObject(ignored);
    expect(await run("⚠ Gemini capacity depleted.", { model: neon, exhausted: "gemini-5h" })).toMatchObject({
      probes: 1, cooldowns: [{ modelPool: "gemini", windowId: "gemini-5h" }],
    });
  });

  test("a new user turn during verification supersedes recovery", async () => {
    expect(await run(novel, { takeover: true })).toMatchObject({ probes: 1, switches: [], cooldowns: [] });
  });

  test("probe confirmation cannot spend a third switch or downgrade a weekly wait-only route", async () => {
    expect(await run(novel, { budgetSpent: true })).toMatchObject({ switches: [], handoffs: ["loop_guard"] });
    expect(await run(novel, { waitOnly: true, exhausted: "3p-weekly" })).toMatchObject({
      switches: [], handoffs: ["wait_only_long_horizon"],
    });
  });

  test.each([
    ["⚠ 注意，额度耗尽可能导致任务暂停。"], ["⚠ Remember to check your limits."],
    ["⚠ Service access is restricted to the admin dashboard."],
    ["⚠ Access is restricted to members of the design team."],
    ["⚠ Your access is blocked. Contact the administrator."],
    ["⚠ You have used all the available disk space."],
    ["⚠ The deployment failed. Try again in 5 minutes."],
    ["⚠ Model access paused is an example of a warning."],
    ["⚠ 5-hour third-party usage limit reached. The parser now handles this message."],
    [`The provider returned this message:\n${session}`], [`- Summary\n- ${novel}`],
    [`\`\`\`text\n${session}\n\`\`\``], ["⚠ Billing credits exhausted."],
    ["⚠ 5-hour third-party usage limit reached. Please upgrade your plan."],
    ["⚠ Authentication failed. Model access paused."], ["⚠ Context length exceeded."],
    [novel, { type: "error", message: "invalid_api_key" }],
    [novel, { type: "error", message: "billing_error" }],
    [novel, { type: "error", message: "context_length_exceeded" }],
    [novel, { type: "notification", level: "warning", message: "Out of AI credits" }],
    [novel, { type: "assistant_message", text: "The deployment is complete." }],
    [novel, { type: "tool_call", name: "read_file", status: "completed" }],
    [novel, { type: "tool_result", result: "Success" }],
  ] as const)("leaves replies and vetoed errors alone: %s %j", async (text, before = undefined) => {
    expect(await run(text, { before })).toMatchObject({
      handled: false, probes: 0, switches: [], cooldowns: [], retryJob: null,
    });
  });
});

describe("Antigravity subscription demand", () => {
  const noG1 = '{"useG1Credits":false}';
  test("admission and usage agree on explicit pre-acp settings in either form", async () => {
    const { providers, save, paseoHome, close } = await setup();
    try {
      for (const args of [
        ["acp", "--", "--settings", noG1], ["acp", "--settings", noG1],
        ["--gemini-dir", "--settings", noG1, "acp"], ["--settings", noG1],
        ["--app-data-dir", "acp", "--settings", noG1],
        ["--settings", noG1, "acp", "--settings=" + noG1],
        ["--settings", '{"useG1Credits":true,"useG1Credits":false}', "acp"],
      ]) {
        providers[official].command = ["agy", ...args];
        await save();
        expect(await hasAntigravityNoCreditsLaunch(official, paseoHome)).toBe(false);
      }
    } finally { await close(); }
  });

  test("equals settings produce a usable official quota", async () => {
    const { providers, save, cache, host, paseoHome, close } = await setup();
    try {
      providers[official].command = ["agy", "--settings=" + noG1, "acp"];
      await save();
      expect(await hasAntigravityNoCreditsLaunch(official, paseoHome)).toBe(true);
      await cache.refreshUsage(host, demand);
      expect(cache.peekOfficialAntigravityUsage()?.status).toBe("available");
    } finally { await close(); }
  });

  test.each([false, true])("strict open uses the target pool with a warm sibling, committed switch = %j", async switched => {
    const { cache, host, paseoHome, close } = await setup();
    try {
      await cache.refreshUsage(host, { forceRefresh: true, ...(switched ? demand : {}) });
      const request = {
        provider: official, purpose: "interactive" as const, env: { CODEX_HOME: "other", KEEP: "yes" },
        labels: { '"smart-router.no-credits-burn"': "true" },
        metadata: {
          "smart-router.targetModel": { provider: official, model: "gemini-4-neon" },
          "smart-router.recoverySwitches": switched ? [{
            id: "switch", status: "committed", at: new Date(now).toISOString(),
            fromProvider: "codex", fromModel: null, trigger: "quota_failover",
            toProvider: official, toModel: "claude-opus-5-5",
          }] : [],
        },
      };
      const opening = enforceStrictNoCreditsBurnAtOpen(request, {
        paseo: host, getConfig: () => settings, usageCache: cache, now: () => now,
        checkAntigravityNoCredits: id => hasAntigravityNoCreditsLaunch(id, paseoHome),
      });
      if (switched) await expect(opening).rejects.toThrow(/exhausted/);
      else await expect(opening).resolves.toEqual({ envChanged: true, nextEnv: { KEEP: "yes" } });
    } finally { await close(); }
  });

  test.each([
    ["committed", "gemini-4-neon", "claude-opus-5-5", false],
    ["committed", "claude-opus-5-5", "gemini-4-neon", true],
    ["pending", "claude-opus-5-5", "gemini-4-neon", false],
  ] as const)("strict reopen reconciles %s target %s with live model %s", async (status, toModel, model, allowed) => {
    const { cache, host, close } = await setup();
    try {
      await cache.refreshUsage(host, demand);
      const agent = { provider: official, model };
      const opening = enforceStrictNoCreditsBurnAtOpen({
        agentId: "worker", provider: official, purpose: "interactive", env: {},
        labels: { "smart-router.no-credits-burn": "true" },
        metadata: {
          "smart-router.targetModel": { provider: official, model: toModel },
          [RECOVERY_SWITCHES_METADATA_KEY]: [{
            id: "switch", status, at: new Date(now).toISOString(),
            fromProvider: "codex", fromModel: null, trigger: "quota_failover", toProvider: official, toModel,
          }],
        },
      }, {
        paseo: { agents: { ref: () => ({ refresh: async () => ({ agent }) }) } } as never,
        getConfig: () => settings, usageCache: cache, now: () => now, checkAntigravityNoCredits: async () => true,
      });
      if (allowed) await expect(opening).resolves.toMatchObject({ envChanged: false });
      else await expect(opening).rejects.toThrow(/exhausted/);
    } finally { await close(); }
  });

  test.each(["unactivated", "disabled"])("fresh %s partner quota needs no second probe", async kind => {
    const { cache, host, close, state } = await setup();
    try {
      state.partnerSession = kind;
      await cache.refreshUsage(host, demand);
      expect(state.queried).toHaveLength(1);
      state.fail = true;
      await enforceStrictNoCreditsBurnAtOpen({
        provider: official, purpose: "interactive", env: {},
        labels: { "smart-router.no-credits-burn": "true" },
        metadata: { "smart-router.targetModel": { provider: official, model: "claude-opus-5-5" } },
      }, {
        paseo: host, getConfig: () => settings, usageCache: cache, now: () => now,
        checkAntigravityNoCredits: async () => true,
      });
      expect(state.queried).toHaveLength(1);
    } finally { await close(); }
  });

  test.each([false, true])("Pi rechecks the actual launch after reservation, settings removed = %j", async remove => {
    const { providers, save, cache, paseoHome, close } = await setup();
    const agent = {
      id: "active", provider: "omp", model: "google-ai-ultra/gemini-4-neon",
      currentModeId: "full", workspaceId: "ws", metadata: {} as Record<string, unknown>,
      labels: { "smart-router.no-credits-burn": "true" },
    };
    let reservations = 0;
    const handle = {
      refresh: async () => ({ agent }),
      timeline: { refetch: async () => ({ entries: [
        { turnId: "turn", item: { type: "user_message", text: "Continue" } },
      ] }) },
      setMetadata: async (patch: Record<string, unknown>) => {
        Object.assign(agent.metadata, patch);
        if (parseRecoverySwitches(patch[RECOVERY_SWITCHES_METADATA_KEY]).some(s => s.status === "pending")) {
          reservations++;
          if (remove) {
            providers[official].command = ["agy", "acp"];
            await save();
          }
        }
      },
    };
    const paseo = {
      providers: { snapshot: async () => ({ entries: [{
        id: official, label: official, available: true, disabled: false,
        models: [{ id: "gemini-4-neon", label: "Neon", thinkingOptions: [] }],
        modes: [{ id: "full-access", label: "Full" }], thinkingOptions: [],
      }] }) },
      agents: { ref: () => handle },
      workspaces: { ref: () => ({ refresh: async () => ({ background: false }) }) },
    };
    const switched: string[] = [];
    const coordinator = new PiFallbackCoordinator({
      usageCache: cache, now: () => now, getConfig: () => settings,
      readDisabledProviders: async () => new Set(),
      checkAntigravityNoCredits: id => hasAntigravityNoCreditsLaunch(id, paseoHome),
      switchProvider: async request => { switched.push(request.provider); },
    });
    try {
      const event = { agent, turnId: "turn", outcome: { kind: "failed", error: { message: "invalid_grant" } } };
      await coordinator.onTurnAfter(event as never, paseo as never);
      expect(reservations).toBe(1);
      expect(switched).toEqual(remove ? [] : [official]);
      const switches = parseRecoverySwitches(agent.metadata[RECOVERY_SWITCHES_METADATA_KEY]);
      expect(switches.map(s => s.status)).toEqual(remove ? [] : ["committed"]);
      if (!remove) expect(agent.metadata["smart-router.targetModel"]).toEqual({ provider: official, model: "gemini-4-neon" });
    } finally { await close(); }
  });

  test("unknown names, contradictory periods, duplicate buckets and nonzero turns cannot grant a quota", () => {
    const sample = envelope();
    sample.command.data.groups[0]!.name = "private-user";
    const bad = [
      { id: "unrelated-weekly", window: "weekly", remaining_fraction: 1 },
      { id: "gemini-5h", window: "weekly", remaining_fraction: 1 },
      { id: "gemini-weekly", window: "weekly", remaining_fraction: 1.01 },
    ];
    sample.command.data.groups[0]!.buckets = bad;
    const windows = parseAntigravityUsagePayload(sample).windows;
    expect(windows.map(w => w.id)).toEqual(["3p-weekly", "3p-5h"]);
    expect(selectPoolWindows(official, "gemini-4-neon", windows)).toEqual({ weekly: null, session: null });
    expect(selectPoolWindows(official, "claude-opus-5-5", windows).session?.remainingPct).toBe(0);
    expect(parseAntigravityUsagePayload({ ...envelope(), num_turns: 1 }).windows).toEqual([]);
    const duplicate = envelope();
    duplicate.command.data.groups[0]!.buckets.push({ id: "gemini-weekly", window: "weekly", remaining_fraction: 0 });
    expect(parseAntigravityUsagePayload(duplicate).windows.some(w => w.id === "gemini-weekly")).toBe(false);
    const named = envelope();
    named.command.data.groups[0]!.name = "private-user";
    expect(JSON.stringify(parseAntigravityUsagePayload({ ...named, email: "private-user" }))).not.toContain("private-user");
  });

  test("a warm global report cannot hide an unqueried account, or keep that account alive past its own expiry", async () => {
    const { home, slot, host, cache, source, read, state, close } = await setup();
    try {
      await cache.refreshUsage(host, { forceRefresh: true });
      await source.discover({ kind: "session", provider: "smart-router", env: {} });
      expect(read()).toEqual([]);
      expect(state.queried).toEqual([]);
      const [snap] = await Promise.all([
        cache.getUsageSnapshotForCreateHook(host, demand), cache.refreshUsage(host, demand),
      ]);
      expect(snap.reports.find(r => r.sourceId === official)?.windows).toHaveLength(4);
      expect(read().map(r => r.windows[0]!.remainingPct)).toEqual([86]);
      expect(state.queried).toEqual([home]);
      const cards = await source.discover({ kind: "session", provider: "smart-router", env: {} });
      expect(cards[0]?.report?.status === "available" && cards[0].report.windows.map(w => w.id)).toEqual([
        "antigravity:gemini-weekly", "antigravity:gemini-5h", "antigravity:3p-weekly", "antigravity:3p-5h",
      ]);
      expect(JSON.stringify([cards, read()])).not.toContain("private");
      state.remaining = 0;
      await cache.refreshUsage(host, { ...demand, forceRefresh: true });
      expect(read().map(r => r.windows[0]!.remainingPct)).toEqual([86]);
      await cache.refreshUsage(host, manual);
      expect(state.queried.sort()).toEqual([home, home, slot].sort());
      expect(resolveSmartRoute({
        route: settings.routes[0]!, policy: settings.policy, reports: cache.peekReports(), nowMs: state.now,
      })).toMatchObject({ winner: { provider: isolated } });
      state.now += 270_000;
      await cache.refreshUsage(host);
      state.now += 31_000;
      expect(read()).toEqual([]);
      expect(state.queried).toHaveLength(3);
    } finally { await close(); }
  });

  test("startup and repeated panel reads refresh just the enabled route, even without a stock override", async () => {
    jest.useFakeTimers({ now });
    const { host, home, paseoHome, cache, read, state, close } = await setup();
    const warmed = Promise.withResolvers<void>();
    const stop = cache.subscribe(() => {
      if (read().some(r => r.windows.length === 4)) warmed.resolve();
    });
    try {
      await writeFile(join(paseoHome, "config.json"), "{}");
      state.configured = [official, "codex"];
      cache.rememberPaseo(host);
      cache.startBackgroundWarmup();
      await jest.advanceTimersByTimeAsync(1_499);
      expect(state.queried).toEqual([]);
      await jest.advanceTimersByTimeAsync(1);
      await warmed.promise;
      expect(read().map(r => r.sourceId)).toEqual([official]);
      expect(read()[0]?.windows[0]?.remainingPct).toBe(86);
      const checks = state.identityChecks;
      const panel = { backgroundAntigravity: true, antigravityProviders: [official] };
      for (let i = 0; i < 4; i++) await cache.refreshUsage(host, panel);
      expect(state.identityChecks).toBe(checks);
      state.now += 301_000;
      state.remaining = 0.35;
      await Promise.all([cache.scheduleAntigravityRefresh(host), cache.refreshUsage(host, panel)]);
      expect(read()[0]?.windows[0]?.remainingPct).toBe(35);
      expect(state.queried).toEqual([home, home]);
      state.configured = ["codex"];
      state.now += 301_000;
      await cache.scheduleAntigravityRefresh(host);
      expect(read()).toEqual([]);
      expect(state.queried).toEqual([home, home]);
    } finally { stop(); await close(); }
  });

  test("an unavailable catalog, disabled slot, or unreadable config never implies stock credentials", async () => {
    const { cache, host, state, providers, save, read, close } = await setup();
    try {
      state.configured = [official];
      state.metadataError = true;
      await cache.scheduleAntigravityRefresh(host);
      expect(read()).toEqual([]);
      state.metadataError = false;
      providers[official].enabled = false;
      await save();
      cache.invalidateHostProviders();
      await cache.scheduleAntigravityRefresh(host);
      providers[official].enabled = true;
      await save();
      cache.invalidateHostProviders();
      const offline = {providers:{snapshot:async () => ({providers:[]})}};
      await cache.scheduleAntigravityRefresh(offline as never);
      expect(state.queried).toEqual([]);
      expect(state.identityChecks).toBe(0);
      expect(read()).toEqual([]);
    } finally { await close(); }
  });

  test("a previously usable stock reading vanishes on failed metadata reads and explicit disablement", async () => {
    const { cache, host, state, providers, save, close } = await setup();
    try {
      await cache.refreshUsage(host, demand);
      expect(cache.peekOfficialAntigravityUsage()?.windows).toHaveLength(4);
      state.metadataError = true;
      await cache.getProviderMeta(true);
      expect(cache.peekOfficialAntigravityUsage()).toBeUndefined();
      expect(cache.getSlotResolvedAccountId(official)).toBeNull();
      state.metadataError = false;
      providers[official].enabled = false;
      await save();
      await cache.getProviderMeta(true);
      expect(cache.peekOfficialAntigravityUsage()).toBeUndefined();
    } finally { await close(); }
  });

  test("an elapsed quota window triggers automatic renewal without another read", async () => {
    jest.useFakeTimers({ now: Date.parse(reset) - 3_500 });
    const { host, cache, state, read, close } = await setup(false, () => Date.now());
    const warmed = Promise.withResolvers<void>();
    const renewed = Promise.withResolvers<void>();
    const stop = cache.subscribe(event => {
      if (event.kind !== "usage") return;
      if (state.queried.length === 1 && read()[0]?.windows.length === 4) warmed.resolve();
      if (state.queried.length === 2 && read()[0]?.status === "unavailable") renewed.resolve();
    });
    try {
      state.configured = [official];
      cache.rememberPaseo(host);
      cache.startBackgroundWarmup();
      await jest.advanceTimersByTimeAsync(1_500);
      await warmed.promise;
      state.fail = true;
      // Let the completed reading arm its renewal at the current virtual time.
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1_999);
      expect(state.queried).toHaveLength(1);
      expect(read()[0]?.windows).toHaveLength(4);
      await jest.advanceTimersByTimeAsync(1);
      await renewed.promise;
      expect(state.queried).toHaveLength(2);
      expect(cache.peekOfficialAntigravityUsage()?.status).toBe("unavailable");
    } finally { stop(); await close(); }
  });

  test("a forced reader joining a cached failure actually checks usage", async () => {
    const { home, host, cache, close } = await setup(true);
    let fail = true;
    const reader = new AntigravityUsage(() => now, () => {}, {
      identity: async () => fail ? null : "test",
      usage: async () => parseAntigravityUsagePayload(envelope()).windows,
    }, home);
    try {
      await cache.getHostProviders(host);
      const slot = (await cache.getProviderMeta()).find(m => m.id === official)!;
      await reader.refresh(slot, false, false, 500);
      expect(reader.reports()[0]?.status).toBe("unavailable");
      fail = false;
      const cached = reader.refresh(slot, false, false, 500);
      const forced = reader.refresh(slot, true, false, 500);
      await Promise.all([cached, forced]);
      expect(reader.reports()[0]?.windows).toHaveLength(4);
    } finally { reader.invalidate(); await close(); }
  });

  test("a failed catalog notifies subscribers when it withdraws a visible reading", async () => {
    const { host, cache, state, close } = await setup(true);
    try {
      state.configured = [official];
      await cache.scheduleAntigravityRefresh(host);
      expect(cache.peekOfficialAntigravityUsage()?.windows).toHaveLength(4);
      let withdrawn = false;
      const stop = cache.subscribe(event => {
        if (event.kind === "usage" && !cache.peekOfficialAntigravityUsage()) withdrawn = true;
      });
      cache.getHostProviders = async () => { throw new Error("catalog unavailable"); };
      await cache.scheduleAntigravityRefresh(host);
      stop();
      expect(cache.peekOfficialAntigravityUsage()).toBeUndefined();
      expect(withdrawn).toBe(true);
    } finally { await close(); }
  });

  test("an Antigravity revision cannot revive an expired subscription at final selection", async () => {
    const { home, close } = await setup(true);
    let clock = now;
    const host = { providers: { snapshot: async () => ({ providers: [
      { provider: "codex", available: true, models: [{ id: "gpt-6.3-astra" }] },
      { provider: official, available: true, models: [{ id: "gemini-4-neon" }] },
    ] }) } } as never;
    const cache = new SmartRouterUsageCache({
      statePath: join(home, "mixed.json"), homeOverride: home, now: () => clock,
      antigravity: { identity: async () => "test", usage: async () => parseAntigravityUsagePayload(envelope()).windows },
      readProviderMetaResult: async () => ({ meta: [], readError: false }),
      readDisabledProviders: async () => new Set(),
      probeUsage: async () => [{
        sourceId: "codex", status: "available", planLabel: "prolite", balances: [],
        windows: [{ id: "weekly", label: "Weekly", usedPct: 25, remainingPct: 75, resetsAt: reset, durationSeconds: 604800 }],
      }],
    });
    const config = parseSmartRouterConfig({ policy: { exhaustionBehavior: "fail_closed" }, routes: [{
      id: "work", name: "Work", strategy: "priority", candidates: [
        { provider: official, model: "gemini-4-neon", tier: "primary" },
        { provider: "codex", model: "gpt-6.3-astra", tier: "secondary" },
      ],
    }] });
    const create = () => handleAgentCreateBefore({
      request: { config: { provider: "smart-router" as never, cwd: home, model: "work" }, workspaceId: "work" },
    }, {
      paseo: host, getConfig: () => config, usageCache: cache,
      decisionLog: new DecisionLogStore(join(home, "mixed-log.json")), now: () => clock,
    });
    try {
      const known = cache.getKnownProtectedProviders.bind(cache);
      cache.getKnownProtectedProviders = async () => {
        clock += 300_001;
        cache.invalidateHostProviders(official);
        return known();
      };
      await expect(create()).rejects.toThrow(/Work/);
      cache.getKnownProtectedProviders = known;
      expect((await create())?.config.provider).toBe(official);
    } finally { cache.dispose(); await close(); }
  });

  test("a cold catalog can finish warming after the interactive deadline", async () => {
    jest.useFakeTimers({ now });
    const { cache, state, host, close } = await setup(true);
    const catalogReady = Promise.withResolvers<void>();
    let warming: Promise<void> | undefined;
    try {
      state.configured = [official];
      const catalog = cache.getHostProviders.bind(cache);
      cache.getHostProviders = async (api, options) => {
        await catalogReady.promise;
        return catalog(api, options);
      };
      warming = cache.scheduleAntigravityRefresh(host);
      const dispatch = cache.getUsageSnapshotForCreateHook(host, { ...demand, waitBudgetMs: 100 });
      await jest.advanceTimersByTimeAsync(99);
      expect(Bun.peek(dispatch)).toBe(dispatch);
      await jest.advanceTimersByTimeAsync(1);
      const snap = await dispatch;
      expect(snap.reports).toHaveLength(0);
      expect(state.queried).toEqual([]);
      await jest.advanceTimersByTimeAsync(7_600);
      catalogReady.resolve();
      await warming;
      expect(cache.peekOfficialAntigravityUsage()?.windows).toHaveLength(4);
      expect(state.queried).toHaveLength(1);
    } finally {
      catalogReady.resolve();
      await warming;
      await close();
    }
  });

  test("an unchanged renewal after expiry wakes a preview that saw no reading", async () => {
    const { cache, host, state, close } = await setup(true);
    try {
      state.configured = [official];
      await cache.scheduleAntigravityRefresh(host);
      expect(cache.peekOfficialAntigravityUsage()?.windows).toHaveLength(4);
      state.now += 5 * 60_000;
      expect(cache.peekUsageForDisplay().usageSnapshot.reports).toHaveLength(0);
      const visible: string[] = [];
      const stop = cache.subscribe(event => {
        if (event.kind !== "usage") return;
        const reading = cache.peekOfficialAntigravityUsage();
        if (reading?.observedAt) visible.push(reading.observedAt);
      });
      await cache.scheduleAntigravityRefresh(host);
      await cache.scheduleAntigravityRefresh(host);
      stop();
      expect(state.queried).toHaveLength(2);
      expect(visible).toEqual([new Date(state.now).toISOString()]);
    } finally { await close(); }
  });

  test("a cold slot without a catalog retries as promptly as a failed read", async () => {
    const sampler = new AntigravityUsage(() => now, () => {});
    expect(sampler.nextRefreshDelay([official])).toBe(60_000);
  });

  test("a slow automatic reading survives create and preview timeouts and serves the next dispatch", async () => {
    jest.useFakeTimers({ now });
    const { cache, host, state, home, close } = await setup();
    const verifying = Promise.withResolvers<void>();
    const verified = Promise.withResolvers<void>();
    let warming: Promise<void> | undefined;
    try {
      state.configured = [official];
      state.onIdentity = async () => {
        if (state.identityChecks === 1) return;
        verifying.resolve();
        await verified.promise;
      };
      warming = cache.scheduleAntigravityRefresh(host);
      const dispatchWait = cache.getUsageSnapshotForCreateHook(host, demand);
      const previewWait = cache.refreshUsage(host, { ...demand, backgroundAntigravity: true });
      await verifying.promise;
      await jest.advanceTimersByTimeAsync(7_499);
      expect(Bun.peek(dispatchWait)).toBe(dispatchWait);
      expect(Bun.peek(previewWait)).toBe(previewWait);
      await jest.advanceTimersByTimeAsync(1);
      const [dispatch, preview] = await Promise.all([dispatchWait, previewWait]);
      expect(state.identityChecks).toBe(2);
      expect(dispatch.reports.some(r => r.sourceId === official && r.windows.length)).toBe(false);
      expect(dispatch.slotAccountIds.has(official)).toBe(false);
      expect(preview.some(r => r.sourceId === official && r.windows.length)).toBe(false);
      await jest.advanceTimersByTimeAsync(200);
      verified.resolve();
      await warming;
      expect(cache.peekOfficialAntigravityUsage()?.status).toBe("available");
      const next = await cache.getUsageSnapshotForCreateHook(host, demand);
      expect(next.reports.find(r => r.sourceId === official)?.windows).toHaveLength(4);
      expect(state.queried).toEqual([home]);
    } finally {
      verified.resolve();
      await warming;
      await close();
    }
  });

  test("a slow sibling cannot hide an account verified inside the dispatch wait", async () => {
    jest.useFakeTimers({ now });
    const { cache, host, state, close } = await setup();
    const queried = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<void>();
    try {
      await cache.refreshUsage(host, demand);
      state.onQuery = () => {
        queried.resolve();
        return blocked.promise;
      };
      const dispatch = cache.getUsageSnapshotForCreateHook(host, { antigravityProviders: "all", waitBudgetMs: 100 });
      await queried.promise;
      // Join the warm account's filesystem verification before advancing the dispatch deadline.
      await cache.refreshUsage(host, demand);
      await jest.advanceTimersByTimeAsync(100);
      const snap = await dispatch;
      blocked.resolve();
      await cache.refreshUsage(host, { antigravityProviders: [isolated] });
      expect(snap.reports.find(r => r.sourceId === official)?.windows).toHaveLength(4);
      expect(snap.slotAccountIds.has(official)).toBe(true);
      expect(snap.reports.some(r => r.sourceId === isolated)).toBe(false);
      expect(cache.getSlotResolvedAccountId(isolated)).toBeTruthy();
    } finally { blocked.resolve(); await close(); }
  });

  test("a joining reader's catalog failure cannot cancel a probe or erase its replacement", async () => {
    const { cache, host, state, close } = await setup();
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    try {
      await cache.refreshUsage(host, demand);
      state.remaining = 0.25;
      let entered!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      state.onQuery = () => { entered(); return blocked; };
      const refreshing = cache.refreshUsage(host, { ...demand, forceAntigravity: true });
      await started;
      const catalog = cache.getHostProviders.bind(cache);
      cache.getHostProviders = async () => { throw new Error("catalog unavailable"); };
      const joined = await cache.getUsageSnapshotForCreateHook(host, demand);
      expect(joined.reports.some(r => r.sourceId === official)).toBe(false);
      cache.getHostProviders = catalog;
      finish();
      await refreshing;
      expect(cache.peekOfficialAntigravityUsage()?.windows[0]?.remainingPct).toBe(25);
      expect(state.queried).toHaveLength(2);
    } finally { finish(); await close(); }
  });

  test("a cache revision after the dispatch wait cannot admit late quota at final selection", async () => {
    jest.useFakeTimers({ now });
    const { cache, host, state, home, close } = await setup();
    const blocked = Promise.withResolvers<void>();
    const dispatchStarted = Promise.withResolvers<void>();
    let warming: Promise<void> | undefined;
    try {
      state.configured = [official];
      state.onQuery = () => blocked.promise;
      warming = cache.scheduleAntigravityRefresh(host);
      const snapshot = cache.getUsageSnapshotForCreateHook.bind(cache);
      cache.getUsageSnapshotForCreateHook = (api, options) => {
        const pending = snapshot(api, { ...options, waitBudgetMs: 50 });
        dispatchStarted.resolve();
        return pending;
      };
      cache.getKnownProtectedProviders = async () => {
        blocked.resolve();
        await warming;
        return new Set();
      };
      const route = settings.routes[0]!;
      const config = parseSmartRouterConfig({ routes: [{ ...route, candidates: [route.candidates[0]] }] });
      const create = () => handleAgentCreateBefore({
        request: { config: { provider: "smart-router" as never, cwd: home, model: route.id }, workspaceId: "work" },
      }, {
        paseo: host, getConfig: () => config, usageCache: cache,
        decisionLog: new DecisionLogStore(join(home, "decisions.json")), now: () => state.now,
      });
      const rejection = expect(create()).rejects.toThrow(/Work/);
      await dispatchStarted.promise;
      await jest.advanceTimersByTimeAsync(50);
      await rejection;
      expect(cache.peekOfficialAntigravityUsage()?.status).toBe("available");
      expect((await create())?.config.provider).toBe(official);
      expect(state.queried).toEqual([home]);
    } finally {
      blocked.resolve();
      await warming;
      await close();
    }
  });

  test("the entire probe shares a deadline, even if the CLI never resolves after cancellation", async () => {
    jest.useFakeTimers({ now });
    const { cache, host, home, close } = await setup();
    const identifying = Promise.withResolvers<void>();
    const identity = Promise.withResolvers<string>();
    const querying = Promise.withResolvers<void>();
    let aborted = false;
    const reader = new AntigravityUsage(() => now, () => {}, {
      identity: () => {
        identifying.resolve();
        return identity.promise;
      },
      usage: async (_home, _isolated, signal) => new Promise(() => {
        signal?.addEventListener("abort", () => { aborted = true; });
        querying.resolve();
      }),
    }, home);
    try {
      await cache.getHostProviders(host);
      const slot = (await cache.getProviderMeta()).find(m => m.id === official)!;
      const pending = reader.refresh(slot, false, false, 100);
      await identifying.promise;
      await jest.advanceTimersByTimeAsync(60);
      identity.resolve("account");
      await querying.promise;
      await jest.advanceTimersByTimeAsync(39);
      expect(aborted).toBe(false);
      expect(Bun.peek(pending)).toBe(pending);
      await jest.advanceTimersByTimeAsync(1);
      await pending;
      expect(aborted).toBe(true);
      expect(reader.reports()[0]).toMatchObject({ status: "unavailable", windows: [] });
    } finally {
      reader.invalidate();
      identity.resolve("account");
      await close();
    }
  });

  test("concurrent consumers cannot borrow a cached login during catalog and identity checks", async () => {
    const { host, cache, state, read, close } = await setup();
    let unlock!: () => void;
    try {
      await cache.refreshUsage(host, demand);
      const barrier = new Promise<void>(resolve => { unlock = resolve; });
      state.account = "second-user";
      state.remaining = 0.02;
      state.onIdentity = () => barrier;
      const pending = cache.refreshUsage(host, demand);
      const during = [read(), cache.getSlotResolvedAccountId(official), cache.peekUsageSnapshot().slotAccountIds.has(official)];
      const second = cache.getUsageSnapshotForCreateHook(host, demand);
      unlock();
      const [, snap] = await Promise.all([pending, second]);
      expect(during).toEqual([[], null, false]);
      expect(snap.reports.find(r => r.sourceId === official)?.windows[0]?.remainingPct).toBe(2);
      expect(state.queried).toHaveLength(2);
    } finally { unlock?.(); await close(); }
  });

  test("same-login aliases are identifiable for cooldowns without publishing the account in quota reports", async () => {
    const { host, cache, read, state, close } = await setup();
    try {
      state.isolatedAccount = state.account;
      await cache.refreshUsage(host, manual);
      expect(cache.getSlotResolvedAccountId(official)).toBeTruthy();
      expect(cache.getSlotResolvedAccountId(official)).toEqual(cache.getSlotResolvedAccountId(isolated));
      expect(JSON.stringify(read())).not.toContain(state.account);
      const snap = await cache.getUsageSnapshotForCreateHook(host, demand);
      expect(snap.slotAccountIds.get(official)).toBe(cache.getSlotResolvedAccountId(official));
      cache.invalidateHostProviders(isolated);
      expect(cache.getSlotResolvedAccountId(isolated)).toBeNull();
    } finally { await close(); }
  });

  test("an official-only host serves hot requests and summary cards even while other sources are empty", async () => {
    const { host, cache, state, source, close } = await setup(true);
    try {
      await cache.getUsageSnapshotForCreateHook(host, demand);
      const hot = await cache.getUsageSnapshotForCreateHook(host, demand);
      expect(hot.reports[0]?.windows).toHaveLength(4);
      expect(hot.isExpired).toBe(false);
      expect(state.queried).toHaveLength(1);
      const cards = await source.discover({ kind: "session", provider: "smart-router", env: {} });
      expect(cards[0]?.report?.status === "available" && cards[0].report.windows).toHaveLength(4);
    } finally { await close(); }
  });

  test("returning on budget never lends a previous login to the next dispatch", async () => {
    jest.useFakeTimers({ now });
    const { host, cache, state, read, close } = await setup();
    const querying = Promise.withResolvers<void>();
    const barrier = Promise.withResolvers<void>();
    try {
      await cache.refreshUsage(host, demand);
      state.account = "replacement";
      state.remaining = 0;
      state.onQuery = () => {
        querying.resolve();
        return barrier.promise;
      };
      const dispatch = cache.getUsageSnapshotForCreateHook(host, { ...demand, waitBudgetMs: 10 });
      await querying.promise;
      await jest.advanceTimersByTimeAsync(10);
      const limited = await dispatch;
      barrier.resolve();
      await cache.refreshUsage(host, demand);
      expect(limited.reports.some(r => r.sourceId === official && r.windows.length)).toBe(false);
      expect(limited.slotAccountIds.has(official)).toBe(false);
      expect(read()[0]?.windows[0]?.remainingPct).toBe(0);
    } finally { barrier.resolve(); await close(); }
  });

  test("credential switches, probe failures, and host opt-out discard earlier readings", async () => {
    const { host, cache, read, state, close } = await setup();
    try {
      await cache.refreshUsage(host, demand);
      expect(read()[0]?.windows[0]?.remainingPct).toBe(86);
      state.account = "changed-user";
      state.remaining = 0.25;
      await cache.refreshUsage(host, demand);
      expect(read()[0]?.windows[0]?.remainingPct).toBe(25);
      state.fail = true;
      await cache.refreshUsage(host, manual);
      expect(read().some(r => r.windows.length)).toBe(false);
      expect(JSON.stringify(read())).not.toContain("private");
      state.fail = false;
      await cache.refreshUsage(host, demand);
      expect(read().some(r => r.windows.length)).toBe(false);
      state.now += 61_000;
      await cache.refreshUsage(host, demand);
      expect(read()[0]?.windows[0]?.remainingPct).toBe(25);
      state.disabled = true;
      await cache.refreshUsage(host, manual);
      expect(read()).toEqual([]);
    } finally { await close(); }
  });

  test("a pending result cannot migrate between identities, outlive host invalidation or authorize a wrapper", async () => {
    const { host, cache, read, state, providers, save, close } = await setup();
    try {
      state.onQuery = async () => { state.account = "changed"; };
      await cache.refreshUsage(host, demand);
      expect(read().some(r => r.windows.length)).toBe(false);
      state.onQuery = async () => { cache.invalidateHostProviders(official); };
      await cache.refreshUsage(host, manual);
      expect(read().some(r => r.sourceId === official)).toBe(false);
      providers[official].command = ["custom-wrapper", "acp"];
      await save();
      state.onQuery = async () => {};
      await cache.refreshUsage(host, demand);
      expect(read().some(r => r.sourceId === official && r.windows.length)).toBe(false);
    } finally { await close(); }
  });

  test("preserves 3p-weekly with disabled/unactivated 3p-5h, isolates per-pool expiry (F2), and enforces strict useG1Credits:false (F1/F3)", async () => {
    const livePayload = {
      status: "SUCCESS",
      num_turns: 0,
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.81, reset_time: "2026-09-27T08:00:00Z" },
                { id: "gemini-5h", window: "5h", remaining_fraction: 0.75, reset_time: "2026-09-20T16:01:00Z" },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-weekly", window: "weekly", remaining_fraction: 0, reset_time: "2026-09-26T09:19:53Z" },
                { id: "3p-5h", window: "5h", disabled: true, remaining_fraction: 1 },
              ],
            },
          ],
        },
      },
    };
    const parsedLive = parseAntigravityUsagePayload(livePayload);
    expect(parsedLive.windows.map(w => w.id)).toEqual(["gemini-weekly", "gemini-5h", "3p-weekly"]);
    const p3Live = parsedLive.windows.find(w => w.id === "3p-weekly")!;
    expect(p3Live).toMatchObject({
      usedPct: 100,
      remainingPct: 0,
      resetsAt: "2026-09-26T09:19:53Z",
      fiveHourDisabled: true,
    });

    // Unactivated post-reset variants: null/missing/sentinel/elapsed reset_time & disabled/omitted 3p-5h.
    for (const resetTime of [undefined, null, "", "0001-01-01T00:00:00Z", "1970-01-01T00:00:00Z"]) {
      const unactivated = parseAntigravityUsagePayload({
        status: "SUCCESS",
        num_turns: 0,
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Claude and GPT models",
                buckets: [
                  { id: "3p-weekly", window: "weekly", remaining_fraction: 1, ...(resetTime !== undefined ? { reset_time: resetTime } : {}) },
                  { id: "3p-5h", window: "5h", disabled: true, remaining_fraction: 1 },
                ],
              },
            ],
          },
        },
      });
      expect(unactivated.windows).toHaveLength(1);
      expect(unactivated.windows[0]).toMatchObject({
        id: "3p-weekly",
        usedPct: 0,
        remainingPct: 100,
        resetsAt: null,
        fiveHourDisabled: true,
      });
    }

    // Corrupt 3p-5h (contradictory window type / out-of-range) still rejects the 3p pool.
    const corrupt3p = parseAntigravityUsagePayload({
      status: "SUCCESS",
      num_turns: 0,
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
                { id: "3p-5h", window: "weekly", remaining_fraction: 1 },
              ],
            },
          ],
        },
      },
    });
    expect(corrupt3p.windows).toEqual([]);

    // F2: Expiring gemini-5h drops ONLY the gemini pool while keeping 3p-weekly and identity alive,
    // and sidebar Antigravity (Auto) still surfaces Claude and GPT · Weekly.
    const { home, paseoHome, host, providers, save, close } = await setup(true);
    try {
      let clock = now;
      const elapsedResetPayload = {
        status: "SUCCESS",
        num_turns: 0,
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.81, reset_time: "2026-09-27T08:00:00Z" },
                  { id: "gemini-5h", window: "5h", remaining_fraction: 0.75, reset_time: "2026-09-20T16:01:00Z" },
                ],
              },
              {
                name: "Claude and GPT models",
                buckets: [
                  { id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: "2026-09-20T15:00:00Z" },
                  { id: "3p-5h", window: "5h", disabled: true, remaining_fraction: 1 },
                ],
              },
            ],
          },
        },
      };
      const cache = new SmartRouterUsageCache({
        statePath: join(home, "f2-state.json"),
        homeOverride: home,
        now: () => clock,
        getAntigravityProviders: () => [official],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => readHostProviderMetaResult({ paseoHome, homeOverride: home }),
        probeUsage: async () => [],
        antigravity: {
          identity: async () => "acct-f2",
          usage: async () => parseAntigravityUsagePayload(elapsedResetPayload).windows,
        },
      });
      const sidebar = createAntigravitySidebarUsageSource({
        usageCache: cache,
        getDisabledFamilies: () => [],
        getPaseo: () => host,
        hasActiveAntigravityDemand: () => true,
        paseoHomeOverride: paseoHome,
      });
      try {
        await cache.scheduleAntigravityRefresh(host);
        const before = cache.peekOfficialAntigravityUsage();
        expect(before?.windows.map(w => w.id)).toEqual(["gemini-weekly", "gemini-5h", "3p-weekly"]);
        expect(before?.windows.find(w => w.id === "3p-weekly")?.resetsAt).toBeNull();

        // Advance past gemini-5h reset (16:01:00Z), still inside 5-min sample TTL (16:05:00Z).
        clock = Date.parse("2026-09-20T16:02:00Z");
        const afterGeminiExpiry = cache.peekOfficialAntigravityUsage();
        expect(afterGeminiExpiry?.windows.map(w => w.id)).toEqual(["3p-weekly"]);
        expect(cache.getSlotResolvedAccountId(official)).toBeTruthy();

        // After the background refresh runs on expired gemini-5h, 3p-weekly remains available in sidebar!
        await cache.scheduleAntigravityRefresh(host);
        const accounts = await sidebar.discover({ kind: "global" });
        expect(accounts).toHaveLength(1);
        const sidebarRep = await sidebar.fetch(accounts[0]!.input);
        expect(sidebarRep.status).toBe("available");
        if (sidebarRep.status === "available") {
          expect(sidebarRep.windows.map(w => w.id)).toEqual(["3p-weekly"]);
        }

        // Advance past 5-min hard sampleExpires (from 16:02 refresh -> 16:07:01) -> expires cleanly.
        clock = Date.parse("2026-09-20T16:07:01Z");
        expect(cache.peekOfficialAntigravityUsage()).toBeUndefined();

        // F1 & F3: Stock `agy acp` without `--settings '{"useG1Credits":false}'` stays observable read-only
        // yet is strictly rejected by noCreditsBurn direct launch, routed launch, and open guard;
        // expiring Gemini weekly does NOT relax 3p Claude strict 95% cutoff to 98%.
        clock = now;
        providers[official].command = ["agy", "acp"];
        await save();
        cache.invalidateHostProviders();
        await cache.refreshUsage(host, demand);
        expect(cache.peekOfficialAntigravityUsage()?.windows.length).toBeGreaterThan(0);

        const strictCfg = parseSmartRouterConfig({
          routes: [
            {
              id: "design",
              name: "Design",
              strategy: "priority",
              candidates: [{ provider: official, model: "claude-opus-5-5", tier: "primary" }],
            },
          ],
        });
        await expect(
          handleAgentCreateBefore(
            {
              request: {
                config: { provider: official as never, cwd: home, model: "claude-opus-5-5" },
                metadata: { "smart-router.noCreditsBurn": true },
                workspaceId: "ws-1",
              },
            },
            {
              paseo: host,
              getConfig: () => strictCfg,
              usageCache: cache,
              decisionLog: new DecisionLogStore(join(home, "f1-log.json")),
              now: () => clock,
              checkAntigravityNoCredits: async () => false,
            },
          ),
        ).rejects.toThrow("useG1Credits");

        await expect(
          enforceStrictNoCreditsBurnAtOpen(
            {
              agentId: "a1",
              provider: official,
              purpose: "interactive",
              labels: {},
              metadata: { "smart-router.noCreditsBurn": true },
              env: {},
            },
            {
              paseo: host,
              getConfig: () => strictCfg,
              usageCache: cache,
              now: () => clock,
              checkAntigravityNoCredits: async () => false,
            },
          ),
        ).rejects.toThrow("useG1Credits");

        // Post-review F1 & F3: Direct strict 3p launch stamps exact {provider, model} so real
        // agent.open.before (which carries no model field) checks 3p pool strictly across quota &
        // cooldowns (never gemini), fails closed if model is unknown, and strict routes skip a
        // non-compliant Antigravity slot to select the next compliant candidate.
        const createdDirect = await handleAgentCreateBefore(
          {
            request: {
              config: { provider: official as never, cwd: home, model: "claude-opus-5-5" },
              metadata: { "smart-router.noCreditsBurn": true },
              workspaceId: "ws-1",
            },
          },
          {
            paseo: host,
            getConfig: () => strictCfg,
            usageCache: cache,
            decisionLog: new DecisionLogStore(join(home, "f1-direct-log.json")),
            now: () => clock,
            checkAntigravityNoCredits: async () => true,
          },
        );
        expect(createdDirect?.metadata?.["smart-router.targetModel"]).toEqual({
          provider: official,
          model: "claude-opus-5-5",
        });

        // 3p healthy + gemini-only cooldown -> direct 3p session opens cleanly via real open shape.
        const openCooldowns = new CooldownStore(join(home, "f1-open-cooldowns.json"));
        await openCooldowns.setCooldown({
          provider: official,
          modelPool: "gemini",
          windowKind: "weekly",
          windowId: "gemini-weekly",
          trigger: "threshold",
          reason: "Gemini 周额度已用满",
          nowMs: clock - 10_000,
          untilMs: clock + 3_600_000,
        });
        await expect(
          enforceStrictNoCreditsBurnAtOpen(
            {
              agentId: "a-3p",
              provider: official,
              purpose: "interactive",
              labels: { "smart-router.no-credits-burn": "true" },
              metadata: (createdDirect?.metadata ?? {}) as Record<string, unknown>,
              env: {},
            },
            {
              paseo: host,
              getConfig: () => strictCfg,
              usageCache: cache,
              cooldownStore: openCooldowns,
              now: () => clock,
              checkAntigravityNoCredits: async () => true,
            },
          ),
        ).resolves.toMatchObject({ envChanged: false });

        // Unknown Antigravity model (no metadata hint & no live snapshot) fails closed instead of defaulting to gemini.
        await expect(
          enforceStrictNoCreditsBurnAtOpen(
            {
              agentId: "a-unknown",
              provider: official,
              purpose: "interactive",
              labels: { "smart-router.no-credits-burn": "true" },
              metadata: {},
              env: {},
            },
            {
              paseo: host,
              getConfig: () => strictCfg,
              usageCache: cache,
              now: () => clock,
              checkAntigravityNoCredits: async () => true,
            },
          ),
        ).rejects.toThrow("未提供模型标识");

        // F3: Strict route skips non-compliant Antigravity candidate and picks next compliant sibling.
        const fallbackHost = {
          providers: {
            snapshot: async () => ({
              providers: [
                { provider: official, available: true, models: [{ id: "claude-opus-5-5" }] },
                { provider: "codex", available: true, models: [{ id: "gpt-6.3-astra" }] },
              ],
            }),
          },
        } as never;
        const fallbackCache = new SmartRouterUsageCache({
          statePath: join(home, "f3-fallback-state.json"),
          homeOverride: home,
          now: () => clock,
          getAntigravityProviders: () => [official],
          readDisabledProviders: async () => new Set(),
          readProviderMetaResult: async () => readHostProviderMetaResult({ paseoHome, homeOverride: home }),
          probeUsage: async () => [
            {
              sourceId: "codex",
              status: "available",
              planLabel: "prolite",
              observedAt: new Date(clock).toISOString(),
              windows: [
                { id: "weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: "2026-09-27T08:00:00Z", durationSeconds: 604800 },
              ],
              balances: [],
            },
          ],
          antigravity: {
            identity: async () => "acct-f3",
            usage: async () => parseAntigravityUsagePayload(elapsedResetPayload).windows,
          },
        });
        try {
          await fallbackCache.refreshUsage(fallbackHost, { forceRefresh: true, antigravityProviders: [official] });
          const strictFallbackCfg = parseSmartRouterConfig({
            routes: [
              {
                id: "design",
                name: "Design",
                strategy: "priority",
                candidates: [
                  { provider: official, model: "claude-opus-5-5", tier: "primary" },
                  { provider: "codex", model: "gpt-6.3-astra", tier: "secondary" },
                ],
              },
            ],
          });
          const routedStrict = await handleAgentCreateBefore(
            {
              request: {
                config: { provider: "smart-router" as never, cwd: home, model: "design" },
                metadata: { "smart-router.noCreditsBurn": true },
                workspaceId: "ws-1",
              },
            },
            {
              paseo: fallbackHost,
              getConfig: () => strictFallbackCfg,
              usageCache: fallbackCache,
              decisionLog: new DecisionLogStore(join(home, "f3-log.json")),
              now: () => clock,
              checkAntigravityNoCredits: async () => false,
            },
          );
          expect(routedStrict?.config.provider).toBe("codex");
        } finally {
          fallbackCache.dispose();
        }
      } finally {
        cache.dispose();
      }
    } finally { await close(); }
  });
});

test("a failed quota stub stays visible without making an empty host fresh", async () => {
  const { host, cache, state, close } = await setup(true);
  try {
    state.fail = true;
    await cache.refreshUsage(host, demand);
    const { usageSnapshot, displayCredits } = cache.peekUsageForDisplay();
    expect(usageSnapshot.reports.map(r => r.status)).toEqual(["unavailable"]);
    expect([usageSnapshot.isFresh, usageSnapshot.isExpired, displayCredits.creditsBurnStale])
      .toEqual([false, true, true]);
  } finally { await close(); }
});

test("a real reset expires cached evidence for just that pool at the boundary", async () => {
  const { host, cache, state, close } = await setup(true);
  try {
    state.now = Date.parse(reset) - 60_000;
    await cache.refreshUsage(host, demand);
    const sample = cache.peekLatestEvidence(official)!;
    const admit = () => evaluateStrictSubscriptionAdmission({
      provider: official, model: "gemini-4-neon", policy: settings.policy, sample, nowMs: state.now,
    }).admitted;
    expect(admit()).toBe(true);
    state.now = Date.parse(reset);
    expect(admit()).toBe(false);
    expect(cache.peekLatestEvidence(official)).toBeUndefined();
    expect(cache.peekAllLatestEvidence()).toEqual([]);
    const windows = sample.windows.map(w => w.windowId === "gemini-5h"
      ? { ...w, resetsAtMs: state.now - 1 } : { ...w, resetsAtMs: state.now + 60_000 });
    expect(classifyAntigravityPool({ pool: "gemini", windows, nowMs: state.now, ...settings.policy }).kind)
      .toBe("missing");
  } finally { await close(); }
});

test.each(["sibling", "missing model"])("strict direct pool selection: %s", async kind => {
  const { home, providers, save, cache, host, paseoHome, close } = await setup();
  try {
    providers[isolated].command.splice(1, 0, "--settings", '{"useG1Credits":false}');
    if (kind === "sibling") providers[official].command = ["agy", "acp"];
    await save();
    await cache.refreshUsage(host, manual);
    const launch = handleAgentCreateBefore({ request: {
      config: { provider: official, cwd: home, ...(kind === "sibling" ? { model: "gemini-4-neon" } : {}) },
      metadata: { "smart-router.noCreditsBurn": true }, workspaceId: "ws",
    } }, {
      paseo: host, usageCache: cache, getConfig: () => settings, now: () => now,
      decisionLog: new DecisionLogStore(join(home, "log.json")),
      checkAntigravityNoCredits: id => hasAntigravityNoCreditsLaunch(id, paseoHome),
    });
    if (kind === "missing model") await expect(launch).rejects.toThrow(/模型|model/);
    else expect((await launch)?.config?.provider).toBe(isolated);
  } finally { await close(); }
});
