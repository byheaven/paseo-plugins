import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSmartRoute } from "../shared/routing-engine";
import { parseSmartRouterConfig } from "../shared/settings";
import { AUTO_RESUME_METADATA_KEY } from "../shared/route-metadata";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { createSmartRouterUsageSource } from "./usage-source";
import { ClusterHealthCollector } from "./cluster-health";
import { AutoResumeCoordinator } from "./auto-resume";
import { CooldownStore } from "./cooldown-store";
import { parseOmpUsage } from "./omp-quota";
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

  test("95% is a hard boundary even if every alternative is disabled and the generic policy fails open", () => {
    const route = config.routes[0]!;
    const resolve = (reports: NormalizedUsageReport[], model = source.model) => resolveSmartRoute({
      route: { ...route, candidates: [{ ...route.candidates[0]!, model }] },
      reports, policy: config.policy, nowMs: now,
    });
    expect(resolve([sample(95)]).ok).toBe(false);
    expect(resolve([sample(94.9)]).ok).toBe(true);
    expect(resolve([]).ok).toBe(true);
    expect(resolve([sample(99, "another-account")]).ok).toBe(true);
    expect(resolve([sample()], "deepseek/deepseek-flash").ok).toBe(true);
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

for (const scenario of ["child", "warm-child", "rejected", "95%", "offline", "newer-turn"]) {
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
        message: scenario === "95%" || scenario === "warm-child" ? "HTTP 429" : monthly,
      } } } as never;
      const calls: unknown[] = [];
      const deps = {
        now: () => now, getConfig: () => config, cooldownStore: store,
        readDisabledProviders: async () => new Set<string>(),
        probeUsage: async (_paseo: unknown, options?: { forceRefresh?: boolean }) => {
          if (scenario === "warm-child" && !options?.forceRefresh) return [sample(94), agy];
          if (scenario === "newer-turn") agent.lastUserMessageAt = new Date(now + 1000).toISOString();
          return scenario === "offline" || scenario === "rejected" ? [agy] : [sample(95), agy];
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
