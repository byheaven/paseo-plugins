import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSmartRouterConfig } from "../shared/settings";
import { resolveSmartRoute, selectPoolWindows } from "../shared/routing-engine";
import { AntigravityUsage } from "./antigravity-usage";
import { DecisionLogStore } from "./decision-log";
import { parseAntigravityUsagePayload } from "./engine-profile-probes";
import { readHostProviderMetaResult } from "./provider-profile-store";
import { handleAgentCreateBefore } from "./route-hook";
import { SmartRouterUsageCache } from "./usage-cache";
import { createSmartRouterUsageSource } from "./usage-source";

const official = "antigravity";
const isolated = "antigravity-work";
const demand = { antigravityProviders: [official] };
const manual = { antigravityProviders: "all", forceAntigravity: true } as const;
const now = Date.parse("2026-09-20T16:00:00Z");
const reset = "2026-09-21T08:00:00Z";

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

async function setup(onlyOfficial = false) {
  const home = await mkdtemp(join(tmpdir(), "smart-router-usage-"));
  const paseoHome = join(home, ".paseo");
  const slot = join(home, "accounts/work");
  const data = join(slot, ".gemini", "antigravity-cli");
  await mkdir(data, { recursive: true });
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
    fail: false,
    queried: [] as string[],
    onQuery: async () => {},
  };
  const cache = new SmartRouterUsageCache({
    statePath: join(home, "state.json"),
    homeOverride: home,
    now: () => state.now,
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
        return parseAntigravityUsagePayload(envelope(dir === slot ? 0.66 : state.remaining)).windows;
      },
    },
  });
  const source = createSmartRouterUsageSource({ usageCache: cache, getConfig: () => settings, now: () => state.now });
  const read = () => cache.peekReports().filter(r => r.sourceId !== "codex");
  const close = async () => { cache.dispose(); await rm(home, { recursive: true, force: true }); };
  return { home, slot, paseoHome, host: host as never, state, providers, save, cache, source, read, close };
}

