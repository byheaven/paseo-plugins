import { hasExceededRecoverySwitchBudget, listRecentRecoverySwitches } from "./recovery-switches";
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUTO_RESUME_METADATA_KEY,
  ERROR_ACK_AT_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  RECOVERY_CLAIM_METADATA_KEY,
  RECOVERY_SWITCHES_METADATA_KEY,
  SMART_ROUTER_ROUTE_METADATA_KEY,
  parseLastErrorMetadata,
  parseRecoveryClaimMetadata,
  parseRouteProvenance,
} from "../shared/route-metadata";
import { parseSmartRouterConfig } from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { AutoResumeCoordinator } from "./auto-resume";
import { DecisionLogStore } from "./decision-log";
import { createFailureReporter, type FailureReporter } from "./failure-reporter";
import type { ProviderSwitchParams } from "./provider-switch";
import { SmartRouterUsageCache } from "./usage-cache";

const NOW = Date.parse("2026-12-14T12:00:00Z");
const HOUR = 3_600_000;

const DEFAULT_TURN_ENTRIES = [
  { turnId: "turn-1", item: { type: "user_message", text: "Continue task" } },
];

function createMockEnv(
  initialAgent: Record<string, unknown>,
  timelineEntries: unknown[] = DEFAULT_TURN_ENTRIES,
  gap = false,
) {
  const agent = {
    id: "agent-1",
    workspaceId: "ws-1",
    provider: "better-paseo-antigravity",
    model: "gemini-4-neon",
    status: "idle",
    cwd: "/tmp/repo",
    title: "Implement feature",
    archivedAt: null,
    background: false,
    internal: false,
    activeTurn: null,
    lastUserMessageAt: new Date(NOW - 60_000).toISOString(),
    labels: {},
    metadata: {} as Record<string, unknown>,
    ...initialAgent,
  };

  const failures: Array<{ message: string }> = [];

  const handle = {
    refresh: async () => ({ agent: { ...agent, metadata: { ...agent.metadata } } }),
    setMetadata: async (patch: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) delete agent.metadata[k];
        else agent.metadata[k] = v;
      }
    },
    send: async () => {},
    timeline: {
      refetch: async () => ({
        entries: timelineEntries,
        gap,
        hasOlder: false,
        startCursor: null,
      }),
    },
  };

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
      list: async () => ({ self: { serverId: "srv-1" }, hosts: [] }),
    },
    providers: {
      snapshot: async () => ({
        providers: [
          { provider: "better-paseo-antigravity", label: "AGY", available: true },
          { provider: "antigravity", label: "Official", available: true },
          { provider: "claude", label: "Claude", available: true },
          { provider: "codex", label: "Codex", available: true },
        ],
      }),
    },
  };

  const reporter: FailureReporter = {
    reportFailure: async (_a, _turnId, message) => {
      failures.push({ message });
    },
  };

  return { agent, paseo, reporter, failures };
}

