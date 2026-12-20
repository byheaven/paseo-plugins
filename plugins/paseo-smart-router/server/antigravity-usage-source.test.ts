import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import type { UsageAccount, UsageReport } from "@getpaseo/plugin/server/usage";
import { createSmartRouterServer } from "../index.server";
import { resolveSmartRoute } from "../shared/routing-engine";
import { parseSmartRouterConfig } from "../shared/settings";
import { hasConflictingUsageReports } from "../shared/usage-types";
import {
  ANTIGRAVITY_SIDEBAR_CACHE_TTL_MS,
  ANTIGRAVITY_SIDEBAR_USAGE_SOURCE_ID,
  createAntigravitySidebarUsageSource,
  readLocalAntigravitySidebarEligibility,
} from "./antigravity-usage-source";
import {
  antigravityReader,
  buildAgyProbeEnv,
  createAntigravityReader,
  ensureNoBrowserBinDir,
  parseAntigravityUsagePayload,
} from "./engine-profile-probes";
import { readHostProviderMetaResult } from "./provider-profile-store";
import { SmartRouterUsageCache, parseCliUsageJsonForTest } from "./usage-cache";

const BASE_NOW = Date.parse("2026-12-20T08:00:00.000Z");
const WEEKLY_RESET = "2026-12-27T00:30:07Z";
const FIVE_HOUR_RESET = "2026-12-20T12:00:00Z";
const SYNTHETIC_OFFICIAL_ACCOUNT_HASH =
  "0000000000000000000000000000000000000000000000000000000000000001";

function agyEnvelope(geminiWeeklyRemaining = 0.92, thirdPartyWeeklyRemaining = 0.58) {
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
              {
                id: "gemini-weekly",
                window: "weekly",
                remaining_fraction: geminiWeeklyRemaining,
                reset_time: WEEKLY_RESET,
              },
              {
                id: "gemini-5h",
                window: "5h",
                remaining_fraction: 0.85,
                reset_time: FIVE_HOUR_RESET,
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-weekly",
                window: "weekly",
                remaining_fraction: thirdPartyWeeklyRemaining,
                reset_time: WEEKLY_RESET,
              },
              {
                id: "3p-5h",
                window: "5h",
                remaining_fraction: 0.72,
                reset_time: FIVE_HOUR_RESET,
              },
            ],
          },
        ],
      },
    },
  };
}

function registryCacheKey(sourceId: string, account: UsageAccount): string {
  return `${sourceId}:${account.key}:${createHash("sha256")
    .update(JSON.stringify(account.input))
    .digest("hex")}`;
}

async function setupHarness(options?: {
  availableProviders?: string[];
  disabledProviders?: string[];
  configJson?: Record<string, unknown>;
  antigravityProviders?: () => string[];
  hasActiveAntigravityDemand?: () => boolean;
  ensureSettingsReady?: () => Promise<boolean>;
  isSettingsUsable?: () => boolean;
  omitPaseo?: boolean;
}) {
  const home = await mkdtemp(join(tmpdir(), "smart-router-agy-source-"));
  const paseoHome = join(home, ".paseo");
  await mkdir(paseoHome, { recursive: true });
  const configObj = options?.configJson ?? {
    agents: {
      providers: {
        antigravity: {
          enabled: true,
          command: ["agy", "--settings", '{"useG1Credits":false}', "acp", "--disable-telemetry"],
        },
      },
    },
  };
  const saveConfig = (next: Record<string, unknown>) =>
    writeFile(join(paseoHome, "config.json"), JSON.stringify(next, null, 2));
  await saveConfig(configObj);

  const state = {
    now: BASE_NOW,
    disabledFamilies: [] as Array<"better-paseo-antigravity">,
    availableProviders: options?.availableProviders ?? ["antigravity"],
    disabledProviders: new Set<string>(options?.disabledProviders ?? []),
    accountHash: "acct-hash-official-a",
    geminiRemaining: 0.92,
    thirdPartyRemaining: 0.58,
    failUsage: false,
    failIdentity: false,
    usageCalls: 0,
    identityCalls: 0,
    snapshotCalls: 0,
    hasActiveDemand: true,
    onUsage: async () => {},
  };

  const host = {
    providers: {
      snapshot: async () => {
        state.snapshotCalls += 1;
        return {
          providers: state.availableProviders.map((provider) => ({
            provider,
            available: !state.disabledProviders.has(provider),
            enabled: !state.disabledProviders.has(provider),
            models: [{ id: "gemini-4-neon" }, { id: "claude-opus-5-5" }],
          })),
        };
      },
    },
  };

  const cache = new SmartRouterUsageCache({
    statePath: join(home, "router-state.json"),
    homeOverride: home,
    now: () => state.now,
    getAntigravityProviders: options?.antigravityProviders ?? (() => (state.hasActiveDemand ? ["antigravity"] : [])),
    getDisabledFamilies: () => state.disabledFamilies,
    readDisabledProviders: async () => new Set(state.disabledProviders),
    readProviderMetaResult: async () =>
      readHostProviderMetaResult({ paseoHome, homeOverride: home }),
    probeUsage: async () => [],
    antigravity: {
      identity: async () => {
        state.identityCalls += 1;
        if (state.failIdentity) return null;
        return state.accountHash;
      },
      usage: async () => {
        state.usageCalls += 1;
        await state.onUsage();
        if (state.failUsage) throw new Error("offline");
        return parseAntigravityUsagePayload(
          agyEnvelope(state.geminiRemaining, state.thirdPartyRemaining),
        ).windows;
      },
    },
  });

  const source = createAntigravitySidebarUsageSource({
    usageCache: cache,
    getDisabledFamilies: () => state.disabledFamilies,
    getPaseo: () => (options?.omitPaseo ? null : (host as never)),
    ensureSettingsReady: options?.ensureSettingsReady,
    isSettingsUsable: options?.isSettingsUsable,
    hasActiveAntigravityDemand:
      options?.hasActiveAntigravityDemand ?? (() => state.hasActiveDemand),
    paseoHomeOverride: paseoHome,
  });

  const close = async () => {
    cache.dispose();
    await rm(home, { recursive: true, force: true });
  };

  return { home, paseoHome, saveConfig, state, host: host as never, cache, source, close };
}

