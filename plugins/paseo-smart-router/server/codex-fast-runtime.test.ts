import { describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODEX_CREDITS_TIER_PROVIDER_KEY,
  CODEX_FAST_MANAGED_METADATA_KEY,
  CODEX_FAST_PINNED_METADATA_KEY,
  SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY,
  SMART_ROUTER_NO_CREDITS_BURN_METADATA_KEY,
  SMART_ROUTER_ROUTE_METADATA_KEY,
  parseCodexFastManagedMetadata,
  parseRouteProvenance,
} from "../shared/route-metadata";
import { parseSmartRouterConfig } from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { DecisionLogStore } from "./decision-log";
import { AutoResumeCoordinator } from "./auto-resume";
import { applyRecoveryFastTier, reconcileCodexFastOnCreateAfter } from "./resume-lifecycle";
import { handleAgentCreateBefore, verifyStrictSlotAdmissionSync } from "./route-hook";
import { executeAuthorizedLocalSwitch } from "./switch-tool";
import { SmartRouterUsageCache } from "./usage-cache";

const NOW = Date.parse("2026-12-26T13:05:00Z");
const HOUR = 3_600_000;

function codexReport(usedPct: number, hoursToReset: number, sourceId = "codex"): NormalizedUsageReport {
  return {
    sourceId,
    status: "available",
    observedAt: new Date(NOW - 5_000).toISOString(),
    planLabel: "prolite",
    windows: [
      {
        id: "weekly",
        label: "Weekly",
        usedPct,
        remainingPct: Math.max(0, 100 - usedPct),
        resetsAt: new Date(NOW + hoursToReset * HOUR).toISOString(),
        durationSeconds: 7 * 86_400,
      },
    ],
    balances: [],
  };
}