describe("AutoResumeCoordinator with in-route automatic failover", () => {
  const config = parseSmartRouterConfig({
    routes: [
      {
        id: "feature",
        name: "Feature",
        strategy: "expiring",
        candidates: [
          {
            provider: "better-paseo-antigravity",
            model: "gemini-4-neon",
            modeId: "full-access",
            thinkingOptionId: "xhigh",
            tier: "primary",
          },
          {
            provider: "claude",
            model: "claude-opus-5-5",
            modeId: "bypassPermissions",
            thinkingOptionId: "xhigh",
            tier: "primary",
          },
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

  test("legacy route timestamps match at most one committed reservation for the same models", () => {
    const at = (ms: number) => new Date(NOW + ms).toISOString();
    const origin = { fromProvider: "codex", fromModel: "source", toProvider: "antigravity", toModel: "target" };
    const record = { ...origin, at: at(0), id: "sw-one", status: "committed", trigger: "quota_failover" };
    const mirror = { ...origin, at: at(5), trigger: "quota_failover", reason: "quota" };
    const count = (switches: typeof mirror[], state = record) => listRecentRecoverySwitches({
      [RECOVERY_SWITCHES_METADATA_KEY]: [state],
      [SMART_ROUTER_ROUTE_METADATA_KEY]: {
        routeId: "r", routeName: "Route", decidedAt: at(-5000), provider: "codex",
        model: "source", reason: "burn_urgency", reasonSummary: "initial", switches,
      },
    }, NOW + 90_000).length;
    expect(count([mirror])).toBe(1);
    expect(count([mirror, { ...mirror, at: at(10) }])).toBe(2);
    expect(count([mirror, { ...mirror, at: at(0) }])).toBe(2);
    expect(count([{ ...mirror, toModel: "other" }])).toBe(2);
    expect(count([{ ...mirror, at: at(80_000) }])).toBe(2);
    expect(count([mirror], { ...record, status: "pending" })).toBe(2);
  });

  test.each([0, 5])("one in-route failover spends one switch with clock step %d", async step => {
    let clock = NOW;
    const dir = await mkdtemp(join(tmpdir(), "smart-router-cold-"));
    const route = config.routes[0]!;
    const origin = route.candidates[1]!;
    const { agent, paseo, reporter } = createMockEnv({
      provider: origin.provider, model: origin.model, currentModeId: "default",
      metadata: { [SMART_ROUTER_ROUTE_METADATA_KEY]: {
        routeId: route.id, routeName: route.name, decidedAt: new Date(NOW - HOUR).toISOString(),
        provider: origin.provider, model: origin.model, tier: "primary", reason: "burn_urgency",
        reasonSummary: "init", switches: [],
      } },
    });
    const switched: string[] = [];
    const window = (id: string, usedPct: number) => ({
      id, label: id, usedPct, remainingPct: 100 - usedPct, resetsAt: new Date(NOW + 2 * HOUR).toISOString(),
    });
    const coord = new AutoResumeCoordinator(reporter, {
      indexPath: join(dir, "index.json"), legacyIndexPath: join(dir, "legacy.json"), now: () => clock += step,
      getConfig: () => ({ ...config, routes: [{ ...route, candidates: [
        origin, { ...route.candidates[0]!, provider: "antigravity" },
      ] }] }),
      usageCache: new SmartRouterUsageCache({
        now: () => NOW, statePath: join(dir, "state.json"), readDisabledProviders: async () => new Set(),
      }),
      probeUsage: async (_, demand) => {
        const rows: NormalizedUsageReport[] = [{
          sourceId: origin.provider, status: "available", planLabel: "Pro", balances: [],
          windows: [window("weekly", 20), window("five_hour", 100)],
        }];
        if (demand?.antigravityProviders?.includes("antigravity")) rows.push({
          sourceId: "antigravity", status: "available", planLabel: null, balances: [],
          windows: [window("gemini-weekly", 10), window("gemini-5h", 0)],
        });
        return rows;
      },
      switchProvider: async params => { switched.push(params.provider); },
    });
    try {
      await coord.onTurnAfter({
        agent: agent as never, turnId: "turn-1",
        outcome: { kind: "failed", error: { message: "You have reached your 5-hour usage limit", code: "rate_limit_exceeded" } },
      }, paseo as never);
      expect(switched).toEqual(["antigravity"]);
      expect(listRecentRecoverySwitches(agent.metadata, clock)).toHaveLength(1);
      expect(hasExceededRecoverySwitchBudget(agent.metadata, clock)).toBe(false);
    } finally {
      coord.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each([
    [{}, "plan"],
    [{ "paseo.schedule-id": "schedule" }, "bypassPermissions"],
  ])("rate-limit failover preserves manual Plan and upgrades scheduled Plan (%j)", async (labels, expectedMode) => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-ar-"));
    try {
      const switches: ProviderSwitchParams[] = [];
      let handoffCalled = false;

      const reports: NormalizedUsageReport[] = [
        {
          sourceId: "better-paseo-antigravity",
          status: "available",
          planLabel: null,
          windows: [
            { id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 20, remainingPct: 80, resetsAt: new Date(NOW + 100 * HOUR).toISOString() },
            { id: "gemini-5h", label: "Gemini · 5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 2 * HOUR).toISOString() },
          ],
          balances: [],
        },
        {
          sourceId: "claude",
          status: "available",
          planLabel: "Pro",
          windows: [
            { id: "weekly", label: "Weekly", usedPct: 5, remainingPct: 95, resetsAt: new Date(NOW + 150 * HOUR).toISOString() },
            { id: "five_hour", label: "Session", usedPct: 0, remainingPct: 100, resetsAt: new Date(NOW + 4 * HOUR).toISOString() },
          ],
          balances: [],
        },
      ];

      const { agent, paseo, reporter } = createMockEnv({
        labels, currentModeId: "plan",
        metadata: {
          [SMART_ROUTER_ROUTE_METADATA_KEY]: {
            routeId: "feature",
            routeName: "Feature",
            decidedAt: new Date(NOW - 300_000).toISOString(),
            provider: "better-paseo-antigravity",
            model: "gemini-4-neon",
            tier: "primary",
            reason: "burn_urgency",
            reasonSummary: "init",
            switches: [],
          },
        },
      });

      const usageCache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
      });
      const log = new DecisionLogStore(join(dir, "decisions.json"));

      const coord = new AutoResumeCoordinator(reporter, {
        indexPath: join(dir, "index.json"),
        legacyIndexPath: join(dir, "legacy-index.json"),
        now: () => NOW,
        getConfig: () => ({ ...config, policy: { ...config.policy, nativeUnattendedModeGuard: true } }),
        usageCache,
        decisionLog: log,
        probeUsage: async () => reports,
        handoffToBot: async () => {
          handoffCalled = true;
          return { botName: "LeadBot", botAgentId: "bot-1" };
        },
        switchProvider: async (params) => {
          switches.push(params);
        },
      });

      const res = await coord.onTurnAfter(
        {
          agent: {
            id: agent.id,
            workspaceId: agent.workspaceId,
            parentAgentId: null,
            provider: agent.provider,
            cwd: agent.cwd,
            title: agent.title,
            background: false,
            metadata: agent.metadata as never,
          },
          outcome: {
            kind: "failed",
            error: { message: "You have reached your 5-hour usage limit", code: "rate_limit_exceeded" },
          },
          turnId: "turn-1",
        },
        paseo as never,
      );

      expect(res.handled).toBe(true);
      expect(handoffCalled).toBe(false);
      expect(switches.length).toBe(1);
      expect(switches[0]?.provider).toBe("claude");
      expect(switches[0]?.model).toBe("claude-opus-5-5");

      expect(switches[0]?.modeId).toBe(expectedMode);
      if (expectedMode === "bypassPermissions") {
        expect(agent.metadata["smart-router.nativeModeGuard"]).toMatchObject({
          reason: "dispatched_unattended", toModeId: expectedMode,
        });
      }
      const updatedProv = parseRouteProvenance(agent.metadata[SMART_ROUTER_ROUTE_METADATA_KEY]);
      expect(updatedProv?.provider).toBe("better-paseo-antigravity");
      expect(updatedProv?.model).toBe("gemini-4-neon");
      expect(updatedProv?.switches.length).toBe(1);
      expect(updatedProv?.switches[0]?.fromProvider).toBe("better-paseo-antigravity");
      expect(updatedProv?.switches[0]?.toProvider).toBe("claude");
      expect(updatedProv?.switches[0]?.toModel).toBe("claude-opus-5-5");

      const decisions = await log.list(5);
      expect(decisions[0]?.kind).toBe("failover");
      coord.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each([
    [{ labels: { "paseo.parent-agent-id": "researcher" } }, "researcher"],
    [{ metadata: { "paseo-bots.report-to": { chatId: "researcher", markedAt: "2026-12-14T11:00:00.000Z" } } }, "researcher"],
    [{ metadata: {} }, "assistant"],
  ])("a long quota stop is handed to the bot that owns the task (%j)", async (owner, expected) => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-owner-"));
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = dir;
    await mkdir(join(dir, "plugin-settings", "paseo-bots"), { recursive: true });
    await writeFile(
      join(dir, "plugin-settings", "paseo-bots", "bots.json"),
      JSON.stringify({ version: 3, values: { bots: [{ id: "r", archived: false }] } }),
    );
    const { agent, paseo, reporter, failures } = createMockEnv(owner);
    const resetsAt = new Date(NOW + 100 * HOUR).toISOString();
    const reports: NormalizedUsageReport[] = [{
      sourceId: "better-paseo-antigravity", status: "available", planLabel: null, balances: [],
      windows: [{ id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 100, remainingPct: 0, resetsAt }],
    }];
    const bots = [
      { id: "researcher", title: "Fix login", labels: { "paseo-bots.bot": "r" }, metadata: {} },
      { id: "assistant", title: "Assistant", labels: {}, metadata: { "personal-assistants.bot-id": "primary" } },
    ];
    const sent: string[] = [];
    const coord = new AutoResumeCoordinator(reporter, {
      indexPath: join(dir, "index.json"),
      legacyIndexPath: join(dir, "legacy-index.json"),
      now: () => NOW,
      getConfig: () => config,
      probeUsage: async () => reports,
    });
    const taskRef = paseo.agents.ref;
    const directory = {
      ...paseo,
      agents: {
        ...paseo.agents,
        list: async () => ({ entries: [agent, ...bots].map((entry) => ({ agent: entry })), pageInfo: { hasMore: false } }),
        ref: (id: string) => {
          const bot = bots.find((entry) => entry.id === id);
          return bot ? { refresh: async () => ({ agent: bot }), send: async () => { sent.push(id); } } : taskRef();
        },
      },
    };
    try {
      await coord.onTurnAfter({
        agent: {
          id: agent.id, workspaceId: agent.workspaceId, parentAgentId: null, provider: agent.provider,
          cwd: agent.cwd, title: agent.title, background: false, metadata: agent.metadata as never,
        },
        outcome: { kind: "failed", error: { message: "You have reached your weekly usage limit", code: "rate_limit_exceeded" } },
        turnId: "turn-1",
      }, directory as never);
      expect(failures).toEqual([]);
      expect(sent).toEqual([expected]);
    } finally {
      coord.dispose();
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("failover into credits uses standard speed without replacing the slot's pace state", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-fast-"));
    const target = { provider: "codex", model: "gpt-6.3-astra", tier: "primary" };
    const cfg = parseSmartRouterConfig({
      ...config,
      routes: [{ ...config.routes[0], candidates: [config.routes[0]!.candidates[0], target] }],
      providerControls: { codex: { allowCreditsBurn: true } },
    });
    const { agent, paseo, reporter } = createMockEnv(
      { currentModeId: "default" },
      [{ turnId: "turn", item: { type: "user_message", text: "Continue task" } }],
    );
    agent.metadata[SMART_ROUTER_ROUTE_METADATA_KEY] = {
      routeId: "feature", routeName: "Feature", decidedAt: new Date(NOW - HOUR).toISOString(),
      provider: agent.provider, model: agent.model, serviceTier: null, reason: "burn_urgency",
      reasonSummary: "initial", switches: [],
    };
    const reports: NormalizedUsageReport[] = [
      {
        sourceId: agent.provider, status: "available", planLabel: "pro", balances: [],
        windows: [{ id: "gemini-5h", label: "5h", usedPct: 100, resetsAt: new Date(NOW + 2 * HOUR).toISOString() }],
      },
      {
        sourceId: "codex", status: "available", planLabel: "plus",
        observedAt: new Date(NOW).toISOString(),
        windows: [
          { id: "five_hour", label: "5h", usedPct: 100, resetsAt: new Date(NOW + HOUR).toISOString() },
          { id: "weekly", label: "Weekly", usedPct: 10, resetsAt: new Date(NOW + HOUR).toISOString() },
        ],
        balances: [{ id: "credits", label: "Credits", remaining: 20, unit: "credits" }],
      },
    ];
    const usageCache = new SmartRouterUsageCache({
      statePath: join(dir, "state.json"), homeOverride: dir, now: () => NOW,
      probeUsage: async () => reports, readDisabledProviders: async () => new Set(),
      readProviderMetaResult: async () => ({ readError: false, meta: [] }),
    });
    const log = new DecisionLogStore(join(dir, "decisions.json"));
    const switches: ProviderSwitchParams[] = [];
    const coord = new AutoResumeCoordinator(reporter, {
      indexPath: join(dir, "index.json"), legacyIndexPath: join(dir, "legacy.json"),
      now: () => NOW, getConfig: () => cfg, usageCache, decisionLog: log,
      probeUsage: async () => reports,
      switchProvider: async (params) => { switches.push(params); },
    });
    try {
      await coord.onTurnAfter({
        agent: agent as never,
        outcome: { kind: "failed", error: { message: "You have reached your 5-hour usage limit", code: "rate_limit_exceeded" } },
        turnId: "turn",
      }, paseo as never);
      const [decision] = await log.list(1);
      expect(switches[0]).toMatchObject({ provider: "codex", providerOptions: { service_tier: "default" } });
      expect(decision?.serviceTier).toBe("default");
      expect(await usageCache.getCodexFastPrevState()).toBeUndefined();
    } finally {
      coord.dispose();
      usageCache.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("stays on same engine to preserve prompt cache when wait < 30m", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-ar-"));
    try {
      const switches: ProviderSwitchParams[] = [];
      const reports: NormalizedUsageReport[] = [
        {
          sourceId: "better-paseo-antigravity",
          status: "available",
          planLabel: null,
          windows: [
            { id: "gemini-5h", label: "Gemini · 5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 12 * 60_000).toISOString() },
          ],
          balances: [],
        },
        {
          sourceId: "claude",
          status: "available",
          planLabel: "Pro",
          windows: [{ id: "weekly", label: "Weekly", usedPct: 1, remainingPct: 99, resetsAt: new Date(NOW + 150 * HOUR).toISOString() }],
          balances: [],
        },
      ];

      const { agent, paseo, reporter } = createMockEnv(
        {
          metadata: {
            [SMART_ROUTER_ROUTE_METADATA_KEY]: {
              routeId: "feature",
              routeName: "Feature",
              decidedAt: new Date(NOW - 300_000).toISOString(),
              provider: "better-paseo-antigravity",
              model: "gemini-4-neon",
              tier: "primary",
              reason: "burn_urgency",
              reasonSummary: "init",
              switches: [],
            },
          },
        },
        [{ turnId: "turn-2", item: { type: "user_message", text: "Continue task" } }],
      );

      const usageCache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
      });

      const coord = new AutoResumeCoordinator(reporter, {
        indexPath: join(dir, "index.json"),
        legacyIndexPath: join(dir, "legacy-index.json"),
        now: () => NOW,
        getConfig: () => config,
        usageCache,
        probeUsage: async () => reports,
        switchProvider: async (params) => {
          switches.push(params);
        },
      });

      const res = await coord.onTurnAfter(
        {
          agent: {
            id: agent.id,
            workspaceId: agent.workspaceId,
            parentAgentId: null,
            provider: agent.provider,
            cwd: agent.cwd,
            title: agent.title,
            background: false,
            metadata: agent.metadata as never,
          },
          outcome: {
            kind: "failed",
            error: { message: "You have reached your 5-hour usage limit", code: "rate_limit_exceeded" },
          },
          turnId: "turn-2",
        },
        paseo as never,
      );

      expect(res.handled).toBe(true);
      expect(switches.length).toBe(0);
      expect(agent.metadata[AUTO_RESUME_METADATA_KEY]).toBeTruthy();
      coord.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("blocks automatic route failover when turn left an unsettled high-risk tool", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-ar-"));
    try {
      const switches: ProviderSwitchParams[] = [];
      const reports: NormalizedUsageReport[] = [
        {
          sourceId: "better-paseo-antigravity",
          status: "available",
          planLabel: null,
          windows: [
            { id: "gemini-5h", label: "Gemini · 5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 2 * HOUR).toISOString() },
          ],
          balances: [],
        },
        {
          sourceId: "claude",
          status: "available",
          planLabel: "Pro",
          windows: [{ id: "weekly", label: "Weekly", usedPct: 5, remainingPct: 95, resetsAt: new Date(NOW + 150 * HOUR).toISOString() }],
          balances: [],
        },
      ];

      const { agent, paseo, reporter, failures } = createMockEnv(
        {
          metadata: {
            [SMART_ROUTER_ROUTE_METADATA_KEY]: {
              routeId: "feature",
              routeName: "Feature",
              decidedAt: new Date(NOW - 300_000).toISOString(),
              provider: "better-paseo-antigravity",
              model: "gemini-4-neon",
              tier: "primary",
              reason: "burn_urgency",
              reasonSummary: "init",
              switches: [],
            },
          },
        },
        [
          { turnId: "turn-3", item: { type: "user_message", text: "push branch" } },
          {
            turnId: "turn-3",
            item: {
              type: "tool_call",
              callId: "c1",
              name: "run_command",
              status: "running",
              detail: { command: "git push origin HEAD:main" },
            },
          },
        ],
      );

      const usageCache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
      });

      const coord = new AutoResumeCoordinator(reporter, {
        indexPath: join(dir, "index.json"),
        legacyIndexPath: join(dir, "legacy-index.json"),
        now: () => NOW,
        getConfig: () => config,
        usageCache,
        probeUsage: async () => reports,
        switchProvider: async (params) => {
          switches.push(params);
        },
      });

      const res = await coord.onTurnAfter(
        {
          agent: {
            id: agent.id,
            workspaceId: agent.workspaceId,
            parentAgentId: null,
            provider: agent.provider,
            cwd: agent.cwd,
            title: agent.title,
            background: false,
            metadata: agent.metadata as never,
          },
          outcome: {
            kind: "failed",
            error: { message: "You have reached your 5-hour usage limit", code: "rate_limit_exceeded" },
          },
          turnId: "turn-3",
        },
        paseo as never,
      );

      expect(res.handled).toBe(true);
      expect(switches.length).toBe(0);
      expect(failures.length).toBe(1);
      expect(failures[0]?.message).toContain("高风险操作");
      coord.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Antigravity warning lines before error retry", () => {
  const quota = "⚠ HTTP 429: too many requests";
  test.each([
    { text: `Example of a previous warning: ${quota}. Already recovered.`, expected: "ignore" },
    { text: `    ${quota}`, expected: "ignore" },
    { text: `\n${quota}\n`, expected: "resume" },
    { text: `\n${quota}\n`, gap: true, expected: "escalate" },
    { text: `\n${quota}\n`, failedSend: true, expected: "escalate" },
  ])("$expected for $text", async ({ text, failedSend, gap, expected }) => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-ar-"));
    const turnId = "turn";
    const { agent, reporter, paseo, failures } = createMockEnv({}, [
      { turnId, item: { type: "user_message", text: "work" } },
      ...(failedSend
        ? [{ turnId, item: { type: "tool_call", name: "send_message", status: "failed" } }]
        : []),
      { turnId, item: { type: "assistant_message", text } },
    ], gap);
    const coord = new AutoResumeCoordinator(reporter, {
      indexPath: join(dir, "index.json"),
      legacyIndexPath: join(dir, "legacy-index.json"),
      now: () => NOW,
      probeUsage: async () => [],
    });
    try {
      const result = await coord.onTurnAfter(
        { agent: { ...agent, parentAgentId: null, metadata: {} }, turnId, outcome: { kind: "completed" } },
        paseo as never,
      );
      expect(result.handled).toBe(expected !== "ignore");
      expect(Boolean(agent.metadata[AUTO_RESUME_METADATA_KEY])).toBe(expected === "resume");
      expect(failures).toHaveLength(expected === "escalate" ? 1 : 0);
    } finally {
      coord.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Quota handoff bot resolution and self-handoff guards", () => {
  const longWaitReports: NormalizedUsageReport[] = [
    {
      sourceId: "better-paseo-antigravity",
      status: "available",
      planLabel: null,
      balances: [],
      windows: [
        {
          id: "gemini-weekly",
          label: "Gemini · Weekly",
          usedPct: 100,
          remainingPct: 0,
          resetsAt: new Date(NOW + 100 * HOUR).toISOString(),
        },
      ],
    },
  ];

  test("routes follow-up sessions in a paseo-bots worktree to the workspace report-to bot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-wt-handoff-"));
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = dir;
    try {
      await mkdir(join(dir, "plugin-settings", "paseo-bots"), { recursive: true });
      await writeFile(
        join(dir, "plugin-settings", "paseo-bots", "bots.json"),
        JSON.stringify({ version: 3, values: { bots: [{ id: "bot-r", archived: false }] } }),
      );

      const sent: string[] = [];
      const taskAgent = {
        id: "task-followup",
        workspaceId: "ws-wt",
        provider: "better-paseo-antigravity",
        model: "gemini-4-neon",
        status: "idle",
        cwd: "/tmp/repo-wt",
        title: "Follow-up task",
        createdAt: "2026-12-14T11:30:00.000Z",
        archivedAt: null,
        background: false,
        internal: false,
        activeTurn: null,
        lastUserMessageAt: new Date(NOW - 60_000).toISOString(),
        labels: {},
        metadata: {} as Record<string, unknown>,
      };
      const researcher = {
        id: "bot-chat-1",
        workspaceId: "ws-bot",
        title: "Topic",
        status: "idle",
        archivedAt: null,
        labels: { "paseo-bots.bot": "bot-r" },
        metadata: {},
      };
      const paPrimary = {
        id: "pa-primary",
        workspaceId: "ws-pa",
        title: "Assistant",
        status: "idle",
        archivedAt: null,
        labels: {},
        metadata: { "personal-assistants.bot-id": "primary" },
      };
      const rows = [
        { agent: taskAgent, project: { workspaceName: "repo-wt" } },
        { agent: researcher, project: { workspaceName: "Researcher" } },
        { agent: paPrimary, project: { workspaceName: "PA" } },
      ];
      const paseo = {
        agents: {
          list: async () => ({ entries: rows, pageInfo: { hasMore: false } }),
          subscribe: () => () => {},
          ref: (id: string) => ({
            refresh: async () => {
              const found = rows.find((r) => r.agent.id === id);
              return found ? { agent: { ...found.agent, metadata: { ...found.agent.metadata } }, project: found.project } : null;
            },
            setMetadata: async (patch: Record<string, unknown>) => {
              if (id !== taskAgent.id) return;
              for (const [k, v] of Object.entries(patch)) {
                if (v === null) delete taskAgent.metadata[k];
                else taskAgent.metadata[k] = v;
              }
            },
            send: async () => { sent.push(id); },
            timeline: {
              refetch: async () => ({
                entries: DEFAULT_TURN_ENTRIES,
                gap: false,
                hasOlder: false,
                startCursor: null,
              }),
            },
          }),
        },
        workspaces: {
          ref: (id: string) => ({
            refresh: async () =>
              id === "ws-wt"
                ? {
                    id: "ws-wt",
                    background: false,
                    projectRootPath: "/tmp/repo",
                    workspaceDirectory: "/tmp/repo-wt",
                    metadata: {
                      "paseo-bots.report-to": {
                        chatId: researcher.id,
                        markedAt: "2026-12-14T11:00:00.000Z",
                      },
                    },
                  }
                : null,
          }),
        },
        hosts: { list: async () => ({ self: { serverId: "srv-1" }, hosts: [] }) },
      };

      const failures: Array<{ message: string }> = [];
      const reporter: FailureReporter = {
        reportFailure: async (_a, _turnId, message) => { failures.push({ message }); },
      };
      const coord = new AutoResumeCoordinator(reporter, {
        indexPath: join(dir, "index.json"),
        legacyIndexPath: join(dir, "legacy-index.json"),
        now: () => NOW,
        probeUsage: async () => longWaitReports,
      });

      const res = await coord.onTurnAfter(
        {
          agent: {
            id: taskAgent.id,
            workspaceId: taskAgent.workspaceId,
            parentAgentId: null,
            provider: taskAgent.provider,
            cwd: taskAgent.cwd,
            title: taskAgent.title,
            background: false,
            metadata: taskAgent.metadata as never,
          },
          outcome: { kind: "failed", error: { message: "You have reached your weekly usage limit", code: "rate_limit_exceeded" } },
          turnId: "turn-1",
        },
        paseo as never,
      );
      expect(res.handled).toBe(true);
      expect(sent).toEqual(["bot-chat-1"]);
      expect(failures).toHaveLength(0);
      coord.dispose();
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("aborts quota handoff instead of sending to self when the task becomes a custom primary mid-flight", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-self-handoff-"));
    try {
      const sent: string[] = [];
      let listCalled = false;
      const taskAgent = {
        id: "task-self",
        workspaceId: "ws-1",
        provider: "better-paseo-antigravity",
        model: "gemini-4-neon",
        status: "idle",
        cwd: "/tmp/repo",
        title: "Self task",
        archivedAt: null,
        background: false,
        internal: false,
        activeTurn: null,
        lastUserMessageAt: new Date(NOW - 60_000).toISOString(),
        labels: {},
        metadata: {} as Record<string, unknown>,
      };
      const paseo = {
        agents: {
          list: async () => {
            if (!listCalled && taskAgent.metadata[AUTO_RESUME_METADATA_KEY]) {
              listCalled = true;
              taskAgent.metadata["bot-identity.id"] = "acme:self";
              taskAgent.metadata["bot-identity.primary"] = true;
            }
            return { entries: [{ agent: taskAgent }], pageInfo: { hasMore: false } };
          },
          subscribe: () => () => {},
          ref: (id: string) => ({
            refresh: async () => ({ agent: { ...taskAgent, metadata: { ...taskAgent.metadata } } }),
            setMetadata: async (patch: Record<string, unknown>) => {
              for (const [k, v] of Object.entries(patch)) {
                if (v === null) delete taskAgent.metadata[k];
                else taskAgent.metadata[k] = v;
              }
            },
            send: async () => { sent.push(id); },
            timeline: {
              refetch: async () => ({
                entries: DEFAULT_TURN_ENTRIES,
                gap: false,
                hasOlder: false,
                startCursor: null,
              }),
            },
          }),
        },
        workspaces: { ref: () => ({ refresh: async () => ({ id: "ws-1", background: false }) }) },
        hosts: { list: async () => ({ self: { serverId: "srv-1" }, hosts: [] }) },
      };

      const reporter: FailureReporter = { reportFailure: async () => {} };
      const coord = new AutoResumeCoordinator(reporter, {
        indexPath: join(dir, "index.json"),
        legacyIndexPath: join(dir, "legacy-index.json"),
        now: () => NOW,
        probeUsage: async () => longWaitReports,
      });

      const res = await coord.onTurnAfter(
        {
          agent: {
            id: taskAgent.id,
            workspaceId: taskAgent.workspaceId,
            parentAgentId: null,
            provider: taskAgent.provider,
            cwd: taskAgent.cwd,
            title: taskAgent.title,
            background: false,
            metadata: taskAgent.metadata as never,
          },
          outcome: { kind: "failed", error: { message: "You have reached your weekly usage limit", code: "rate_limit_exceeded" } },
          turnId: "turn-1",
        },
        paseo as never,
      );
      expect(res.handled).toBe(true);
      expect(listCalled).toBe(true);
      expect(sent).toEqual([]);
      coord.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Quota-limit failure reporting, handoff failure safety, and recoveryClaim ownership", () => {
  test("createFailureReporter sends mild quota-limit push with notifiedDirectly=true and keeps real faults on fault wording", async () => {
    const notifications: Array<{ title: string; body: string }> = [];
    const metadata: Record<string, unknown> = {};
    const paseo = {
      hosts: { list: async () => ({ self: { serverId: "srv-1" } }) },
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: { id: "ag-1", workspaceId: "ws-1", labels: {}, metadata: { ...metadata } },
          }),
          setMetadata: async (patch: Record<string, unknown>) => {
            Object.assign(metadata, patch);
          },
        }),
      },
    };
    const reporter = createFailureReporter({
      notifications: {
        send: async (payload: { title: string; body: string }) => {
          notifications.push({ title: payload.title, body: payload.body });
          return { status: "sent" };
        },
      },
    } as never);

    await reporter.reportFailure(
      { id: "ag-1", title: "", workspaceId: "ws-1", labels: {} },
      "turn-q1",
      "You've hit your weekly usage limit",
      paseo as never,
      { notifyDirectly: true, failureKind: "rate_limit" },
    );

    const quotaRecord = parseLastErrorMetadata(metadata[LAST_ERROR_METADATA_KEY]);
    expect(quotaRecord?.failureKind).toBe("rate_limit");
    expect(quotaRecord?.notifiedDirectly).toBe(true);
    expect(notifications[0]?.title).toBe("智能路由 · 额度受限");
    expect(notifications[0]?.body.startsWith("额度受限待切换 · ")).toBe(true);
    expect(notifications[0]?.body).not.toContain("出错");
    expect(notifications[0]?.body).not.toContain("恢复中断");

    await reporter.reportFailure(
      { id: "ag-1", title: "", workspaceId: "ws-1", labels: {} },
      "turn-e1",
      "ENOSPC: no space left on device",
      paseo as never,
      {
        notifyDirectly: true,
        failureKind: "error",
        retrySummary: {
          disposition: "low_disk",
          category: "low_disk",
          attempts: 0,
          maxAttempts: 2,
          diskFreeBytes: 64 * 1024 * 1024,
          history: [],
        },
      },
    );

    const faultRecord = parseLastErrorMetadata(metadata[LAST_ERROR_METADATA_KEY]);
    expect(faultRecord?.failureKind).toBe("error");
    expect(faultRecord?.notifiedDirectly).toBe(true);
    expect(notifications[1]?.title).toBe("智能路由 · 恢复中断");
    expect(notifications[1]?.body).toContain("磁盘空间不足");
  });

  test("failed Bot handoff never self-ACKs and notifies directly with failureKind=rate_limit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-handoff-fail-"));
    try {
      const reported: Array<{
        message: string;
        options?: { notifyDirectly?: boolean; failureKind?: string };
      }> = [];
      const { agent, paseo } = createMockEnv({});
      const reporter: FailureReporter = {
        reportFailure: async (_a, _turnId, message, _paseo, options) => {
          reported.push({ message, options });
        },
      };
      const coord = new AutoResumeCoordinator(reporter, {
        indexPath: join(dir, "index.json"),
        legacyIndexPath: join(dir, "legacy-index.json"),
        now: () => NOW,
        probeUsage: async () => [
          {
            sourceId: "better-paseo-antigravity",
            status: "available",
            planLabel: null,
            windows: [
              { id: "gemini-weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 48 * HOUR).toISOString() },
            ],
            balances: [],
          },
        ],
        handoffToBot: async () => {
          throw new Error("owning bot unreachable");
        },
      });

      const res = await coord.onTurnAfter(
        {
          agent: {
            id: agent.id,
            workspaceId: agent.workspaceId,
            parentAgentId: null,
            provider: agent.provider,
            cwd: agent.cwd,
            title: agent.title,
            background: false,
            metadata: agent.metadata as never,
          },
          outcome: {
            kind: "failed",
            error: { message: "You have reached your weekly usage limit", code: "rate_limit_exceeded" },
          },
          turnId: "turn-1",
        },
        paseo as never,
      );

      expect(res.handled).toBe(true);
      expect(agent.metadata[ERROR_ACK_AT_METADATA_KEY]).toBeUndefined();
      expect(reported).toHaveLength(1);
      expect(reported[0]?.options?.notifyDirectly).toBe(true);
      expect(reported[0]?.options?.failureKind).toBe("rate_limit");
      expect(reported[0]?.message).toContain("owning bot unreachable");
      coord.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("unsettled high-risk tool on a protected-credits account escalates as real fault instead of mild rate_limit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-side-effect-credits-"));
    try {
      const reported: Array<{
        message: string;
        options?: { notifyDirectly?: boolean; failureKind?: string; retrySummary?: { disposition?: string } };
      }> = [];
      const riskyTimeline = [
        { turnId: "turn-1", item: { type: "user_message", text: "Push branch" } },
        {
          turnId: "turn-1",
          item: {
            type: "tool_call",
            name: "run_command",
            status: "running",
            callId: "c-push",
            detail: { command: "git push origin HEAD:main" },
          },
        },
      ];
      const { agent, paseo } = createMockEnv(
        { provider: "codex", model: "gpt-6.3-astra" },
        riskyTimeline,
      );
      const reporter: FailureReporter = {
        reportFailure: async (_a, _turnId, message, _paseo, options) => {
          reported.push({ message, options });
        },
      };
      const coord = new AutoResumeCoordinator(reporter, {
        indexPath: join(dir, "index.json"),
        legacyIndexPath: join(dir, "legacy-index.json"),
        now: () => NOW,
        probeUsage: async () => [
          {
            sourceId: "codex",
            status: "available",
            planLabel: "Free",
            windows: [
              { id: "5h", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 2 * HOUR).toISOString() },
            ],
            balances: [{ label: "Credits", remaining: 100 }],
          },
        ],
      });

      const res = await coord.onTurnAfter(
        {
          agent: {
            id: agent.id,
            workspaceId: agent.workspaceId,
            parentAgentId: null,
            provider: agent.provider,
            cwd: agent.cwd,
            title: agent.title,
            background: false,
            metadata: agent.metadata as never,
          },
          outcome: {
            kind: "failed",
            error: { message: "You've hit your 5-hour usage limit", code: "rate_limit_exceeded" },
          },
          turnId: "turn-1",
        },
        paseo as never,
      );

      expect(res.handled).toBe(true);
      expect(reported).toHaveLength(1);
      expect(reported[0]?.options?.failureKind).toBe("error");
      expect(reported[0]?.options?.retrySummary?.disposition).toBe("side_effect_blocked");
      coord.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("parseRecoveryClaimMetadata preserves claimId so concurrent turn handlers never wipe a newer turn's claim", () => {
    const parsed = parseRecoveryClaimMetadata({
      claimId: "claim-2",
      turnId: "turn-2",
      claimedAt: "2026-12-24T12:00:05.000Z",
      expiresAt: "2026-12-24T12:00:35.000Z",
    });
    expect(parsed).toEqual({
      claimId: "claim-2",
      turnId: "turn-2",
      claimedAt: "2026-12-24T12:00:05.000Z",
      expiresAt: "2026-12-24T12:00:35.000Z",
    });
    expect(RECOVERY_CLAIM_METADATA_KEY).toBe("smart-router.recoveryClaim");
  });

  test("max-attempts quota stop still checks unsettled high-risk tools before reporting rate_limit, and completed prose mentioning 429 is ignored", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-judge-ar-"));
    try {
      const reported: Array<{
        message: string;
        options?: { failureKind?: string; retrySummary?: { disposition?: string } };
      }> = [];
      const { agent, paseo } = createMockEnv(
        {
          provider: "codex",
          model: "gpt-6.3-astra",
          metadata: {
            [AUTO_RESUME_METADATA_KEY]: {
              jobId: "ar-max",
              stopTurnId: "turn-prev",
              provider: "codex",
              model: "gpt-6.3-astra",
              reasonMessage: "HTTP 429",
              stoppedAt: new Date(NOW - 120_000).toISOString(),
              dueAt: new Date(NOW - 60_000).toISOString(),
              resetAt: null,
              baseline: null,
              attempts: 3,
              maxAttempts: 3,
              verifyChecks: 0,
              lastSentAt: new Date(NOW - 60_000).toISOString(),
              status: "resuming",
              statusNote: null,
            },
          },
        },
        [
          { turnId: "turn-max", item: { type: "user_message", text: "Push release" } },
          {
            turnId: "turn-max",
            item: {
              type: "tool_call",
              callId: "call-push",
              name: "bash",
              status: "running",
              detail: { command: "git push origin main" },
            },
          },
        ],
      );
      const coord = new AutoResumeCoordinator(
        {
          reportFailure: async (_a, _turnId, message, _paseo, options) => {
            reported.push({ message, options });
          },
        },
        { indexPath: join(dir, "index.json"), legacyIndexPath: join(dir, "legacy.json"), now: () => NOW },
      );
      const maxRes = await coord.onTurnAfter(
        {
          agent: { ...agent, parentAgentId: null, metadata: agent.metadata as never },
          outcome: { kind: "failed", error: { message: "HTTP 429", code: "rate_limit_exceeded" } },
          turnId: "turn-max",
        },
        paseo as never,
      );
      expect(maxRes.handled).toBe(true);
      expect(reported[0]?.options?.failureKind).toBe("error");
      expect(reported[0]?.options?.retrySummary?.disposition).toBe("side_effect_blocked");

      const proseEnv = createMockEnv(
        { provider: "codex", model: "gpt-6.3-astra" },
        [
          { turnId: "turn-ok", item: { type: "user_message", text: "Fix 429 bug" } },
          {
            turnId: "turn-ok",
            item: { type: "assistant_message", text: "Fixed handling of status code 429. All tests pass." },
          },
        ],
      );
      const proseRes = await coord.onTurnAfter(
        {
          agent: { ...proseEnv.agent, parentAgentId: null, metadata: {} },
          outcome: { kind: "completed" },
          turnId: "turn-ok",
        },
        proseEnv.paseo as never,
      );
      expect(proseRes.handled).toBe(false);
      expect(proseEnv.agent.metadata[AUTO_RESUME_METADATA_KEY]).toBeUndefined();
      coord.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("createFailureReporter leaves notifiedDirectly unset on rate_limited or thrown send and retries until delivered", async () => {
    const metadata: Record<string, unknown> = {};
    let attempts = 0;
    const paseo = {
      hosts: { list: async () => ({ self: { serverId: "srv-1" } }) },
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: { id: "ag-retry", status: "error", workspaceId: "ws-1", labels: {}, metadata: { ...metadata } },
          }),
          setMetadata: async (patch: Record<string, unknown>) => {
            Object.assign(metadata, patch);
          },
        }),
      },
    };
    const reporter = createFailureReporter(
      {
        notifications: {
          send: async () => {
            attempts += 1;
            if (attempts === 1) return { status: "rate_limited" };
            if (attempts === 2) throw new Error("transient send failure");
            return { status: "sent" };
          },
        },
      } as never,
      { retryDelayMs: 15, maxRetries: 3 },
    );
    try {
      await reporter.reportFailure(
        { id: "ag-retry", title: "Task", workspaceId: "ws-1", labels: {} },
        "turn-r1",
        "You've hit your weekly usage limit",
        paseo as never,
        { notifyDirectly: true, failureKind: "rate_limit" },
      );
      expect(parseLastErrorMetadata(metadata[LAST_ERROR_METADATA_KEY])?.notifiedDirectly).toBeUndefined();

      await new Promise((resolve) => setTimeout(resolve, 90));
      expect(attempts).toBe(3);
      expect(parseLastErrorMetadata(metadata[LAST_ERROR_METADATA_KEY])?.notifiedDirectly).toBe(true);
    } finally {
      reporter.dispose?.();
    }
  });

  test("canceling one auto-resume job with a short-lived ctx.paseo never stalls sibling jobs on subsequent ticks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-ar-cancel-iso-"));
    let now = NOW;
    const agents = new Map<string, Record<string, unknown>>([
      [
        "agent-a",
        {
          id: "agent-a",
          workspaceId: "ws-1",
          provider: "codex",
          model: "gpt-6.3-astra",
          status: "idle",
          cwd: "/tmp/repo",
          title: "Job A",
          archivedAt: null,
          lastUserMessageAt: new Date(NOW - 240_000).toISOString(),
          metadata: {
            [AUTO_RESUME_METADATA_KEY]: {
              jobId: "job-a",
              mode: "wait",
              status: "resuming",
              provider: "codex",
              model: "gpt-6.3-astra",
              windowId: null,
              windowLabel: null,
              stoppedAt: new Date(NOW - 120_000).toISOString(),
              dueAt: new Date(NOW - 60_000).toISOString(),
              resetAt: null,
              baseline: new Date(NOW - 240_000).toISOString(),
              lastSentAt: new Date(NOW - 5_000).toISOString(),
              attempts: 1,
              maxAttempts: 5,
              verifyChecks: 0,
              statusNote: null,
              reasonMessage: "rate limit",
              stopTurnId: "t-a",
            },
          },
          labels: {},
        },
      ],
      [
        "agent-b",
        {
          id: "agent-b",
          workspaceId: "ws-1",
          provider: "codex",
          model: "gpt-6.3-astra",
          status: "idle",
          cwd: "/tmp/repo",
          title: "Job B",
          archivedAt: null,
          lastUserMessageAt: new Date(NOW - 240_000).toISOString(),
          metadata: {
            [AUTO_RESUME_METADATA_KEY]: {
              jobId: "job-b",
              mode: "wait",
              status: "resuming",
              provider: "codex",
              model: "gpt-6.3-astra",
              windowId: null,
              windowLabel: null,
              stoppedAt: new Date(NOW - 120_000).toISOString(),
              dueAt: new Date(NOW - 60_000).toISOString(),
              resetAt: null,
              baseline: new Date(NOW - 240_000).toISOString(),
              lastSentAt: new Date(NOW - 5_000).toISOString(),
              attempts: 1,
              maxAttempts: 5,
              verifyChecks: 0,
              statusNote: null,
              reasonMessage: "rate limit",
              stopTurnId: "t-b",
            },
          },
          labels: {},
        },
      ],
    ]);

    const makePaseo = (closedRef: { closed: boolean }) => ({
      hosts: { list: async () => ({ self: { serverId: "srv-1" } }) },
      workspaces: {
        ref: (id: string) => ({
          refresh: async () => {
            if (closedRef.closed) throw new Error("client closed");
            return { id, background: false, archivedAt: null };
          },
        }),
      },
      agents: {
        list: async () => {
          if (closedRef.closed) throw new Error("client closed");
          return {
            entries: Array.from(agents.values()).map((agent) => ({ agent })),
            pageInfo: { hasMore: false, nextCursor: null },
          };
        },
        ref: (id: string) => ({
          refresh: async () => {
            if (closedRef.closed) throw new Error("client closed");
            const agent = agents.get(id);
            return agent ? { agent: { ...agent, metadata: { ...(agent.metadata as Record<string, unknown>) } } } : null;
          },
          setMetadata: async (patch: Record<string, unknown>) => {
            if (closedRef.closed) throw new Error("client closed");
            const agent = agents.get(id);
            if (!agent) return;
            const next = { ...(agent.metadata as Record<string, unknown>) };
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete next[k];
              else next[k] = v;
            }
            agent.metadata = next;
          },
          timeline: {
            refetch: async () => {
              if (closedRef.closed) throw new Error("client closed");
              return { entries: [], gap: false };
            },
          },
        }),
      },
    });

    const persistentPaseo = makePaseo({ closed: false });
    const rpcClosed = { closed: false };
    const shortLivedRpcPaseo = makePaseo(rpcClosed);
    const reporter: FailureReporter = { reportFailure: async () => true };
    const coord = new AutoResumeCoordinator(reporter, {
      indexPath: join(dir, "index.json"),
      legacyIndexPath: join(dir, "legacy.json"),
      now: () => now,
      getConfig: () => parseSmartRouterConfig({ recovery: { enabled: true } }),
      isSettingsUsable: () => true,
      persistentPaseo: persistentPaseo as never,
    });

    try {
      await coord.recover(persistentPaseo as never);
      expect(coord.snapshot().entries.map((e) => e.agentId).sort()).toEqual(["agent-a", "agent-b"]);

      const cancelRes = await coord.cancel(
        { agentId: "agent-a", jobId: "job-a" },
        shortLivedRpcPaseo as never,
      );
      rpcClosed.closed = true;
      expect(cancelRes.canceled).toBe(true);
      expect(agents.get("agent-a")?.metadata).not.toHaveProperty(AUTO_RESUME_METADATA_KEY);

      // Advance past the resuming grace period; background tick MUST still use persistentPaseo and settle job-b.
      const settled = Promise.withResolvers<void>();
      const unsub = coord.subscribe((snap) => {
        if (snap.entries.length === 0) settled.resolve();
      });
      try {
        now += 120_000;
        coord.onConfigChanged(shortLivedRpcPaseo as never);
        await settled.promise;
      } finally {
        unsub();
      }

      expect(agents.get("agent-b")?.metadata).not.toHaveProperty(AUTO_RESUME_METADATA_KEY);
      expect(coord.snapshot().entries).toHaveLength(0);
    } finally {
      coord.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