describe("Antigravity automatic sidebar usage source", () => {
  test("reuses SmartRouterUsageCache 5m AntigravityUsage cache with zero extra agy CLI calls and exposes clear Gemini + Claude & GPT windows", async () => {
    const { cache, host, source, state, close } = await setupHarness();
    try {
      expect(source.id).toBe(ANTIGRAVITY_SIDEBAR_USAGE_SOURCE_ID);
      expect(source.refresh).toBe("automatic");
      expect(source.cacheTtlMs).toBe(ANTIGRAVITY_SIDEBAR_CACHE_TTL_MS);

      // Warm via AntigravityUsage directly (as startup/routing warmup does).
      await cache.scheduleAntigravityRefresh(host);
      expect(state.usageCalls).toBe(1);

      const accounts = await source.discover({ kind: "global" });
      expect(accounts).toHaveLength(1);
      expect(accounts[0]).toMatchObject({
        key: "official",
        provider: "antigravity",
        input: {
          kind: "official-antigravity",
          account: state.accountHash.slice(0, 16),
          observedAt: new Date(BASE_NOW).toISOString(),
        },
      });
      // Session scope never duplicates per-agent rows or misattributes custom ANTIGRAVITY_HOME sessions.
      expect(
        await source.discover({ kind: "session", provider: "antigravity", env: {} }),
      ).toEqual([]);

      const report1 = await source.fetch(accounts[0]!.input);
      const report2 = await source.fetch(accounts[0]!.input);
      expect(state.usageCalls).toBe(1);

      expect(report1.status).toBe("available");
      if (report1.status === "available") {
        expect(report1.observedAt).toBe(new Date(BASE_NOW).toISOString());
        expect(
          report1.windows.map((w) => ({
            id: w.id,
            label: w.label,
            shortLabel: w.shortLabel,
            summary: w.summary,
          })),
        ).toEqual([
          { id: "gemini-weekly", label: "Gemini · Weekly", shortLabel: "Gemini wk", summary: true },
          { id: "gemini-5h", label: "Gemini · 5h", shortLabel: "Gemini 5h", summary: undefined },
          {
            id: "3p-weekly",
            label: "Claude and GPT · Weekly",
            shortLabel: "Claude and GPT wk",
            summary: true,
          },
          {
            id: "3p-5h",
            label: "Claude and GPT · 5h",
            shortLabel: "Claude and GPT 5h",
            summary: undefined,
          },
        ]);
        expect(report1.windows[0]?.remainingPct).toBeCloseTo(92, 5);
        expect(report1.windows[2]?.remainingPct).toBeCloseTo(58, 5);
      }
      expect(report2).toEqual(report1);

      // Advance past 5m TTL: background renewal refreshes once and updates sidebar windows + input timestamp.
      state.now += 5 * 60_000 + 1_000;
      state.geminiRemaining = 0.74;
      await cache.scheduleAntigravityRefresh(host);
      expect(state.usageCalls).toBe(2);

      const refreshedAccounts = await source.discover({ kind: "global" });
      expect(refreshedAccounts[0]?.input).toMatchObject({
        kind: "official-antigravity",
        observedAt: new Date(state.now).toISOString(),
      });
      const refreshed = await source.fetch(refreshedAccounts[0]!.input);
      expect(state.usageCalls).toBe(2);
      expect(refreshed.status).toBe("available");
      if (refreshed.status === "available") {
        expect(refreshed.windows[0]?.remainingPct).toBeCloseTo(74, 5);
        expect(refreshed.observedAt).toBe(new Date(state.now).toISOString());
      }
    } finally {
      await close();
    }
  });

  test("never blocks global usage queries or routing decisions when an Antigravity CLI probe is slow", async () => {
    const { cache, host, source, state, close } = await setupHarness();
    let releaseSlowProbe: (() => void) | null = null;
    try {
      await cache.getHostProviders(host);
      state.onUsage = () =>
        new Promise<void>((resolve) => {
          releaseSlowProbe = resolve;
        });

      const slowRefresh = cache.scheduleAntigravityRefresh(host);
      // Let the slow probe enter `reader.usage()`.
      for (let i = 0; i < 20 && !releaseSlowProbe; i += 1) {
        await Bun.sleep(5);
      }
      expect(releaseSlowProbe).not.toBeNull();

      const started = performance.now();
      const [accounts, codexAndClaude] = await Promise.all([
        source.discover({ kind: "global" }).then(async (discovered) => {
          const report = discovered[0] ? await source.fetch(discovered[0].input) : null;
          return { discovered, report };
        }),
        Promise.resolve([
          {
            sourceId: "codex",
            status: "available" as const,
            planLabel: "Pro",
            observedAt: new Date(state.now).toISOString(),
            windows: [
              { id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: WEEKLY_RESET, durationSeconds: 604800 },
              { id: "five_hour", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: FIVE_HOUR_RESET, durationSeconds: 18000 },
            ],
            balances: [],
          },
          {
            sourceId: "claude",
            status: "available" as const,
            planLabel: "Max",
            observedAt: new Date(state.now).toISOString(),
            windows: [
              { id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: WEEKLY_RESET, durationSeconds: 604800 },
              { id: "five_hour", label: "5h", usedPct: 10, remainingPct: 90, resetsAt: FIVE_HOUR_RESET, durationSeconds: 18000 },
            ],
            balances: [],
          },
        ]),
      ]);
      const elapsedMs = performance.now() - started;

      // Sidebar discover + fetch must return immediately without awaiting the hung `agy` probe.
      expect(elapsedMs).toBeLessThan(150);
      expect(accounts.discovered).toHaveLength(1);
      expect(accounts.report?.status).toBe("error");
      if (accounts.report?.status === "error") {
        expect(accounts.report.retryAt).toBeUndefined();
      }

      // Routing resolves immediately to healthy Claude instead of timing out onto exhausted Codex.
      const cfg = parseSmartRouterConfig({
        routes: [
          {
            id: "work",
            name: "Work",
            strategy: "priority",
            candidates: [
              { provider: "codex", model: "gpt-6.3-astra", tier: "primary" },
              { provider: "claude", model: "claude-opus-5-5", tier: "primary" },
            ],
          },
        ],
      });
      const decision = resolveSmartRoute({
        route: cfg.routes[0]!,
        policy: cfg.policy,
        reports: codexAndClaude,
        nowMs: state.now,
      });
      expect(decision.ok).toBe(true);
      if (decision.ok) {
        expect(decision.winner.provider).toBe("claude");
      }

      releaseSlowProbe!();
      await slowRefresh;
    } finally {
      releaseSlowProbe?.();
      await close();
    }
  });

  test("triggers zero agy polls when no active Antigravity route is configured", async () => {
    const home = await mkdtemp(join(tmpdir(), "smart-router-zero-routes-"));
    const paseoHome = join(home, ".paseo");
    await mkdir(paseoHome, { recursive: true });
    await writeFile(
      join(paseoHome, "config.json"),
      JSON.stringify({ agents: { providers: { antigravity: { enabled: true } } } }),
    );
    const prevPaseoHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = paseoHome;

    let identityCalls = 0;
    let usageCalls = 0;
    const registered = new Map<string, { discover: (s: unknown) => Promise<unknown[]>; fetch: (i: unknown) => Promise<unknown> }>();
    const fakeServer = {
      registerSettings: () => ({
        read: async () => ({
          status: "ready",
          revision: "r1",
          values: parseSmartRouterConfig({ routes: [] }),
        }),
        subscribe: () => () => {},
      }),
      handle: () => () => {},
      registerProvider: () => () => {},
      registerUsageSource: (reg: { id: string; discover: (s: unknown) => Promise<unknown[]>; fetch: (i: unknown) => Promise<unknown> }) => {
        registered.set(reg.id, reg);
        return () => {};
      },
      registerWorktreeManager: () => () => {},
      registerTunnelProvider: () => () => {},
      addHook: () => () => {},
      on: () => () => {},
      before: () => () => {},
      notifications: { send: async () => ({ delivered: false }) },
    };

    const cleanup = createSmartRouterServer(fakeServer as never, {
      usageCacheDeps: {
        statePath: join(home, "router-state.json"),
        homeOverride: home,
        probeUsage: async () => [],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        antigravity: {
          identity: async () => {
            identityCalls += 1;
            return "acct-unused";
          },
          usage: async () => {
            usageCalls += 1;
            return parseAntigravityUsagePayload(agyEnvelope()).windows;
          },
        },
      },
    });
    try {
      const agySource = registered.get(ANTIGRAVITY_SIDEBAR_USAGE_SOURCE_ID);
      expect(agySource).toBeDefined();
      expect(await agySource!.discover({ kind: "global" })).toEqual([]);
      expect(await agySource!.discover({ kind: "global" })).toEqual([]);
      expect(identityCalls).toBe(0);
      expect(usageCalls).toBe(0);
    } finally {
      cleanup();
      if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseoHome;
      await rm(home, { recursive: true, force: true });
    }
  });

  test("excludes smart-router-antigravity from SmartRouterUsageCache so routing never sees hasConflictingUsageReports", async () => {
    const { cache, host, source, state, close } = await setupHarness();
    try {
      const cliJson = JSON.stringify([
        {
          id: `${ANTIGRAVITY_SIDEBAR_USAGE_SOURCE_ID}:official`,
          sourceId: ANTIGRAVITY_SIDEBAR_USAGE_SOURCE_ID,
          fetchedAt: new Date(BASE_NOW).toISOString(),
          successfulAt: new Date(BASE_NOW).toISOString(),
          report: {
            status: "available",
            observedAt: new Date(BASE_NOW).toISOString(),
            windows: [
              { id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 8, remainingPct: 92, resetsAt: WEEKLY_RESET, durationSeconds: 604800 },
              { id: "gemini-5h", label: "Gemini · 5h", usedPct: 15, remainingPct: 85, resetsAt: FIVE_HOUR_RESET, durationSeconds: 18000 },
            ],
          },
        },
        {
          id: `antigravity:${SYNTHETIC_OFFICIAL_ACCOUNT_HASH}`,
          sourceId: "antigravity",
          refresh: "manual",
          fetchedAt: new Date(BASE_NOW - 3_600_000).toISOString(),
          successfulAt: new Date(BASE_NOW - 3_600_000).toISOString(),
          report: {
            status: "available",
            windows: [
              { id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 50, remainingPct: 50, resetsAt: WEEKLY_RESET, durationSeconds: 604800 },
            ],
          },
        },
      ]);
      const parsedCli = parseCliUsageJsonForTest(cliJson);
      expect(parsedCli?.some((r) => r.sourceId === ANTIGRAVITY_SIDEBAR_USAGE_SOURCE_ID)).toBe(false);

      await cache.scheduleAntigravityRefresh(host);
      const agyReports = cache.peekReports().filter((r) => r.sourceId === "antigravity");
      expect(agyReports).toHaveLength(1);
      expect(hasConflictingUsageReports(agyReports)).toBe(false);

      const route = parseSmartRouterConfig({
        routes: [
          {
            id: "work",
            name: "Work",
            strategy: "priority",
            candidates: [{ provider: "antigravity", model: "gemini-4-neon", tier: "primary" }],
          },
        ],
      });
      const decision = resolveSmartRoute({
        route: route.routes[0]!,
        policy: route.policy,
        reports: cache.peekReports(),
        nowMs: state.now,
      });
      expect(decision.ok).toBe(true);
      if (decision.ok) {
        expect(decision.winner.provider).toBe("antigravity");
      }

      const [account] = await source.discover({ kind: "global" });
      expect(account).toBeDefined();
      const card = await source.fetch(account!.input);
      expect(card.status).toBe("available");
    } finally {
      await close();
    }
  });

  test("fails closed on cold start before settings/host snapshot settle, honors disabled policies, and recovers from stale unavailable host snapshots", async () => {
    // 1. Cold start with unloaded host snapshot and no Paseo handle fails closed.
    const cold = await setupHarness({ omitPaseo: true });
    try {
      expect(await cold.source.discover({ kind: "global" })).toEqual([]);
      expect(cold.state.usageCalls).toBe(0);
    } finally {
      await cold.close();
    }

    // 2. Cold start waits for delayed settings read so `disabledFamilies` is enforced before first discovery.
    let resolveSettings: ((ok: boolean) => void) | null = null;
    const delayed = await setupHarness({
      ensureSettingsReady: () =>
        new Promise<boolean>((resolve) => {
          resolveSettings = resolve;
        }),
    });
    try {
      const pendingDiscover = delayed.source.discover({ kind: "global" });
      await Bun.sleep(10);
      delayed.state.disabledFamilies = ["better-paseo-antigravity"];
      resolveSettings!(true);
      expect(await pendingDiscover).toEqual([]);
      expect(delayed.state.usageCalls).toBe(0);
    } finally {
      await delayed.close();
    }

    // 3. Toggle disabled policies and recover after an initially unavailable host snapshot goes stale.
    const { cache, host, saveConfig, source, state, close } = await setupHarness({
      availableProviders: [],
    });
    try {
      // Initial host snapshot has antigravity unavailable -> hidden.
      expect(await source.discover({ kind: "global" })).toEqual([]);
      expect(state.snapshotCalls).toBe(1);

      // Antigravity becomes available and stale degraded TTL (5s) + 18m elapse -> recovers automatically.
      state.availableProviders = ["antigravity"];
      state.now += 18 * 60_000;
      const recovered = await source.discover({ kind: "global" });
      expect(recovered).toHaveLength(1);
      expect(state.snapshotCalls).toBe(2);

      // Legacy `better-paseo-antigravity` enabled in config.json -> hides immediately even before snapshot refresh.
      await saveConfig({
        plugins: { "better-paseo-antigravity": { enabled: true } },
        agents: { providers: { antigravity: { enabled: true } } },
      });
      expect(await source.discover({ kind: "global" })).toEqual([]);
      const disabledFetch = await source.fetch(recovered[0]!.input);
      expect(disabledFetch.status).toBe("unavailable");

      // Restore config, disable via host snapshot, then enable legacy in host snapshot.
      await saveConfig({
        agents: {
          providers: {
            antigravity: {
              enabled: true,
              command: ["agy", "--settings", '{"useG1Credits":false}', "acp", "--disable-telemetry"],
            },
          },
        },
      });
      state.disabledProviders.add("antigravity");
      await cache.getHostProviders(host, { forceRefresh: true });
      expect(await source.discover({ kind: "global" })).toEqual([]);
      state.disabledProviders.delete("antigravity");

      state.availableProviders = ["antigravity", "better-paseo-antigravity"];
      await cache.getHostProviders(host, { forceRefresh: true });
      expect(await source.discover({ kind: "global" })).toEqual([]);
    } finally {
      await close();
    }
  });

  test("handles cold-start loading providers via bounded direct snapshot without poisoning discovery or leaking legacy duplicates", async () => {
    const home = await mkdtemp(join(tmpdir(), "smart-router-cold-loading-"));
    const paseoHome = join(home, ".paseo");
    await mkdir(paseoHome, { recursive: true });
    await writeFile(
      join(paseoHome, "config.json"),
      JSON.stringify({ agents: { providers: { antigravity: { enabled: true } } } }),
    );
    let releaseWaitForReady: (() => void) | null = null;
    let snapshotEntries: Array<{ provider: string; enabled?: boolean; available?: boolean; status?: string }> = [
      { provider: "antigravity", enabled: true, status: "loading" },
      { provider: "copilot", enabled: true, status: "loading" },
    ];
    let activeDemand = true;

    const slowHost = {
      providers: {
        snapshot: async () => ({ providers: snapshotEntries }),
        waitForReady: () =>
          new Promise<void>((resolve) => {
            releaseWaitForReady = resolve;
          }),
      },
    };
    const cache = new SmartRouterUsageCache({
      statePath: join(home, "router-state.json"),
      homeOverride: home,
      getAntigravityProviders: () => (activeDemand ? ["antigravity"] : []),
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      probeUsage: async () => [],
    });
    const source = createAntigravitySidebarUsageSource({
      usageCache: cache,
      getDisabledFamilies: () => [],
      getPaseo: () => slowHost as never,
      hasActiveAntigravityDemand: () => activeDemand,
      paseoHomeOverride: paseoHome,
    });

    try {
      // Active route + official antigravity loading while waitForReady is slow -> discovers cleanly.
      const discovered = await source.discover({ kind: "global" });
      expect(discovered).toHaveLength(1);

      // Zero active routes + official loading -> still hidden.
      activeDemand = false;
      expect(await source.discover({ kind: "global" })).toEqual([]);
      activeDemand = true;

      // Legacy better-paseo-antigravity loading -> fails closed (hidden).
      snapshotEntries = [
        { provider: "antigravity", enabled: true, status: "loading" },
        { provider: "better-paseo-antigravity", enabled: true, status: "loading" },
      ];
      expect(await source.discover({ kind: "global" })).toEqual([]);
    } finally {
      releaseWaitForReady?.();
      cache.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  test("isolates cache identity across account switches so Paseo's registry never retains a previous account's quota", async () => {
    const { cache, host, source, state, close } = await setupHarness();
    try {
      // Step 1: Account A succeeds at 69% remaining.
      state.accountHash = "acct-hash-account-A-111111111111";
      state.geminiRemaining = 0.69;
      await cache.scheduleAntigravityRefresh(host);

      const [acctA] = await source.discover({ kind: "global" });
      expect(acctA).toBeDefined();
      const keyA = registryCacheKey(source.id, acctA!);
      const reportA = await source.fetch(acctA!.input);
      expect(reportA.status).toBe("available");
      if (reportA.status === "available") {
        expect(reportA.windows[0]?.remainingPct).toBeCloseTo(69, 5);
      }

      // Simulate Paseo UsageSourceRegistry retaining `successful` per cacheKey until cacheKey changes.
      const simulatedRegistrySuccessful = new Map<string, UsageReport>([[keyA, reportA]]);

      // Step 2: Switch to Account B, and B's first probe fails.
      state.accountHash = "acct-hash-account-B-222222222222";
      state.failUsage = true;
      state.now += 5 * 60_000 + 1_000;
      await cache.scheduleAntigravityRefresh(host);

      // Even if Paseo calls fetch() with Account A's cached input before discovery TTL expires,
      // fetch() returns an error WITHOUT `retryAt` so Paseo's 30-minute transient grace never
      // serves Account A's 69% as live available quota.
      const midWindowErr = await source.fetch(acctA!.input);
      expect(midWindowErr.status).toBe("error");
      if (midWindowErr.status === "error") {
        expect(midWindowErr.retryAt).toBeUndefined();
      }

      // On next discovery, input changes to `account: "unverified"` -> cacheKey changes ->
      // Paseo's `mergeKnown()` immediately purges Account A from `successful`!
      const [acctUnverified] = await source.discover({ kind: "global" });
      expect(acctUnverified).toBeDefined();
      const keyUnverified = registryCacheKey(source.id, acctUnverified!);
      expect(keyUnverified).not.toBe(keyA);
      // Registry prunes any cacheKey no longer in active discovery.
      for (const k of simulatedRegistrySuccessful.keys()) {
        if (k !== keyUnverified) simulatedRegistrySuccessful.delete(k);
      }
      expect(simulatedRegistrySuccessful.size).toBe(0);

      const errAfterSwitch = await source.fetch(acctUnverified!.input);
      expect(errAfterSwitch.status).toBe("error");
      if (errAfterSwitch.status === "error") {
        expect(errAfterSwitch.retryAt).toBeUndefined();
      }

      // Step 3: Account B re-authenticates and succeeds at 21% remaining.
      state.failUsage = false;
      state.geminiRemaining = 0.21;
      state.now += 61_000;
      await cache.scheduleAntigravityRefresh(host);

      // Even before discovery cache expires, fetch() immediately returns Account B's verified 21%.
      const immediateB = await source.fetch(acctUnverified!.input);
      expect(immediateB.status).toBe("available");
      if (immediateB.status === "available") {
        expect(immediateB.windows[0]?.remainingPct).toBeCloseTo(21, 5);
      }

      // Next discovery moves to Account B's distinct cache key.
      const [acctB] = await source.discover({ kind: "global" });
      expect(acctB).toBeDefined();
      const keyB = registryCacheKey(source.id, acctB!);
      expect(keyB).not.toBe(keyA);
      expect(keyB).not.toBe(keyUnverified);
      const reportB = await source.fetch(acctB!.input);
      expect(reportB.status).toBe("available");
      if (reportB.status === "available") {
        expect(reportB.windows[0]?.remainingPct).toBeCloseTo(21, 5);
      }
    } finally {
      await close();
    }
  });

  test("readLocalAntigravitySidebarEligibility parses missing, enabled, disabled, legacy plugin, null-field, and corrupt config.json safely", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agy-sidebar-cfg-"));
    try {
      expect(await readLocalAntigravitySidebarEligibility(dir)).toBe("enabled");
      await writeFile(
        join(dir, "config.json"),
        JSON.stringify({ agents: { providers: { antigravity: { enabled: false } } } }),
      );
      expect(await readLocalAntigravitySidebarEligibility(dir)).toBe("disabled");
      await writeFile(
        join(dir, "config.json"),
        JSON.stringify({ daemon: { usage: { enabled: false } } }),
      );
      expect(await readLocalAntigravitySidebarEligibility(dir)).toBe("disabled");
      await writeFile(join(dir, "config.json"), JSON.stringify({ pluginsEnabled: false }));
      expect(await readLocalAntigravitySidebarEligibility(dir)).toBe("disabled");
      await writeFile(
        join(dir, "config.json"),
        JSON.stringify({ plugins: { "better-paseo-antigravity": { enabled: true } } }),
      );
      expect(await readLocalAntigravitySidebarEligibility(dir)).toBe("disabled");
      await writeFile(
        join(dir, "config.json"),
        JSON.stringify({ plugins: { "better-paseo-antigravity": { enabled: false } } }),
      );
      expect(await readLocalAntigravitySidebarEligibility(dir)).toBe("enabled");
      await writeFile(
        join(dir, "config.json"),
        JSON.stringify({ daemon: { usage: null }, agents: { providers: { codex: null, antigravity: {} } } }),
      );
      expect(await readLocalAntigravitySidebarEligibility(dir)).toBe("enabled");
      await writeFile(join(dir, "config.json"), "{broken json");
      expect(await readLocalAntigravitySidebarEligibility(dir)).toBe("unreadable");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Background Antigravity probe fail-closed no-browser guardrail", () => {
  test("executes adversarial fake agy and blocks both open and xdg-open with exit 126 via private no-browser PATH shim", async () => {
    if (process.platform === "win32") return;

    const base = await mkdtemp(join(tmpdir(), "agy-nobrowser-guard-"));
    const prevPaseoHome = process.env.PASEO_HOME;
    const prevPath = process.env.PATH;
    const fakeHome = join(base, "home");
    const spyBin = join(base, "spy-bin");
    const openLog = join(base, "open-invoked.log");
    const agySentinel = join(base, "agy-ran.log");
    await mkdir(fakeHome, { recursive: true });
    await mkdir(spyBin, { recursive: true });

    // Spy `open` and `xdg-open` in inherited PATH to detect any leak past the guardrail.
    for (const cmd of ["open", "xdg-open"]) {
      const p = join(spyBin, cmd);
      await writeFile(p, `#!/bin/sh\necho "${cmd}:$@" >> ${JSON.stringify(openLog)}\nexit 0\n`, "utf8");
      await chmod(p, 0o755);
    }

    // Adversarial fake `agy` invoked directly via `createAntigravityReader(fakeAgy)` so an
    // installed `agy` on the host can never shadow it, while `open` and `xdg-open` still resolve
    // through `buildAgyProbeEnv`'s real PATH.
    const fakeAgy = join(base, "fake-agy");
    await writeFile(
      fakeAgy,
      [
        "#!/bin/sh",
        'open "https://antigravity.google/oauth-callback?test=1"',
        "rc_open=$?",
        'xdg-open "https://antigravity.google/oauth-callback?test=2"',
        "rc_xdg=$?",
        `echo "RAN:$1:open=$rc_open:xdg=$rc_xdg" >> ${JSON.stringify(agySentinel)}`,
        "exit 1",
        "",
      ].join("\n"),
      "utf8",
    );
    await chmod(fakeAgy, 0o755);

    process.env.PASEO_HOME = join(base, "paseo-home");
    process.env.PATH = `${spyBin}:/usr/bin:/bin`;
    try {
      const shimDir = await ensureNoBrowserBinDir();
      expect(shimDir).toBeTruthy();
      const st = await lstat(shimDir!);
      expect(st.isDirectory()).toBe(true);
      expect(st.mode & 0o777).toBe(0o700);
      for (const name of ["open", "xdg-open"]) {
        const shimStat = await lstat(join(shimDir!, name));
        expect(shimStat.isFile()).toBe(true);
        expect(shimStat.mode & 0o777).toBe(0o700);
      }

      const env = await buildAgyProbeEnv(fakeHome, true);
      expect(env.PATH?.startsWith(`${shimDir}${delimiter}`)).toBe(true);
      expect(env.BROWSER).toBe("");
      expect(env.NO_BROWSER).toBe("1");

      const reader = createAntigravityReader(fakeAgy);
      await expect(reader.identity(fakeHome, true)).rejects.toThrow();
      await expect(reader.usage(fakeHome, true)).rejects.toThrow();

      // Prove our adversarial fake `agy` ACTUALLY executed and both `open` and `xdg-open`
      // returned 126 from the guardrail shims without ever reaching the spy binaries.
      const sentinelLines = (await readFile(agySentinel, "utf8")).trim().split("\n");
      expect(sentinelLines).toHaveLength(2);
      expect(sentinelLines[0]).toBe("RAN:login:open=126:xdg=126");
      expect(sentinelLines[1]).toBe("RAN:--settings:open=126:xdg=126");

      const leaked = await readFile(openLog, "utf8").catch(() => "");
      expect(leaked).toBe("");
    } finally {
      if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseoHome;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      await rm(base, { recursive: true, force: true });
    }
  });

  test("fails closed before spawning agy when no-browser-bin is a symlink, contains PATH delimiter, has an unsafe shim, or cannot be created", async () => {
    if (process.platform === "win32") return;

    const base = await mkdtemp(join(tmpdir(), "agy-nobrowser-failclosed-"));
    const prevPaseoHome = process.env.PASEO_HOME;
    const prevPath = process.env.PATH;
    const fakeHome = join(base, "home");
    const agySentinel = join(base, "agy-should-not-run.log");
    await mkdir(fakeHome, { recursive: true });
    const fakeAgy = join(base, "fake-agy");
    await writeFile(
      fakeAgy,
      `#!/bin/sh\necho "SPAWNED:$@" >> ${JSON.stringify(agySentinel)}\nexit 0\n`,
      "utf8",
    );
    await chmod(fakeAgy, 0o755);
    const reader = createAntigravityReader(fakeAgy);

    process.env.PATH = "/usr/bin:/bin";
    const lockedParents: string[] = [];

    try {
      // Case 1: symlinked no-browser-bin -> throws and NEVER spawns agy.
      const paseoSymlink = join(base, "paseo-symlink");
      const pluginData = join(paseoSymlink, "plugin-data", "paseo-smart-router");
      const decoyTarget = join(base, "decoy");
      await mkdir(pluginData, { recursive: true });
      await mkdir(decoyTarget, { recursive: true });
      await symlink(decoyTarget, join(pluginData, "no-browser-bin"));
      process.env.PASEO_HOME = paseoSymlink;

      await expect(ensureNoBrowserBinDir()).rejects.toThrow();
      await expect(reader.identity(fakeHome, true)).rejects.toThrow();
      await expect(reader.usage(fakeHome, true)).rejects.toThrow();
      expect(await lstat(join(decoyTarget, "open")).catch(() => null)).toBeNull();

      // Case 2: PASEO_HOME contains PATH delimiter (`:`) -> throws and NEVER spawns agy.
      const paseoWithDelimiter = join(base, `paseo${delimiter}bad`);
      process.env.PASEO_HOME = paseoWithDelimiter;
      await expect(ensureNoBrowserBinDir()).rejects.toThrow(/delimiter/i);
      await expect(reader.identity(fakeHome, true)).rejects.toThrow();
      await expect(reader.usage(fakeHome, true)).rejects.toThrow();

      // Case 3: Existing 0500 no-browser-bin is hardened to exact 0700 (never left at 0500),
      // while a symlinked `open` shim inside it fails closed before spawning agy.
      const paseoMode = join(base, "paseo-mode");
      const modeShimDir = join(paseoMode, "plugin-data", "paseo-smart-router", "no-browser-bin");
      await mkdir(modeShimDir, { recursive: true, mode: 0o700 });
      await chmod(modeShimDir, 0o500);
      process.env.PASEO_HOME = paseoMode;
      const repairedDir = await ensureNoBrowserBinDir();
      expect(repairedDir).toBe(modeShimDir);
      expect((await lstat(modeShimDir)).mode & 0o777).toBe(0o700);

      await rm(join(modeShimDir, "open"));
      await symlink("/usr/bin/open", join(modeShimDir, "open"));
      await expect(ensureNoBrowserBinDir()).rejects.toThrow();
      await expect(reader.identity(fakeHome, true)).rejects.toThrow();
      await expect(reader.usage(fakeHome, true)).rejects.toThrow();

      // Case 4: Unwritable parent directory (0500) preventing creation -> fails closed before spawning agy.
      if (typeof process.getuid === "function" && process.getuid() !== 0) {
        const paseoLocked = join(base, "paseo-locked");
        await mkdir(paseoLocked, { recursive: true });
        await chmod(paseoLocked, 0o500);
        lockedParents.push(paseoLocked);
        process.env.PASEO_HOME = paseoLocked;
        await expect(ensureNoBrowserBinDir()).rejects.toThrow();
        await expect(reader.identity(fakeHome, true)).rejects.toThrow();
        await expect(reader.usage(fakeHome, true)).rejects.toThrow();
      }

      // Assert zero `agy` spawns occurred across every fail-closed case.
      expect(await readFile(agySentinel, "utf8").catch(() => "")).toBe("");
    } finally {
      for (const dir of lockedParents) {
        await chmod(dir, 0o700).catch(() => {});
      }
      if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseoHome;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      await rm(base, { recursive: true, force: true });
    }
  });

  test("real agy CLI invoked in an unauthenticated isolated HOME fails auth cleanly with zero browser launches", async () => {
    if (process.platform === "win32") return;
    const whichAgy = await execCommand("sh", ["-c", "command -v agy"], { timeout: 3_000 }).catch(
      () => null,
    );
    const agyBinary = whichAgy?.stdout.trim();
    if (!agyBinary) return;

    const base = await mkdtemp(join(tmpdir(), "agy-real-nobrowser-"));
    const prevHome = process.env.HOME;
    const prevPaseoHome = process.env.PASEO_HOME;
    const prevPath = process.env.PATH;
    const fakeHome = join(base, "empty-home");
    const spyBin = join(base, "spy-bin");
    const openLog = join(base, "open-invoked.log");
    await mkdir(fakeHome, { recursive: true });
    await mkdir(spyBin, { recursive: true });
    for (const cmd of ["open", "xdg-open"]) {
      const p = join(spyBin, cmd);
      await writeFile(p, `#!/bin/sh\necho "${cmd}:$@" >> ${JSON.stringify(openLog)}\nexit 0\n`, "utf8");
      await chmod(p, 0o755);
    }

    const agyDir = join(agyBinary, "..");
    process.env.HOME = fakeHome;
    process.env.PASEO_HOME = join(base, "paseo-home");
    process.env.PATH = `${spyBin}:${agyDir}:/usr/bin:/bin`;
    try {
      // Verify `agy login --status` actually ran and reported unauthenticated (not ENOENT/EACCES).
      const probeEnv = await buildAgyProbeEnv(fakeHome, true);
      const loginProbe = await execCommand("agy", ["login", "--status"], {
        cwd: fakeHome,
        env: probeEnv,
        timeout: 5_000,
      }).catch((err: unknown) => err as { stdout?: string; stderr?: string; message?: string });
      const loginOut = `${loginProbe?.stdout ?? ""}\n${loginProbe?.stderr ?? ""}\n${(loginProbe as Error)?.message ?? ""}`;
      expect(loginOut).toMatch(/not signed in|sign in|login|unauthenticated/i);

      const id = await antigravityReader.identity(fakeHome, true).catch(() => null);
      expect(id).toBeNull();

      let usageErrorText = "";
      try {
        await antigravityReader.usage(fakeHome, true);
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        usageErrorText = `${e?.stdout ?? ""}\n${e?.stderr ?? ""}\n${e?.message ?? ""}`;
      }
      expect(usageErrorText.length).toBeGreaterThan(0);
      expect(usageErrorText).not.toMatch(/ENOENT|ERR_ACCESS_DENIED|No-browser guardrail/i);

      const leaked = await readFile(openLog, "utf8").catch(() => "");
      expect(leaked).toBe("");
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseoHome;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      await rm(base, { recursive: true, force: true });
    }
  }, 15_000);
});