describe("Codex Fast v2 runtime coverage (direct, routed, late labels, recovery)", () => {
  test("direct native Codex covers single-slot & directReroute:false without touching explicit caller pins or metered/API launches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-fast-direct-"));
    try {
      const reports = [codexReport(44, 156, "codex")];
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      });
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [{ provider: "codex", label: "Codex", available: true, models: [{ id: "gpt-6.3-astra" }] }],
          }),
        },
        workspaces: {
          ref: (id: string) => ({
            refresh: async () => ({ id, background: id === "ws-bg" }),
          }),
        },
      };
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
      const log = new DecisionLogStore(join(dir, "decisions.json"));
      const config = parseSmartRouterConfig({});

      // Foreground direct native launch (even with directReroute: false) -> Fast ON ("priority") + managed metadata
      const fg = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "ws-fg",
            metadata: { [SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]: false },
            config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" },
          },
        },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(fg?.config.providerOptions?.service_tier).toBe("priority");
      expect(parseCodexFastManagedMetadata(fg?.metadata?.[CODEX_FAST_MANAGED_METADATA_KEY])).toEqual({
        provider: "codex",
        serviceTier: "priority",
        sessionKind: "foreground",
      });

      // Background workspace direct native launch -> standard ("default")
      const bg = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "ws-bg",
            config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" },
          },
        },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(bg?.config.providerOptions?.service_tier).toBe("default");
      expect(parseCodexFastManagedMetadata(bg?.metadata?.[CODEX_FAST_MANAGED_METADATA_KEY])).toEqual({
        provider: "codex",
        serviceTier: "default",
        sessionKind: "background",
      });

      // Persistent thinking mode on direct launch -> standard ("default") even during earlyResetAt sprint
      const sprintConfig = parseSmartRouterConfig({
        policy: {
          codexFast: {
            earlyResetAt: new Date(NOW + 10 * HOUR).toISOString(),
            earlyResetDeclaredAt: new Date(NOW - 30 * 60_000).toISOString(),
          },
        },
      });
      const persistent = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "ws-fg",
            config: {
              provider: "codex" as never,
              cwd: "/tmp/proj",
              model: "gpt-6.3-astra",
              thinkingOptionId: "persistent",
            },
          },
        },
        { paseo: fakePaseo as never, getConfig: () => sprintConfig, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(persistent?.config.providerOptions?.service_tier).toBe("default");

      // Background during active earlyResetAt sprint -> Fast ON ("priority")
      const bgSprint = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "ws-bg",
            config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" },
          },
        },
        { paseo: fakePaseo as never, getConfig: () => sprintConfig, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(bgSprint?.config.providerOptions?.service_tier).toBe("priority");

      // Explicit caller service_tier pin stays completely untouched (returns undefined)
      const pinned = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "ws-bg",
            config: {
              provider: "codex" as never,
              cwd: "/tmp/proj",
              model: "gpt-6.3-astra",
              providerOptions: { service_tier: "priority" },
            },
          },
        },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(pinned).toBeUndefined();

      // Explicit API key override stays untouched
      const apiKey = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "ws-fg",
            env: { OPENAI_API_KEY: "sk-test-placeholder" },
            config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" },
          },
        },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(apiKey).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("smart-router preserves explicit caller service_tier pin and marks CODEX_FAST_PINNED_METADATA_KEY", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-fast-routed-pin-"));
    try {
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        probeUsage: async () => [codexReport(94, 150, "codex")],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      });
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [{ provider: "codex", label: "Codex", available: true, models: [{ id: "gpt-6.3-astra" }] }],
          }),
        },
      };
      const config = parseSmartRouterConfig({
        routes: [
          {
            id: "bug",
            name: "Bug",
            strategy: "priority",
            candidates: [{ provider: "codex", model: "gpt-6.3-astra", tier: "primary" }],
          },
        ],
      });
      const res = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "ws-1",
            config: {
              provider: "smart-router" as never,
              cwd: "/tmp/proj",
              model: "bug",
              providerOptions: { service_tier: "priority" },
            },
          },
        },
        {
          paseo: fakePaseo as never,
          getConfig: () => config,
          usageCache: cache,
          decisionLog: new DecisionLogStore(join(dir, "decisions.json")),
          now: () => NOW,
        },
      );
      expect(res?.config.providerOptions?.service_tier).toBe("priority");
      expect(res?.metadata?.[CODEX_FAST_PINNED_METADATA_KEY]).toBe(true);
      expect(parseRouteProvenance(res?.metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY])?.serviceTier).toBe("priority");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reconcileCodexFastOnCreateAfter adjusts late-labeled background sessions without clobbering manual user edits", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-fast-reconcile-"));
    try {
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        probeUsage: async () => [codexReport(20, 140, "codex")],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      });
      await cache.refreshUsage({} as never, { forceRefresh: true });
      const config = parseSmartRouterConfig({});

      // Case 1: Router set foreground "priority" in create.before, then create.after reveals schedule label -> reconcile to "default"
      const optionUpdates: Record<string, unknown>[] = [];
      const metaUpdates: Record<string, unknown>[] = [];
      const fakePaseo = {
        hosts: { list: async () => [] },
        agents: {
          ref: () => ({
            refresh: async () => ({
              agent: {
                id: "ag-late-bg",
                provider: "codex",
                options: { service_tier: "priority" },
                metadata: {
                  [CODEX_FAST_MANAGED_METADATA_KEY]: {
                    provider: "codex",
                    serviceTier: "priority",
                    sessionKind: "foreground",
                  },
                },
              },
            }),
            setOptions: async (opts: Record<string, unknown>) => {
              optionUpdates.push(opts);
            },
            setMetadata: async (patch: Record<string, unknown>) => {
              metaUpdates.push(patch);
            },
          }),
        },
      };

      const changed = await reconcileCodexFastOnCreateAfter({
        agent: {
          id: "ag-late-bg",
          provider: "codex",
          labels: { "paseo.schedule-id": "sched-1" },
          metadata: {
            [CODEX_FAST_MANAGED_METADATA_KEY]: {
              provider: "codex",
              serviceTier: "priority",
              sessionKind: "foreground",
            },
          },
          options: { service_tier: "priority" },
        },
        paseo: fakePaseo as never,
        config,
        usageCache: cache,
        nowMs: NOW,
      });
      expect(changed).toBe(true);
      expect(optionUpdates).toEqual([{ service_tier: "default" }]);
      expect(parseCodexFastManagedMetadata(metaUpdates[0]?.[CODEX_FAST_MANAGED_METADATA_KEY])).toEqual({
        provider: "codex",
        serviceTier: "default",
        sessionKind: "background",
      });

      const warning = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const handle = fakePaseo.agents.ref();
        handle.setMetadata = async () => { throw new Error("metadata unavailable"); };
        const failed = await reconcileCodexFastOnCreateAfter({
          agent: { id: "ag-late-bg", provider: "codex", labels: { "paseo.schedule-id": "scheduled" } },
          paseo: { agents: { ref: () => handle } } as never, config, usageCache: cache, nowMs: NOW,
        });
        expect(failed).toBeNull();
        expect(warning).toHaveBeenCalled();
      } finally {
        warning.mockRestore();
      }

      // Case 2: User manually edited service_tier to "flex" before reconcile ran -> MUST NOT clobber
      const manualUpdates: Record<string, unknown>[] = [];
      const fakePaseoManual = {
        agents: {
          ref: () => ({
            refresh: async () => ({
              agent: {
                id: "ag-manual",
                provider: "codex",
                options: { service_tier: "flex" },
                metadata: {
                  [CODEX_FAST_MANAGED_METADATA_KEY]: {
                    provider: "codex",
                    serviceTier: "priority",
                    sessionKind: "foreground",
                  },
                },
              },
            }),
            setOptions: async (opts: Record<string, unknown>) => {
              manualUpdates.push(opts);
            },
            setMetadata: async () => {},
          }),
        },
      };
      const changedManual = await reconcileCodexFastOnCreateAfter({
        agent: {
          id: "ag-manual",
          provider: "codex",
          labels: { "paseo.schedule-id": "sched-1" },
          metadata: {
            [CODEX_FAST_MANAGED_METADATA_KEY]: {
              provider: "codex",
              serviceTier: "priority",
              sessionKind: "foreground",
            },
          },
          options: { service_tier: "priority" },
        },
        paseo: fakePaseoManual as never,
        config,
        usageCache: cache,
        nowMs: NOW,
      });
      expect(changedManual).toBe(false);
      expect(manualUpdates).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("applyRecoveryFastTier updates router-managed tier on expiry change while respecting caller pins and manual edits", async () => {
    const config = parseSmartRouterConfig({});
    const updates: Record<string, unknown>[] = [];
    const handle = {
      setOptions: async (opts: Record<string, unknown>) => {
        updates.push(opts);
      },
      setMetadata: async () => {},
    };

    // Managed foreground session at 92% outside sprint -> drops from priority to default
    await applyRecoveryFastTier({
      handle: handle as never,
      agent: {
        id: "ag-1",
        provider: "codex",
        options: { service_tier: "priority" },
        metadata: {
          [CODEX_FAST_MANAGED_METADATA_KEY]: {
            provider: "codex",
            serviceTier: "priority",
            sessionKind: "foreground",
          },
        },
      } as never,
      config,
      report: codexReport(92, 120, "codex"),
      nowMs: NOW,
    });
    expect(updates).toEqual([{ service_tier: "default" }]);

    // Unmanaged caller-pinned session (no CODEX_FAST_MANAGED_METADATA_KEY) -> untouched
    updates.length = 0;
    await applyRecoveryFastTier({
      handle: handle as never,
      agent: {
        id: "ag-2",
        provider: "codex",
        options: { service_tier: "priority" },
        metadata: {},
      } as never,
      config,
      report: codexReport(92, 120, "codex"),
      nowMs: NOW,
    });
    expect(updates).toEqual([]);

    // User manually switched managed tier from "default" to "priority" -> untouched
    updates.length = 0;
    await applyRecoveryFastTier({
      handle: handle as never,
      agent: {
        id: "ag-3",
        provider: "codex",
        options: { service_tier: "priority" },
        metadata: {
          [CODEX_FAST_MANAGED_METADATA_KEY]: {
            provider: "codex",
            serviceTier: "default",
            sessionKind: "foreground",
          },
        },
      } as never,
      config,
      report: codexReport(92, 120, "codex"),
      nowMs: NOW,
    });
    expect(updates).toEqual([]);

    // H5: Mandatory persistent downgrade fails closed (throws) if setOptions fails.
    const failingHandle = {
      setOptions: async () => {
        throw new Error("tier rejected");
      },
      setMetadata: async () => {},
    };
    await expect(
      applyRecoveryFastTier({
        handle: failingHandle as never,
        agent: {
          id: "ag-4",
          provider: "codex",
          thinkingOptionId: "persistent",
          options: { service_tier: "priority" },
          metadata: {
            [CODEX_FAST_MANAGED_METADATA_KEY]: {
              provider: "codex",
              serviceTier: "priority",
              sessionKind: "foreground",
            },
          },
        } as never,
        config,
        report: codexReport(10, 10, "codex"),
        nowMs: NOW,
      }),
    ).rejects.toThrow("tier rejected");
  });

  test("H1: reconcileCodexFastOnCreateAfter works on Paseo 0.22 minimal projection and never upgrades credits-burn or persistent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-fast-h1-"));
    try {
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        probeUsage: async () => [codexReport(20, 10, "codex")], // expiring sprint!
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      });
      await cache.refreshUsage({} as never, { forceRefresh: true });
      const nonSprintCache = new SmartRouterUsageCache({
        statePath: join(dir, "state2.json"),
        now: () => NOW,
        probeUsage: async () => [codexReport(20, 140, "codex")],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      });
      await nonSprintCache.refreshUsage({} as never, { forceRefresh: true });
      const config = parseSmartRouterConfig({});

      // 1a. Real Paseo 0.22 describeHookAgent omits labels/options/thinkingOptionId: must refresh live and downgrade scheduled run.
      const updates: Record<string, unknown>[] = [];
      const paseoMinimal = {
        agents: {
          ref: () => ({
            refresh: async () => ({
              agent: {
                id: "ag-sched",
                provider: "codex",
                workspaceId: "ws-1",
                labels: { "paseo.schedule-id": "sched-99" },
                options: { service_tier: "priority" },
                metadata: {
                  [CODEX_FAST_MANAGED_METADATA_KEY]: {
                    provider: "codex",
                    serviceTier: "priority",
                    sessionKind: "foreground",
                  },
                },
              },
            }),
            setOptions: async (o: Record<string, unknown>) => updates.push(o),
            setMetadata: async () => {},
          }),
        },
      };
      const changed = await reconcileCodexFastOnCreateAfter({
        agent: {
          id: "ag-sched",
          workspaceId: "ws-1",
          provider: "codex",
          background: false,
          metadata: {
            [CODEX_FAST_MANAGED_METADATA_KEY]: {
              provider: "codex",
              serviceTier: "priority",
              sessionKind: "foreground",
            },
          },
        },
        paseo: paseoMinimal as never,
        config,
        usageCache: nonSprintCache,
        nowMs: NOW,
      });
      expect(changed).toBe(true);
      expect(updates).toEqual([{ service_tier: "default" }]);

      // 1b. During expiring sprint, credits-burn forced default OR persistent MUST NOT be upgraded to priority.
      for (const liveAgent of [
        {
          id: "ag-burn",
          provider: "codex",
          options: { service_tier: "default" },
          labels: { "paseo.schedule-id": "sched-1" },
          metadata: {
            [CODEX_FAST_MANAGED_METADATA_KEY]: {
              provider: "codex",
              serviceTier: "default",
              sessionKind: "foreground",
            },
            [CODEX_CREDITS_TIER_PROVIDER_KEY]: "codex",
          },
        },
        {
          id: "ag-pers",
          provider: "codex",
          thinkingOptionId: "persistent",
          options: { service_tier: "default" },
          labels: { "paseo.schedule-id": "sched-2" },
          metadata: {
            [CODEX_FAST_MANAGED_METADATA_KEY]: {
              provider: "codex",
              serviceTier: "default",
              sessionKind: "foreground",
            },
          },
        },
      ]) {
        const up: Record<string, unknown>[] = [];
        const p = {
          agents: {
            list: async () => ({ entries: [] }),
            ref: () => ({
              refresh: async () => ({ agent: liveAgent }),
              setOptions: async (o: Record<string, unknown>) => up.push(o),
              setMetadata: async () => {},
            }),
          },
        };
        const c = await reconcileCodexFastOnCreateAfter({
          agent: { id: liveAgent.id, provider: "codex", metadata: liveAgent.metadata },
          paseo: p as never,
          config,
          usageCache: cache,
          nowMs: NOW,
        });
        expect(c).toBe(false);
        expect(up).toEqual([]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("H2: routed explicit service_tier (default/priority/flex) survives Paseo 0.22 foldHookFeatureValues", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-fast-h2-"));
    try {
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        probeUsage: async () => [codexReport(40, 140, "codex")],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      });
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [{ provider: "codex", label: "Codex", available: true, models: [{ id: "gpt-6.3-astra" }] }],
          }),
        },
      };
      const config = parseSmartRouterConfig({
        routes: [
          {
            id: "bug",
            name: "Bug",
            strategy: "priority",
            candidates: [{ provider: "codex", model: "gpt-6.3-astra", tier: "primary" }],
          },
        ],
      });

      // Mirror Paseo 0.22 exposeFeatureValuesToHook + foldHookFeatureValues exact semantics.
      const simulatePaseoFold = (sentFv: Record<string, unknown>, returnedConfig: { featureValues?: Record<string, unknown>; providerOptions?: Record<string, unknown> }) => {
        const after = returnedConfig.featureValues ?? {};
        const nextOpts = { ...(returnedConfig.providerOptions ?? {}) };
        for (const key of new Set([...Object.keys(sentFv), ...Object.keys(after)])) {
          if (after[key] === sentFv[key]) continue;
          if (key in after) nextOpts[key] = after[key];
          else delete nextOpts[key];
        }
        return nextOpts;
      };

      for (const tier of ["default", "priority", "flex"] as const) {
        const sentFv = { service_tier: tier, staleKey: "drop-me" };
        const res = await handleAgentCreateBefore(
          {
            request: {
              workspaceId: "ws-1",
              config: {
                provider: "smart-router" as never,
                cwd: "/tmp/proj",
                model: "bug",
                providerOptions: { service_tier: tier },
                featureValues: sentFv,
              },
            },
          },
          {
            paseo: fakePaseo as never,
            getConfig: () => config,
            usageCache: cache,
            decisionLog: new DecisionLogStore(join(dir, "decisions.json")),
            now: () => NOW,
          },
        );
        expect(res).toBeDefined();
        const folded = simulatePaseoFold(sentFv, res!.config);
        expect(folded).toEqual({ service_tier: tier });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("H3: non-delegated switch_agent_provider enforces credits-burn default, blocks Free/paused Fast, and persists Fast metadata", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-fast-h3-"));
    try {
      const burnReport: NormalizedUsageReport = {
        sourceId: "codex",
        status: "available",
        observedAt: new Date(NOW - 5_000).toISOString(),
        planLabel: "plus",
        accountLabel: "burn@example.com",
        windows: [
          { id: "5h", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 2 * HOUR).toISOString(), durationSeconds: 18_000 },
          { id: "weekly", label: "Weekly", usedPct: 30, remainingPct: 70, resetsAt: new Date(NOW + 120 * HOUR).toISOString(), durationSeconds: 604_800 },
        ],
        balances: [{ id: "credits", label: "Credits", remaining: 250, unit: "credits" }],
      };
      const freeReport: NormalizedUsageReport = {
        sourceId: "codex-free",
        status: "available",
        observedAt: new Date(NOW - 5_000).toISOString(),
        planLabel: "free",
        windows: [{ id: "weekly", label: "Weekly", usedPct: 5, remainingPct: 95, resetsAt: new Date(NOW + 120 * HOUR).toISOString() }],
        balances: [],
      };
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        probeUsage: async () => [burnReport, freeReport],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      });
      await cache.refreshUsage({} as never, { forceRefresh: true });
      const config = parseSmartRouterConfig({
        providerControls: {
          codex: { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
        },
      });

      const switched: Array<{ providerOptions?: Record<string, unknown> | null }> = [];
      const metaPatches: Array<Record<string, unknown>> = [];
      const fakePaseo = {
        hosts: { list: async () => [] },
        agents: {
          ref: () => ({
            refresh: async () => ({
              agent: {
                id: "ag-src",
                provider: "claude",
                model: "claude-opus-5-5",
                currentModeId: "bypassPermissions",
                status: "idle",
                metadata: {},
                labels: {},
                options: {},
              },
            }),
            setMetadata: async (p: Record<string, unknown>) => metaPatches.push(p),
          }),
        },
        providers: {
          snapshot: async () => ({
            providers: [
              { provider: "codex", label: "Codex", available: true, modes: [{ id: "full-access", isUnattended: true }], models: [{ id: "gpt-6.3-astra" }] },
              { provider: "codex-free", label: "Codex Free", available: true, modes: [{ id: "full-access", isUnattended: true }], models: [{ id: "gpt-6.3-astra" }] },
            ],
          }),
        },
      };

      await executeAuthorizedLocalSwitch(
        { agentId: "ag-src", provider: "codex", model: "gpt-6.3-astra", prompt: "continue" },
        fakePaseo as never,
        {
          getConfig: () => config,
          usageCache: cache,
          now: () => NOW,
          switchProvider: async (p) => {
            switched.push({ providerOptions: p.providerOptions });
          },
        },
      );
      expect(switched[0]?.providerOptions?.service_tier).toBe("default");
      expect(metaPatches.some((p) => p[CODEX_CREDITS_TIER_PROVIDER_KEY] === "codex" && p[CODEX_FAST_MANAGED_METADATA_KEY])).toBe(true);

      // Free Codex slot must NOT receive injected priority.
      switched.length = 0;
      await executeAuthorizedLocalSwitch(
        { agentId: "ag-src", provider: "codex-free", model: "gpt-6.3-astra", prompt: "continue" },
        fakePaseo as never,
        {
          getConfig: () => config,
          usageCache: cache,
          now: () => NOW,
          switchProvider: async (p) => {
            switched.push({ providerOptions: p.providerOptions });
          },
        },
      );
      expect(switched[0]?.providerOptions?.service_tier).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("H7: confirmed rebound recorded in usageCache uniformly supersedes earlyResetAt across strict admission and direct/routed hooks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-fast-h7-"));
    try {
      const declaredAtMs = NOW - 2 * HOUR;
      const report96: NormalizedUsageReport = {
        ...codexReport(96, 156, "codex"),
        accountLabel: "user@example.com",
        _accountId: "acct-h7-test",
      } as NormalizedUsageReport;
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        probeUsage: async () => [report96],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      });
      const log = new DecisionLogStore(join(dir, "decisions.json"));
      const pace = spyOn(cache, "rememberCodexFastPace");
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [{ provider: "codex", label: "Codex", available: true, models: [{ id: "gpt-6.3-astra" }] }],
          }),
        },
        workspaces: {
          ref: (id: string) => ({ refresh: async () => ({ id, background: id === "ws-bg" }) }),
        },
      };
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
      const acctKey = cache.peekLatestEvidence("codex")?.accountKey!;
      expect(acctKey).toBeTruthy();

      const config = parseSmartRouterConfig({
        policy: {
          codexFast: {
            earlyResetAt: new Date(NOW + 10 * HOUR).toISOString(),
            earlyResetDeclaredAt: new Date(declaredAtMs).toISOString(),
          },
        },
        routes: [
          {
            id: "bug",
            name: "Bug",
            strategy: "priority",
            candidates: [{ provider: "codex", model: "gpt-6.3-astra", tier: "primary" }],
          },
        ],
      });

      // Before rebound: 96% is admitted as expiring & background sprints on priority.
      expect(
        verifyStrictSlotAdmissionSync({
          provider: "codex",
          model: "gpt-6.3-astra",
          usageCache: cache,
          config,
          settingsUsable: true,
          nowMs: NOW,
        }).admitted,
      ).toBe(true);

      // Record confirmed rebound strictly after declaredAt -> ALL surfaces immediately agree!
      cache.recordConfirmedRebound("codex", acctKey, "weekly", declaredAtMs + 30 * 60_000);

      expect(
        verifyStrictSlotAdmissionSync({
          provider: "codex",
          model: "gpt-6.3-astra",
          usageCache: cache,
          config,
          settingsUsable: true,
          nowMs: NOW,
        }).admitted,
      ).toBe(false);

      const bgDirect = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "ws-bg",
            config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" },
          },
        },
        {
          paseo: fakePaseo as never,
          getConfig: () => config,
          usageCache: cache,
          decisionLog: log,
          now: () => NOW,
        },
      );
      expect(bgDirect?.config.providerOptions?.service_tier).toBe("default");

      const bgRouted = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "ws-bg",
            config: { provider: "smart-router" as never, cwd: "/tmp/proj", model: "bug" },
          },
        },
        {
          paseo: fakePaseo as never,
          getConfig: () => config,
          usageCache: cache,
          decisionLog: log,
          now: () => NOW,
        },
      );
      expect(bgRouted?.config.providerOptions?.service_tier).toBe("default");
      // Creation returns before the real decision log and usage state finish persisting.
      await Promise.all(pace.mock.results.map((result) => result.value));
      expect(await log.list()).toHaveLength(1);
      cache.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("H3 direct fallback: revoked credits auth and 68s snapshot without observedAt fail closed (never inject priority)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-fast-h3-fallback-"));
    try {
      let currentNow = NOW;
      const burnReportNoObs: NormalizedUsageReport = {
        sourceId: "codex",
        status: "available",
        planLabel: "plus",
        accountLabel: "burn@example.com",
        windows: [
          { id: "5h", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 2 * HOUR).toISOString(), durationSeconds: 18_000 },
          { id: "weekly", label: "Weekly", usedPct: 30, remainingPct: 70, resetsAt: new Date(NOW + 120 * HOUR).toISOString(), durationSeconds: 604_800 },
        ],
        balances: [{ id: "credits", label: "Credits", remaining: 250, unit: "credits" }],
      };
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => currentNow,
        probeUsage: async () => [burnReportNoObs],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      });
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [{ provider: "codex", label: "Codex", available: true, models: [{ id: "gpt-6.3-astra" }] }],
          }),
        },
        workspaces: {
          ref: (id: string) => ({ refresh: async () => ({ id, background: false }) }),
        },
      };
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
      const config = parseSmartRouterConfig({
        providerControls: {
          codex: { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
        },
      });

      // Advance 68s with missing report.observedAt -> credits-burn freshness fails closed on direct fallback
      currentNow = NOW + 68_000;
      const staleRes = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "ws-fg",
            metadata: { [SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]: false },
            config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" },
          },
        },
        {
          paseo: fakePaseo as never,
          getConfig: () => config,
          usageCache: cache,
          decisionLog: new DecisionLogStore(join(dir, "decisions.json")),
          now: () => currentNow,
        },
      );
      expect(staleRes?.config.providerOptions?.service_tier).not.toBe("priority");

      // Fresh snapshot, but credits-burn authorization revoked -> fail closed on direct fallback
      currentNow = NOW;
      await cache.revokeCreditsAuthorization("codex");
      const revokedRes = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "ws-fg",
            metadata: { [SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]: false },
            config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" },
          },
        },
        {
          paseo: fakePaseo as never,
          getConfig: () => config,
          usageCache: cache,
          decisionLog: new DecisionLogStore(join(dir, "decisions.json")),
          now: () => currentNow,
        },
      );
      expect(revokedRes?.config.providerOptions?.service_tier).not.toBe("priority");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("H5 direct failover: preserves caller pin (default) and manual edit (flex), and downgrades to default on pre-commit credits-burn race", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-fast-h5-failover-"));
    try {
      const makeReports = (slotBBurning: boolean): NormalizedUsageReport[] => [
        {
          sourceId: "codex",
          status: "available",
          observedAt: new Date(NOW - 5_000).toISOString(),
          planLabel: "plus",
          accountLabel: "acct-slot-a",
          windows: [
            { id: "five_hour", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 90 * 60_000).toISOString(), durationSeconds: 18_000 },
            { id: "weekly", label: "Weekly", usedPct: 50, remainingPct: 50, resetsAt: new Date(NOW + 80 * HOUR).toISOString(), durationSeconds: 604_800 },
          ],
          balances: [],
        },
        {
          sourceId: "codex-b",
          status: "available",
          observedAt: new Date(NOW - 5_000).toISOString(),
          planLabel: "prolite",
          accountLabel: "acct-slot-b",
          windows: [
            {
              id: "five_hour",
              label: "5h",
              usedPct: slotBBurning ? 100 : 10,
              remainingPct: slotBBurning ? 0 : 90,
              resetsAt: new Date(NOW + 4 * HOUR).toISOString(),
              durationSeconds: 18_000,
            },
            { id: "weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: new Date(NOW + 80 * HOUR).toISOString(), durationSeconds: 604_800 },
          ],
          balances: slotBBurning ? [{ id: "credits", label: "Credits", remaining: 250, unit: "credits" }] : [],
        },
      ];

      const runFailoverCase = async (params: {
        options: Record<string, unknown>;
        metadata: Record<string, unknown>;
        flipToBurnOnPreCommit?: boolean;
      }) => {
        const caseDir = await mkdtemp(join(dir, "case-"));
        let reports = makeReports(false);
        const switches: Array<{ providerOptions?: Record<string, unknown> | null }> = [];
        const agent = {
          id: "ag-failover",
          workspaceId: "ws-1",
          provider: "codex",
          model: "gpt-6.3-astra",
          currentModeId: "auto",
          thinkingOptionId: "high",
          status: "idle",
          cwd: "/tmp/repo",
          title: "Failover test",
          archivedAt: null,
          background: false,
          internal: false,
          activeTurn: null,
          lastUserMessageAt: new Date(NOW - 120_000).toISOString(),
          options: { ...params.options },
          metadata: { ...params.metadata },
          labels: {},
        };
        const usageCache = new SmartRouterUsageCache({
          statePath: join(caseDir, "state.json"),
          homeOverride: caseDir,
          now: () => NOW,
          probeUsage: async () => reports,
          readDisabledProviders: async () => new Set(),
          readProviderMetaResult: async () => ({
            readError: false,
            meta: [
              { id: "codex", label: "Codex", baseFamily: "codex", isCustomProfile: false, enabled: true, billingMode: "subscription", authStatus: "authenticated", accountLabel: "acct-slot-a" },
              { id: "codex-b", label: "Codex B", baseFamily: "codex", extendsProvider: "codex", isCustomProfile: true, enabled: true, billingMode: "subscription", authStatus: "authenticated", accountLabel: "acct-slot-b" },
            ] as never,
          }),
        });
        const cfg = parseSmartRouterConfig({
          routes: [],
          providerControls: params.flipToBurnOnPreCommit
            ? { "codex-b": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" } }
            : {},
          recovery: { enabled: true, routeFailoverEnabled: true, routeFailoverMinWaitMinutes: 50 },
        });
        let setMetadataCalls = 0;
        const paseo = {
          providers: {
            snapshot: async () => ({
              providers: [
                { provider: "codex", label: "Codex", available: true, modes: [{ id: "auto", isUnattended: true }], models: [{ id: "gpt-6.3-astra" }] },
                { provider: "codex-b", label: "Codex B", available: true, modes: [{ id: "auto", isUnattended: true }], models: [{ id: "gpt-6.3-astra" }] },
              ],
            }),
          },
          agents: {
            list: async () => ({ entries: [] }),
            ref: () => ({
              refresh: async () => ({ agent }),
              timeline: {
                refetch: async () => ({
                  entries: [
                    {
                      turnId: "turn-1",
                      timestamp: new Date(NOW - 60_000).toISOString(),
                      item: { type: "user_message", text: "go" },
                    },
                  ],
                  gap: false,
                  hasOlder: false,
                }),
              },
              setMetadata: async (patch: Record<string, unknown>) => {
                Object.assign(agent.metadata, patch);
                setMetadataCalls += 1;
                if (params.flipToBurnOnPreCommit && setMetadataCalls === 1) {
                  reports = makeReports(true);
                  await usageCache.refreshUsage(paseo as never, { forceRefresh: true });
                }
              },
              setOptions: async (o: Record<string, unknown>) => {
                Object.assign(agent.options, o);
              },
            }),
          },
          workspaces: {
            ref: (id: string) => ({ refresh: async () => ({ id, background: false }) }),
          },
        };
        const reporter = { report: () => {}, clear: () => {} };
        const coord = new AutoResumeCoordinator(reporter as never, {
          indexPath: join(caseDir, "idx.json"),
          legacyIndexPath: join(caseDir, "legacy.json"),
          now: () => NOW,
          getConfig: () => cfg,
          usageCache,
          decisionLog: new DecisionLogStore(join(caseDir, "decisions.json")),
          switchProvider: async (p) => {
            switches.push({ providerOptions: p.providerOptions });
          },
          handoffToBot: async () => ({ botName: "Flow", botAgentId: "bot-1" }),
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
          return switches;
        } finally {
          coord.dispose();
          usageCache.dispose();
        }
      };

      // 1. Unmanaged caller pin "default" stays "default"
      const pinnedDefault = await runFailoverCase({
        options: { service_tier: "default" },
        metadata: {},
      });
      expect(pinnedDefault).toHaveLength(1);
      expect(pinnedDefault[0]?.providerOptions?.service_tier).toBe("default");

      // 2. Manual user edit ("flex" differs from router-managed "priority") stays "flex"
      const manualFlex = await runFailoverCase({
        options: { service_tier: "flex" },
        metadata: {
          [CODEX_FAST_MANAGED_METADATA_KEY]: {
            provider: "codex",
            serviceTier: "priority",
            sessionKind: "foreground",
          },
        },
      });
      expect(manualFlex).toHaveLength(1);
      expect(manualFlex[0]?.providerOptions?.service_tier).toBe("flex");

      // 3. Target flips to credits-burn between selection and pre-commit -> forced to "default"
      const burnRace = await runFailoverCase({
        options: { service_tier: "priority" },
        metadata: {
          [CODEX_FAST_MANAGED_METADATA_KEY]: {
            provider: "codex",
            serviceTier: "priority",
            sessionKind: "foreground",
          },
        },
        flipToBurnOnPreCommit: true,
      });
      expect(burnRace).toHaveLength(1);
      expect(burnRace[0]?.providerOptions?.service_tier).toBe("default");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("SR-1: post-declaration rebound supersedes earlyResetAt in direct reroute and direct same-family failover", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-fast-sr1-rebound-"));
    try {
      const declaredAtMs = NOW - 2 * HOUR;
      const homeA = join(dir, ".codex");
      const homeB = join(dir, "codex-b");
      const homeC = join(dir, "codex-c");
      await Promise.all([
        mkdir(homeA, { recursive: true, mode: 0o700 }),
        mkdir(homeB, { recursive: true, mode: 0o700 }),
        mkdir(homeC, { recursive: true, mode: 0o700 }),
      ]);
      await Promise.all([
        writeFile(join(homeA, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-a" } })),
        writeFile(join(homeB, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-b" } })),
        writeFile(join(homeC, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-c" } })),
      ]);
      let baseReports: NormalizedUsageReport[] = [
        { ...codexReport(99, 156, "codex"), accountLabel: "a@example.com", _accountId: "acct-a" } as NormalizedUsageReport,
        { ...codexReport(96, 156, "codex"), accountLabel: "b@example.com", _accountId: "acct-b", _providerInstanceIds: ["codex-b"] } as NormalizedUsageReport,
        { ...codexReport(97, 156, "codex"), accountLabel: "c@example.com", _accountId: "acct-c", _providerInstanceIds: ["codex-c"] } as NormalizedUsageReport,
      ];
      const meta = [
        { id: "codex", label: "Codex", baseFamily: "codex", isCustomProfile: false, enabled: true, billingMode: "subscription", authStatus: "authenticated", accountLabel: "a@example.com", isolatedHomePath: null },
        { id: "codex-b", label: "Codex B", baseFamily: "codex", extendsProvider: "codex", isCustomProfile: true, enabled: true, billingMode: "subscription", authStatus: "authenticated", accountLabel: "b@example.com", isolatedHomePath: homeB },
        { id: "codex-c", label: "Codex C", baseFamily: "codex", extendsProvider: "codex", isCustomProfile: true, enabled: true, billingMode: "subscription", authStatus: "authenticated", accountLabel: "c@example.com", isolatedHomePath: homeC },
      ] as never;
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => baseReports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta }),
      });
      const agent = {
        id: "ag-sr1",
        workspaceId: "ws-fg",
        provider: "codex",
        model: "gpt-6.3-astra",
        currentModeId: "auto",
        thinkingOptionId: "high",
        status: "idle",
        cwd: "/tmp/repo",
        title: "SR-1 test",
        archivedAt: null,
        background: false,
        internal: false,
        activeTurn: null,
        lastUserMessageAt: new Date(NOW - 120_000).toISOString(),
        options: {},
        metadata: { [SMART_ROUTER_NO_CREDITS_BURN_METADATA_KEY]: true },
        labels: {},
      };
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [
              { provider: "codex", label: "Codex", available: true, modes: [{ id: "auto", isUnattended: true }], models: [{ id: "gpt-6.3-astra" }] },
              { provider: "codex-b", label: "Codex B", available: true, modes: [{ id: "auto", isUnattended: true }], models: [{ id: "gpt-6.3-astra" }] },
              { provider: "codex-c", label: "Codex C", available: true, modes: [{ id: "auto", isUnattended: true }], models: [{ id: "gpt-6.3-astra" }] },
            ],
          }),
        },
        agents: {
          list: async () => ({ entries: [] }),
          ref: () => ({
            refresh: async () => ({ agent }),
            timeline: {
              refetch: async () => ({
                entries: [
                  {
                    turnId: "turn-1",
                    timestamp: new Date(NOW - 60_000).toISOString(),
                    item: { type: "user_message", text: "go" },
                  },
                ],
                gap: false,
                hasOlder: false,
              }),
            },
            setMetadata: async (patch: Record<string, unknown>) => {
              Object.assign(agent.metadata, patch);
            },
            setOptions: async (o: Record<string, unknown>) => {
              Object.assign(agent.options, o);
            },
          }),
        },
        workspaces: {
          ref: (id: string) => ({ refresh: async () => ({ id, background: id === "ws-bg" }) }),
        },
      };
      try {
        await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
        const acctB = cache.getStableAccountKey("codex-b")!;
        expect(acctB).toBeTruthy();
        cache.recordConfirmedRebound("codex-b", acctB, "weekly", declaredAtMs + 30 * 60_000);

        const cfg = parseSmartRouterConfig({
          policy: {
            codexFast: {
              earlyResetAt: new Date(NOW + 10 * HOUR).toISOString(),
              earlyResetDeclaredAt: new Date(declaredAtMs).toISOString(),
            },
          },
          routes: [
            {
              id: "bug",
              name: "Bug",
              strategy: "priority",
              candidates: [
                { provider: "codex", model: "gpt-6.3-astra", tier: "primary" },
                { provider: "codex-b", model: "gpt-6.3-astra", tier: "primary" },
                { provider: "codex-c", model: "gpt-6.3-astra", tier: "primary" },
              ],
            },
          ],
          recovery: { enabled: true, routeFailoverEnabled: true, routeFailoverMinWaitMinutes: 50 },
        });

        // 1) Direct reroute under strictNoCreditsBurn must skip post-rebound 96% codex-b and pick codex-c.
        const rerouted = await handleAgentCreateBefore(
          {
            request: {
              workspaceId: "ws-bg",
              metadata: { [SMART_ROUTER_NO_CREDITS_BURN_METADATA_KEY]: true },
              config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" },
            },
          },
          {
            paseo: fakePaseo as never,
            getConfig: () => cfg,
            usageCache: cache,
            decisionLog: new DecisionLogStore(join(dir, "decisions.json")),
            now: () => NOW,
          },
        );
        expect(rerouted?.config.provider).toBe("codex-c");

        // 2) Direct same-family failover must also rank non-rebounded expiring sibling ahead of post-rebound sibling.
        baseReports = [
          { ...codexReport(100, 156, "codex"), accountLabel: "a@example.com", _accountId: "acct-a" } as NormalizedUsageReport,
          { ...codexReport(40, 156, "codex"), accountLabel: "b@example.com", _accountId: "acct-b", _providerInstanceIds: ["codex-b"] } as NormalizedUsageReport,
          { ...codexReport(40, 156, "codex"), accountLabel: "c@example.com", _accountId: "acct-c", _providerInstanceIds: ["codex-c"] } as NormalizedUsageReport,
        ];
        await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
        agent.metadata = {};
        const switches: Array<{ provider: string }> = [];
        const coord = new AutoResumeCoordinator({ report: () => {}, clear: () => {} } as never, {
          indexPath: join(dir, "idx.json"),
          legacyIndexPath: join(dir, "legacy.json"),
          now: () => NOW,
          getConfig: () => cfg,
          usageCache: cache,
          decisionLog: new DecisionLogStore(join(dir, "decisions2.json")),
          switchProvider: async (p) => {
            switches.push({ provider: p.provider });
          },
          handoffToBot: async () => ({ botName: "Flow", botAgentId: "bot-1" }),
        });
        try {
          await coord.onTurnAfter(
            {
              agent: agent as never,
              turnId: "turn-1",
              outcome: { kind: "failed", error: { message: "You have reached your weekly usage limit", code: "rate_limit_exceeded" } },
            },
            fakePaseo as never,
          );
          expect(switches).toEqual([{ provider: "codex-c" }]);
        } finally {
          coord.dispose();
        }
      } finally {
        cache.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
