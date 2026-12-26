import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ultraMonthlyWindow } from "../shared/omp-quota";
import { canonicalizeWindowEvidence } from "../shared/quota-rebound";
import { resolveSmartRoute } from "../shared/routing-engine";
import { parseSmartRouterConfig } from "../shared/settings";
import { AUTO_RESUME_METADATA_KEY } from "../shared/route-metadata";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { createSmartRouterUsageSource } from "./usage-source";
import { ClusterHealthCollector } from "./cluster-health";
import { AutoResumeCoordinator } from "./auto-resume";
import { CooldownStore } from "./cooldown-store";
import { parseOmpUsage, supplementOmpUsage } from "./omp-quota";
import { PiFallbackCoordinator } from "./pi-fallback";
import { SmartRouterUsageCache, parseCliUsageJsonForTest } from "./usage-cache";

const now = Date.parse("2026-10-20T12:00:00Z");
const resetsAt = "2026-11-01T08:00:00.000Z";
const source = { provider: "omp", model: "google-ai-ultra/gemini-4-neon" };
const target = { provider: "better-paseo-antigravity", model: "gemini-4-neon" };
const monthly = "You've reached your monthly Google AI Ultra allowance in third-party apps.";
const config = parseSmartRouterConfig({
  routes: ["general", "feature"].map((id) => ({
    id, name: id, strategy: "priority", candidates: [
      { ...source, tier: "primary" },
      ...(id === "feature" ? [{ provider: "claude", model: "claude-opus", tier: "primary" }] : []),
      { ...target, tier: "secondary" },
    ],
  })),
});
const agy: NormalizedUsageReport = {
  sourceId: target.provider, status: "available", planLabel: null, balances: [], observedAt: new Date(now).toISOString(),
  windows: [{ id: "gemini-weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt }],
};
function sample(usedPct = 99.4, provider = "google-ai-ultra") {
  return parseCliUsageJsonForTest(JSON.stringify([{
    id: "omp:" + provider + ".account", sourceId: "omp",
    report: { status: "available", windows: [{ id: "monthly", label: "Monthly", usedPct, resetsAt }] },
  }]))![0]!;
}

async function withCooldowns(work: (store: CooldownStore, dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "ultra-quota-"));
  const store = new CooldownStore(join(dir, "cooldowns.json"));
  try {
    await work(store, dir);
  } finally {
    store.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}

describe("OMP Google Ultra monthly budget", () => {
  test("a partial refresh and process reload cannot reopen either route until reset", async () => {
    await withCooldowns(async (store, dir) => {
      let reports = [sample(), agy];
      const cache = new SmartRouterUsageCache({
        cooldownStore: store, now: () => now, statePath: join(dir, "state.json"),
        probeUsage: async () => reports, readProviderMeta: async () => [],
        probeExtendedProfiles: async () => [],
      });
      await store.setCooldown({ provider: "claude", nowMs: now, untilMs: now + 3600000, reason: "5h" });
      await cache.refreshUsage(null);
      reports = [agy];
      await cache.refreshUsage(null, { forceRefresh: true });
      cache.dispose();
      const cold = new CooldownStore(join(dir, "cooldowns.json"));
      const cooldowns = await cold.listActive(now);
      cold.dispose();
      for (const route of config.routes) {
        const result = resolveSmartRoute({ route, reports, policy: config.policy, cooldowns, nowMs: now });
        expect(result.ok && result.winner.provider).toBe(target.provider);
      }
      expect(cooldowns.find(c => c.provider === "omp")?.untilIso).toBe(resetsAt);
      expect(resolveSmartRoute({
        route: config.routes[0]!, reports, policy: config.policy, cooldowns, nowMs: Date.parse(resetsAt),
      })).toMatchObject({ winner: { provider: "omp" } });
    });
  });

  test("default 98% and custom policy.weeklyCutoffPct enforce hard monthly boundaries", () => {
    const route = config.routes[0]!;
    const resolve = (
      reports: NormalizedUsageReport[],
      model = source.model,
      weeklyCutoffPct?: number,
    ) =>
      resolveSmartRoute({
        route: { ...route, candidates: [{ ...route.candidates[0]!, model }] },
        reports,
        policy: weeklyCutoffPct === undefined
          ? config.policy
          : { ...config.policy, weeklyCutoffPct },
        nowMs: now,
      });

    // Default 98%: 97.9% passes, 98% blocks even with fail-open and no alternatives
    expect(config.policy.weeklyCutoffPct).toBe(98);
    expect(resolve([sample(97.9)]).ok).toBe(true);
    const blockedDefault = resolve([sample(98)]);
    expect(blockedDefault.ok).toBe(false);
    expect(blockedDefault.evaluations[0]?.quotaSummary).toBe("月度额度 ≥ 98%");

    // Dynamic custom policy cutoffs (90% and 99%)
    expect(resolve([sample(89.9)], source.model, 90).ok).toBe(true);
    const blocked90 = resolve([sample(90)], source.model, 90);
    expect(blocked90.ok).toBe(false);
    expect(blocked90.evaluations[0]?.quotaSummary).toBe("月度额度 ≥ 90%");
    expect(resolve([sample(98.5)], source.model, 99).ok).toBe(true);
    const blocked99 = resolve([sample(99)], source.model, 99);
    expect(blocked99.ok).toBe(false);
    expect(blocked99.evaluations[0]?.quotaSummary).toBe("月度额度 ≥ 99%");

    // 30-day durationSeconds on Ultra monthly report must not be misclassified as a Free plan,
    // while non-Ultra OMP 30-day windows (`ompGoogleUltra: false`) still stay protected.
    const withDuration = sample(94.9);
    withDuration.windows[0] = { ...withDuration.windows[0]!, durationSeconds: 2_592_000 };
    expect(resolve([withDuration]).ok).toBe(true);
    const nonUltra30d: NormalizedUsageReport = {
      sourceId: "omp",
      ompGoogleUltra: false,
      status: "available",
      planLabel: null,
      balances: [],
      windows: [{ id: "monthly", label: "Monthly", usedPct: 10, remainingPct: 90, resetsAt, durationSeconds: 2_592_000 }],
    };
    expect(resolve([nonUltra30d], "other/model").ok).toBe(false);

    expect(resolve([]).ok).toBe(true);
    expect(resolve([sample(99, "another-account")]).ok).toBe(true);
    expect(resolve([sample()], "deepseek/deepseek-flash").ok).toBe(true);
  });

  test("threshold-triggered OMP cooldown clears when cutoff rises, while explicit rejection stays sticky", async () => {
    await withCooldowns(async (store) => {
      // Threshold cooldown at 96% under 95% cutoff
      await store.observeOmpQuota([sample(96)], now, false, 95);
      expect(store.peekActive(now)).toMatchObject([
        { provider: "omp", scope: "google-ai-ultra", trigger: "threshold", observedUsedPct: 96 },
      ]);

      // Raising cutoff to 98% clears the threshold-only cooldown
      await store.reconcileOmpThresholdCooldown(98, now);
      expect(store.peekActive(now)).toEqual([]);

      // Re-record threshold cooldown, then upgrade via explicit monthly rejection on same reset
      await store.observeOmpQuota([sample(96)], now, false, 95);
      await store.observeOmpQuota([sample(96)], now, true, 95);
      expect(store.peekActive(now)).toMatchObject([
        { provider: "omp", scope: "google-ai-ultra", trigger: "explicit_error" },
      ]);

      // Raising cutoff or receiving a lower reading must NEVER clear explicit rejection
      await store.reconcileOmpThresholdCooldown(98, now);
      // Concurrent explicit rejection vs threshold updates must keep explicit_error sticky
      await store.clearCooldown("omp", now, "google-ai-ultra");
      await Promise.all([
        store.observeOmpQuota([sample(96)], now, true, 95),
        store.observeOmpQuota([sample(96)], now, false, 95),
        store.observeOmpQuota([sample(10)], now, false, 98),
      ]);
      await store.reconcileOmpThresholdCooldown(98, now);
      expect(store.peekActive(now)).toMatchObject([
        { provider: "omp", scope: "google-ai-ultra", trigger: "explicit_error" },
      ]);
    });
  });

  test("AutoResume on OMP Ultra monthly exhaustion keeps cooldown Ultra-scoped so other OMP models stay usable", async () => {
    await withCooldowns(async (store, dir) => {
      const waitOnlyConfig = parseSmartRouterConfig({
        routes: [{
          id: "design", name: "Design", strategy: "priority",
          failoverPolicy: { mode: "wait_only" },
          candidates: [
            { ...source, tier: "primary" },
            { ...target, tier: "secondary" },
          ],
        }],
      });
      const agent = {
        ...source, id: "agent-monthly-scope", currentModeId: "full", thinkingOptionId: "xhigh",
        status: "idle", workspaceId: "ws", labels: {},
        metadata: { "smart-router.route": { routeId: "design", routeName: "Design", provider: source.provider, model: source.model, tier: "primary", reason: "primary_order", decidedAt: new Date(now - 5_000).toISOString() } } as Record<string, unknown>,
        lastUserMessageAt: new Date(now - 1000).toISOString(),
      };
      const handle = {
        refresh: async () => ({ agent: { ...agent } }),
        timeline: { refetch: async () => ({ entries: [{ turnId: "t1", item: { type: "user_message", text: "go" } }] }) },
        setMetadata: async (patch: object) => Object.assign(agent.metadata, patch),
      };
      const paseo = {
        providers: { snapshot: async () => ({ entries: [] }) },
        agents: { ref: () => handle, list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
        workspaces: { ref: () => ({ refresh: async () => ({ background: false }) }) },
      } as never;
      const ar = new AutoResumeCoordinator({ reportFailure: async () => {} }, {
        now: () => now,
        getConfig: () => waitOnlyConfig,
        cooldownStore: store,
        probeUsage: async () => [sample(98)],
        indexPath: join(dir, "index"),
        legacyIndexPath: join(dir, "legacy"),
      });
      try {
        await ar.onTurnAfter({ agent, turnId: "t1", outcome: { kind: "failed", error: { message: monthly } } } as never, paseo);
        const active = store.peekActive(now);
        expect(active).toMatchObject([{ provider: "omp", scope: "google-ai-ultra", trigger: "explicit_error" }]);
        expect(active.some((c) => c.provider === "omp" && !c.scope)).toBe(false);
      } finally {
        ar.dispose();
      }
    });
  });

  test("only a valid, current Google monthly limit is accepted from the native usage fallback", () => {
    const probe = (provider: string, reset: number, amount: object = { unit: "percent", used: 99.4 }) => parseOmpUsage(JSON.stringify({
      reports: [{ provider, fetchedAt: now, limits: [{
        id: "monthly", window: { id: "monthly", resetsAt: reset },
        amount,
      }] }],
    }), now);
    expect(probe("google-ai-ultra", Date.parse(resetsAt))?.windows[0]).toMatchObject({ usedPct: 99.4, resetsAt });
    for (const amount of [{ usedFraction: 0.994 }, { used: 994, limit: 1000 }]) {
      expect(probe("google-ai-ultra", Date.parse(resetsAt), amount)?.windows[0]?.usedPct).toBeCloseTo(99.4);
    }
    expect(probe("other", Date.parse(resetsAt))).toBeNull();
    expect(probe("google-ai-ultra", now)).toBeNull();
    expect(parseOmpUsage("offline", now)).toBeNull();
  });
});

for (const scenario of ["child", "warm-child", "rejected", "98%", "offline", "newer-turn"]) {
  test("monthly recovery owns the stop before switching: " + scenario, async () => {
    await withCooldowns(async (store, dir) => {
      const agent = {
        ...source, id: "agent", currentModeId: "full", thinkingOptionId: "xhigh",
        status: "idle", metadata: {} as Record<string, unknown>, workspaceId: "ws",
        labels: scenario.endsWith("child") ? { "paseo.parent-agent-id": "parent" } : {},
        lastUserMessageAt: new Date(now - 1000).toISOString(),
      };
      const handle = {
        refresh: async () => ({ agent: { ...agent } }),
        timeline: { refetch: async () => ({ entries: [
          { turnId: "turn", item: { type: "user_message", text: "continue" } },
        ] }) },
        setMetadata: async (patch: object) => Object.assign(agent.metadata, patch),
      };
      const paseo = {
        providers: { snapshot: async () => ({ entries: [{
          provider: target.provider, available: true, models: [{ id: target.model, thinkingOptions: [{ id: "xhigh" }] }],
          modes: [{ id: "full-access" }],
        }] }) },
        agents: { ref: () => handle, list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
        workspaces: { ref: () => ({ refresh: async () => ({ background: scenario === "warm-child" }) }) },
      } as never;
      const event = { agent, turnId: "turn", outcome: { kind: "failed", error: {
        message: scenario === "98%" || scenario === "warm-child" ? "HTTP 429" : monthly,
      } } } as never;
      const calls: unknown[] = [];
      const deps = {
        now: () => now, getConfig: () => config, cooldownStore: store,
        readDisabledProviders: async () => new Set<string>(),
        probeUsage: async (_paseo: unknown, options?: { forceRefresh?: boolean }) => {
          if (scenario === "warm-child" && !options?.forceRefresh) return [sample(97), agy];
          if (scenario === "newer-turn") agent.lastUserMessageAt = new Date(now + 1000).toISOString();
          return scenario === "offline" || scenario === "rejected" ? [agy] : [sample(98), agy];
        },
        switchProvider: async (params: unknown) => {
          calls.push({ params, before: store.peekActive(now).map(e => e.provider) });
          if (scenario === "rejected") throw new Error("provider unavailable");
        },
      };
      const cache = new SmartRouterUsageCache({
        cooldownStore: store, now: deps.now, homeOverride: dir, statePath: join(dir, "state.json"),
        probeUsage: deps.probeUsage, readProviderMeta: async () => [],
        probeExtendedProfiles: async () => [], readDisabledProviders: deps.readDisabledProviders,
      });
      if (scenario === "warm-child") await cache.refreshUsage(null);
      const pi = new PiFallbackCoordinator({
        ...deps, usageCache: cache, probeUsage: scenario === "warm-child" ? undefined : deps.probeUsage,
      });
      const ar = new AutoResumeCoordinator({ reportFailure: async () => {} }, {
        ...deps, indexPath: join(dir, "index"), legacyIndexPath: join(dir, "legacy"),
      });
      try {
        if (!(await pi.onTurnAfter(event, paseo)).handled) await ar.onTurnAfter(event, paseo);
        expect(agent.metadata[AUTO_RESUME_METADATA_KEY] ?? null).toBeNull();
        expect(store.peekActive(now)[0]?.provider).toBe("omp");
        if (scenario === "newer-turn") expect(calls).toEqual([]);
        else expect(calls).toMatchObject([{ params: {
          ...target, agentId: agent.id, modeId: "full-access", thinkingOptionId: "xhigh",
        }, before: ["omp"] }]);
      } finally {
        cache.dispose();
        ar.dispose();
      }
    });
  });
}

test("mixed OMP usage keeps the Ultra window visible without disabling other models on the host", async () => {
  await withCooldowns(async (store, dir) => {
    const other = sample(30, "other");
    other.windows[0]!.id = "weekly";
    const supplement = parseOmpUsage(JSON.stringify({ reports: [{
      provider: "google-ai-ultra", fetchedAt: now, limits: [{
        id: "monthly", window: { resetsAt: Date.parse(resetsAt) }, amount: { unit: "percent", used: 99.4 },
      }],
    }] }), now)!;
    let reports = [other, supplement];
    const cache = new SmartRouterUsageCache({
      cooldownStore: store, now: () => now, statePath: join(dir, "state.json"),
      probeUsage: async () => reports, readProviderMeta: async () => [],
      probeExtendedProfiles: async () => [], readDisabledProviders: async () => new Set<string>(),
    });
    try {
      expect(await cache.refreshUsage(null)).toHaveLength(2);
      expect(store.peekActive(now)).toMatchObject([{ provider: "omp", scope: "google-ai-ultra" }]);
      reports = [other, sample()];
      await cache.refreshUsage(null, { forceRefresh: true });
      const source = createSmartRouterUsageSource({ getConfig: () => config, usageCache: cache, now: () => now });
      const [account] = await source.discover({ kind: "session", provider: "smart-router", model: "general", env: {} });
      const windows = account?.report?.status === "available" ? account.report.windows : [];
      expect(windows.map(w => w.id)).toContain("omp:monthly");
      await cache.getHostProviders({ providers: { snapshot: async () => ({ entries: [
        { provider: "omp", available: true, models: [{ id: "deepseek/deepseek-flash" }] },
      ] }) } } as never, { forceRefresh: true });
      const health = await new ClusterHealthCollector().collectLocalHostHealth({
        config, paseo: null, usageCache: cache, cooldownStore: store, nowMs: now,
      });
      expect(health.availableProviders).toContain("omp");
      await store.setCooldown({ provider: "omp", reason: "429", nowMs: now, untilMs: now + 60_000 });
      await store.clearCooldown("omp", now, null);
      expect(store.peekActive(now)).toMatchObject([{ provider: "omp", scope: "google-ai-ultra" }]);
      await store.clearCooldown("omp", now, "google-ai-ultra");
      expect(store.peekActive(now)).toEqual([]);
    } finally {
      cache.dispose();
    }
  });
});

test("CL-8: supplementOmpUsage keeps non-Ultra reports with undefined flag, clamps >100% over-quota, and breaks tied resets conservatively", async () => {
  // 1) parseOmpUsage & ultraMonthlyWindow & canonicalizeWindowEvidence clamp >100% Ultra readings instead of dropping/failing open.
  const over105Raw = JSON.stringify({
    reports: [
      {
        provider: "google-ai-ultra",
        fetchedAt: now,
        limits: [
          {
            id: "monthly",
            window: { id: "monthly", resetsAt: Date.parse(resetsAt) },
            amount: { used: 105, limit: 100 },
          },
        ],
      },
    ],
  });
  const parsed105 = parseOmpUsage(over105Raw, now);
  expect(parsed105?.windows[0]).toMatchObject({ usedPct: 100, remainingPct: 0, resetsAt });

  const overReport: NormalizedUsageReport = {
    sourceId: "omp",
    ompGoogleUltra: true,
    status: "available",
    planLabel: null,
    balances: [],
    windows: [{ id: "monthly", label: "Monthly", usedPct: 105, remainingPct: -5, resetsAt }],
  };
  expect(ultraMonthlyWindow([overReport], now, 98)).toEqual({
    exhausted: true,
    used: 100,
    reset: Date.parse(resetsAt),
  });
  const canonicalized = canonicalizeWindowEvidence({
    provider: "omp",
    ompGoogleUltra: true,
    windows: overReport.windows,
  });
  expect(canonicalized).toHaveLength(1);
  expect(canonicalized[0]).toMatchObject({ windowId: "monthly", usedPct: 100, remainingPct: 0 });

  // 2) Tied reset timestamps and duplicate monthly windows within one report pick the strictest reading regardless of order.
  expect(ultraMonthlyWindow([sample(98), sample(100)], now, 98)?.used).toBe(100);
  expect(ultraMonthlyWindow([sample(100), sample(98)], now, 98)?.used).toBe(100);
  const dupReport: NormalizedUsageReport = {
    sourceId: "omp",
    ompGoogleUltra: true,
    status: "available",
    planLabel: null,
    balances: [],
    windows: [
      { id: "monthly", label: "Monthly", usedPct: 12, remainingPct: 88, resetsAt },
      { id: "monthly", label: "Monthly", usedPct: 105, remainingPct: 0, resetsAt },
    ],
  };
  expect(ultraMonthlyWindow([dupReport], now, 95)).toMatchObject({ exhausted: true, used: 100 });
  const dupCli = parseOmpUsage(
    JSON.stringify({
      reports: [
        {
          provider: "google-ai-ultra",
          fetchedAt: now,
          limits: [
            { id: "monthly", window: { id: "monthly", resetsAt: Date.parse(resetsAt) }, amount: { unit: "percent", used: 12 } },
            { id: "monthly", window: { id: "monthly", resetsAt: Date.parse(resetsAt) }, amount: { unit: "percent", used: 105 } },
          ],
        },
      ],
    }),
    now,
  );
  expect(dupCli?.windows[0]).toMatchObject({ usedPct: 100, remainingPct: 0 });

  // 3) supplementOmpUsage keeps non-Ultra OMP report even when ompGoogleUltra is undefined.
  const dir = await mkdtemp(join(tmpdir(), "omp-cl8-"));
  const prevPaseo = process.env.PASEO_HOME;
  try {
    const binDir = join(dir, "bin");
    const agentDir = join(dir, ".omp", "agent");
    await mkdir(binDir, { recursive: true, mode: 0o700 });
    await mkdir(agentDir, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(agentDir, "agent.db"));
    try {
      db.exec(`CREATE TABLE auth_credentials (
        provider TEXT, credential_type TEXT, created_at INTEGER, updated_at INTEGER, disabled_cause TEXT
      )`);
      const nowSec = Math.floor(Date.now() / 1000);
      db.prepare("INSERT INTO auth_credentials VALUES ('google-ai-ultra', 'oauth', ?, ?, NULL)").run(
        nowSec,
        nowSec,
      );
    } finally {
      db.close();
    }
    const fakeOmp = join(binDir, "omp");
    const futureReset = Date.now() + 7 * 86_400_000;
    await writeFile(
      fakeOmp,
      `#!/usr/bin/env node
console.log(JSON.stringify({ reports: [{ provider: "google-ai-ultra", fetchedAt: Date.now(), limits: [{ id: "monthly", window: { id: "monthly", resetsAt: ${futureReset} }, amount: { unit: "percent", used: 42 } }] }] }));
`,
      { mode: 0o755 },
    );
    process.env.PASEO_HOME = join(dir, ".paseo");
    const nonUltraUndef: NormalizedUsageReport = {
      sourceId: "omp",
      status: "available",
      planLabel: null,
      balances: [],
      windows: [{ id: "5h", label: "5h", usedPct: 12, remainingPct: 88, resetsAt: null }],
    };
    const merged = await supplementOmpUsage([nonUltraUndef], {
      HOME: dir,
      PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    });
    expect(merged).toHaveLength(2);
    expect(merged.some((r) => r.windows.some((w) => w.id === "5h"))).toBe(true);
    expect(merged.some((r) => r.ompGoogleUltra === true)).toBe(true);
  } finally {
    if (prevPaseo === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseo;
    await rm(dir, { recursive: true, force: true });
  }
});