describe("Antigravity subscription demand", () => {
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
    const { host, home, paseoHome, cache, read, state, close } = await setup();
    try {
      await writeFile(join(paseoHome, "config.json"), "{}");
      state.configured = [official, "codex"];
      cache.rememberPaseo(host);
      const warmed = new Promise<void>(resolve => cache.subscribe(() => {
        if (read().some(r => r.windows.length === 4)) resolve();
      }));
      cache.startBackgroundWarmup();
      await Promise.race([warmed, Bun.sleep(2300)]);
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
    } finally { await close(); }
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
    const { host, cache, state, read, close } = await setup();
    try {
      state.configured = [official];
      state.now = Date.parse(reset) - 500;
      cache.rememberPaseo(host);
      cache.startBackgroundWarmup();
      const settled = new Promise<void>(resolve => cache.subscribe(event => {
        if (event.kind !== "usage") return;
        if (state.queried.length === 1 && read()[0]?.windows.length === 4) {
          state.now = Date.parse(reset) + 100;
          state.fail = true;
        }
        if (state.queried.length === 2 && read()[0]?.status === "unavailable") resolve();
      }));
      await Promise.race([settled, Bun.sleep(3600)]);
      expect(state.queried).toHaveLength(2);
      expect(cache.peekOfficialAntigravityUsage()?.status).toBe("unavailable");
    } finally { await close(); }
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
    const { cache, state, host, close } = await setup(true);
    try {
      state.configured = [official];
      const catalog = cache.getHostProviders.bind(cache);
      cache.getHostProviders = async (api, options) => {
        await Bun.sleep(7_700);
        return catalog(api, options);
      };
      const warm = cache.scheduleAntigravityRefresh(host);
      const snap = await cache.getUsageSnapshotForCreateHook(host, { ...demand, waitBudgetMs: 100 });
      expect(snap.reports).toHaveLength(0);
      await warm;
      expect(cache.peekOfficialAntigravityUsage()?.windows).toHaveLength(4);
      expect(state.queried).toHaveLength(1);
    } finally { await close(); }
  }, 12_000);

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
    const { cache, host, state, home, close } = await setup();
    let finish!: () => void;
    const verified = new Promise<void>(resolve => { finish = resolve; });
    try {
      state.configured = [official];
      state.onIdentity = () => state.identityChecks === 1 ? Bun.sleep(1_000) : verified;
      state.onQuery = () => Bun.sleep(5_600);
      const started = performance.now();
      const warming = cache.scheduleAntigravityRefresh(host);
      const [dispatch, preview] = await Promise.all([
        cache.getUsageSnapshotForCreateHook(host, demand),
        cache.refreshUsage(host, { ...demand, backgroundAntigravity: true }),
      ]);
      expect(performance.now() - started).toBeLessThan(8_000);
      expect(state.identityChecks).toBe(2);
      expect(dispatch.reports.some(r => r.sourceId === official && r.windows.length)).toBe(false);
      expect(dispatch.slotAccountIds.has(official)).toBe(false);
      expect(preview.some(r => r.sourceId === official && r.windows.length)).toBe(false);
      await Bun.sleep(200);
      finish();
      await warming;
      expect(cache.peekOfficialAntigravityUsage()?.status).toBe("available");
      const next = await cache.getUsageSnapshotForCreateHook(host, demand);
      expect(next.reports.find(r => r.sourceId === official)?.windows).toHaveLength(4);
      expect(state.queried).toEqual([home]);
    } finally { finish(); await close(); }
  }, 10_000);

  test("a slow sibling cannot hide an account verified inside the dispatch wait", async () => {
    const { cache, host, state, close } = await setup();
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    try {
      await cache.refreshUsage(host, demand);
      state.onQuery = () => blocked;
      const snap = await cache.getUsageSnapshotForCreateHook(host, { antigravityProviders: "all", waitBudgetMs: 100 });
      finish();
      await cache.refreshUsage(host, { antigravityProviders: [isolated] });
      expect(snap.reports.find(r => r.sourceId === official)?.windows).toHaveLength(4);
      expect(snap.slotAccountIds.has(official)).toBe(true);
      expect(snap.reports.some(r => r.sourceId === isolated)).toBe(false);
      expect(cache.getSlotResolvedAccountId(isolated)).toBeTruthy();
    } finally { finish(); await close(); }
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
    const { cache, host, state, home, close } = await setup();
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    try {
      state.configured = [official];
      state.onQuery = () => blocked;
      const warming = cache.scheduleAntigravityRefresh(host);
      const snapshot = cache.getUsageSnapshotForCreateHook.bind(cache);
      cache.getUsageSnapshotForCreateHook = (api, options) => snapshot(api, { ...options, waitBudgetMs: 50 });
      cache.getKnownProtectedProviders = async () => {
        finish();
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
      await expect(create()).rejects.toThrow(/Work/);
      expect(cache.peekOfficialAntigravityUsage()?.status).toBe("available");
      expect((await create())?.config.provider).toBe(official);
      expect(state.queried).toEqual([home]);
    } finally { finish(); await close(); }
  });

  test("the entire probe shares a deadline, even if the CLI never resolves after cancellation", async () => {
    const { cache, host, home, close } = await setup();
    try {
      await cache.getHostProviders(host);
      const slot = (await cache.getProviderMeta()).find(m => m.id === official)!;
      let aborted = false;
      const reader = new AntigravityUsage(() => now, () => {}, {
        identity: async () => "account",
        usage: async (_home, _isolated, signal) => new Promise(() => {
          signal?.addEventListener("abort", () => { aborted = true; });
        }),
      }, home);
      await reader.refresh(slot, false, false, 100);
      expect(aborted).toBe(true);
      expect(reader.reports()[0]).toMatchObject({ status: "unavailable", windows: [] });
      reader.invalidate();
    } finally { await close(); }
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
    const { host, cache, state, read, close } = await setup();
    try {
      await cache.refreshUsage(host, demand);
      state.account = "replacement";
      state.remaining = 0;
      let finish!: () => void;
      const barrier = new Promise<void>(resolve => { finish = resolve; });
      state.onQuery = () => barrier;
      const limited = await cache.getUsageSnapshotForCreateHook(host, { ...demand, waitBudgetMs: 10 });
      finish();
      await cache.refreshUsage(host, demand);
      expect(limited.reports.some(r => r.sourceId === official && r.windows.length)).toBe(false);
      expect(read()[0]?.windows[0]?.remainingPct).toBe(0);
    } finally { await close(); }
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
});
