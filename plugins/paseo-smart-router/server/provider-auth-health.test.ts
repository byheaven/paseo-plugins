import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_RUNTIME_ALERTS_POLICY,
  parseRuntimeAlertsIsolated,
  type RuntimeAlertsPolicy,
} from "../shared/runtime-alerts";
import { resolveKnownFamilyOrFailClosed } from "../shared/provider-family";
import { RsiAlertEmitter } from "./rsi-alert-emitter";
import {
  ProviderAuthHealthTracker,
  opaqueProviderSlotKey,
  type ProviderAuthObservation,
} from "./provider-auth-health";
import { createDeepSeekUsageSource } from "./deepseek-usage-source";
import { CloudGeminiUsageCollector } from "./cloud-gemini-usage";
import { SmartRouterUsageCache, parseUsageEntriesForTest } from "./usage-cache";
import { parseSmartRouterConfig } from "../shared/settings";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "provider-auth-health-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function makeFakePaseo(sent: Array<{ agentId: string; text: string }>) {
  const botAgent = {
    id: "bot-flow",
    title: "Flow",
    status: "idle",
    archivedAt: null,
    internal: false,
    labels: { "bot-identity.role": "resident" },
    metadata: { "bot-identity.id": "ask-inbox:bot-flow", "bot-identity.role": "resident" },
  };
  return {
    hosts: {
      list: async () => ({ self: { serverId: "srv-m6" } }),
    },
    agents: {
      ref: (id: string) => ({
        refresh: async () => ({ agent: id === botAgent.id ? botAgent : null }),
        send: async (text: string) => {
          sent.push({ agentId: id, text });
        },
      }),
    },
  } as unknown as Parameters<typeof RsiAlertEmitter>[0]["getPaseo"] extends () => infer P ? NonNullable<P> : never;
}

describe("ProviderAuthHealthTracker & collector hooks", () => {
  it("dedupes cached/deferred reads, suppresses disabled/paused/manual, resets on fresh ok, and writes 0600 opaque JSON", async () => {
    const dir = await makeTempDir();
    let clockMs = Date.parse("2027-01-01T10:00:00.000Z");
    const sent: Array<{ agentId: string; text: string }> = [];
    const paseo = makeFakePaseo(sent);
    const cfg: RuntimeAlertsPolicy = {
      ...DEFAULT_RUNTIME_ALERTS_POLICY,
      enabled: true,
      targetAgentId: "bot-flow",
      consecutiveThreshold: 2,
      windowMinutes: 60,
      perFingerprintCooldownMinutes: 60,
      globalMinIntervalMinutes: 1,
    };
    const rsiAlerts = new RsiAlertEmitter({
      pluginId: "paseo-smart-router",
      dataDir: dir,
      getConfig: () => cfg,
      getPaseo: () => paseo,
      now: () => clockMs,
    });
    const pausedSlots = new Set<string>(["codex-paused-beta"]);
    const tracker = new ProviderAuthHealthTracker({
      dataDir: dir,
      rsiAlerts,
      isPaused: (slot) => pausedSlots.has(slot),
      now: () => clockMs,
    });

    const obsIso = () => new Date(clockMs).toISOString();

    // Deferred/cached failure MUST NOT increment streak or pollute disk snapshot; disabled/paused/manual MUST NOT alert.
    await tracker.observe(
      [
        { slotKey: "claude-account-alpha", family: "anthropic", status: "auth_failed", problemKind: "rejected", lowBalance: false, fresh: false, observedAtIso: obsIso() },
        { slotKey: "codex-disabled", family: "openai", status: "disabled", problemKind: null, lowBalance: false, fresh: false, observedAtIso: obsIso() },
        { slotKey: "codex-paused-beta", family: "openai", status: "auth_failed", problemKind: "rejected", lowBalance: false, fresh: true, observedAtIso: obsIso() },
        { slotKey: "manual-slot", family: "other", status: "manual_not_fetched", problemKind: null, lowBalance: false, fresh: false, observedAtIso: obsIso() },
      ],
      "base-1",
    );
    expect(sent.length).toBe(0);
    expect(tracker.peekSnapshot().providers[opaqueProviderSlotKey("claude-account-alpha")]).toBeUndefined();

    // Repeated reads of the SAME cached upstream fetchedAt timestamp (even across different refresh batches!)
    // MUST deduplicate to 1 failure and NEVER trigger a consecutive alert.
    const sameUpstreamFetchIso = "2027-01-01T09:50:00.000Z";
    clockMs += 60_000;
    const failObs: ProviderAuthObservation = {
      slotKey: "claude-account-alpha",
      family: "anthropic",
      status: "auth_failed",
      problemKind: "rejected",
      lowBalance: false,
      fresh: true,
      observedAtIso: sameUpstreamFetchIso,
    };
    await tracker.observe([failObs], "base-2");
    clockMs += 3 * 60_000;
    await tracker.observe([failObs], "base-2b");
    expect(sent.length).toBe(0);

    // Simulating a plugin hot-reload (new emitter + tracker on same dataDir) MUST NOT inherit the pre-reload half-streak!
    await tracker.dispose();
    await rsiAlerts.dispose();
    const rsiAlerts2 = new RsiAlertEmitter({
      pluginId: "paseo-smart-router",
      dataDir: dir,
      getConfig: () => cfg,
      getPaseo: () => paseo,
      now: () => clockMs,
    });
    const tracker2 = new ProviderAuthHealthTracker({
      dataDir: dir,
      rsiAlerts: rsiAlerts2,
      isPaused: (slot) => pausedSlots.has(slot),
      now: () => clockMs,
    });
    clockMs += 60_000;
    await tracker2.observe([{ ...failObs, observedAtIso: obsIso() }], "base-3-after-reload");
    expect(sent.length).toBe(0);

    // Fresh ok recovery clears streak before a second failure
    clockMs += 60_000;
    await tracker2.observe(
      [{ ...failObs, status: "ok", problemKind: null, observedAtIso: obsIso() }],
      "base-4",
    );
    clockMs += 60_000;
    await tracker2.observe([{ ...failObs, observedAtIso: obsIso() }], "base-5");
    expect(sent.length).toBe(0);

    // Second consecutive fresh failure with a genuinely NEW upstream fetch timestamp -> dispatches provider_auth_failed!
    clockMs += 60_000;
    await tracker2.observe([{ ...failObs, problemKind: "expired", observedAtIso: obsIso() }], "base-6");
    expect(sent.length).toBe(1);
    expect(sent[0]?.text).toContain('"code":"provider_auth_failed"');
    expect(sent[0]?.text).toContain('"detail_code":"expired"');
    expect(sent[0]?.text).not.toContain("claude-account-alpha");

    // Disk snapshot is 0600 and contains zero raw slot names or account labels
    const rawText = await readFile(tracker2.snapshotPath, "utf8");
    const st = await stat(tracker2.snapshotPath);
    expect(st.mode & 0o777).toBe(0o600);
    expect(rawText).not.toContain("claude-account-alpha");
    expect(rawText).not.toContain("codex-paused");
    const parsed = JSON.parse(rawText) as { schema: number; providers: Record<string, { status: string; family: string }> };
    expect(parsed.schema).toBe(1);
    expect(parsed.providers[opaqueProviderSlotKey("claude-account-alpha")]?.status).toBe("auth_failed");
    await tracker2.dispose();
    await rsiAlerts2.dispose();
  });

  it("preserves structured _problemKind in parseUsageEntries and emits health from DeepSeek & Cloud Gemini collectors", async () => {
    const parsed = parseUsageEntriesForTest([
      {
        id: "codex:acct-1",
        sourceId: "codex",
        report: { status: "unavailable", problem: { kind: "expired" } },
      },
    ]);
    expect(parsed?.[0]?._problemKind).toBe("expired");

    // DeepSeek 401 -> auth_failed; low balance -> low_balance
    const dsEvents: ProviderAuthObservation[] = [];
    const ds401 = createDeepSeekUsageSource({
      baseEnv: { DEEPSEEK_API_KEY: "test-key" },
      fetchImpl: (async () => new Response("", { status: 401 })) as unknown as typeof fetch,
      onHealthObserved: (obs) => dsEvents.push(obs),
    });
    await ds401.fetch({ store: "env" });
    expect(dsEvents[0]?.status).toBe("auth_failed");
    expect(dsEvents[0]?.problemKind).toBe("rejected");

    const dsLow = createDeepSeekUsageSource({
      baseEnv: { DEEPSEEK_API_KEY: "test-key" },
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "3.00" }] }),
          { status: 200 },
        )) as unknown as typeof fetch,
      onHealthObserved: (obs) => dsEvents.push(obs),
    });
    await dsLow.fetch({ store: "env" });
    expect(dsEvents[1]?.status).toBe("low_balance");
    expect(dsEvents[1]?.lowBalance).toBe(true);

    // Cloud Gemini refresh() completion -> auth_failed on unauthenticated, ok on available
    const dir = await makeTempDir();
    const cgEvents: ProviderAuthObservation[] = [];
    let nextSnapStatus: "unauthenticated" | "available" = "unauthenticated";
    const collector = new CloudGeminiUsageCollector({
      getConfig: () =>
        parseSmartRouterConfig({
          policy: { cloudGemini: { enabled: true, chromeProfileDir: dir } },
        }),
      getPaseo: () => null,
      snapshotPath: join(dir, "cg-snap.json"),
      wakeStatePath: join(dir, "cg-wake.json"),
      probeCdp: async () =>
        nextSnapStatus === "unauthenticated"
          ? { status: "unauthenticated", observedAt: "2027-01-01T10:00:00.000Z" }
          : {
              status: "available",
              observedAt: "2027-01-01T10:05:00.000Z",
              weekly: { usedPct: 10, remainingPct: 90, resetsAt: "2027-01-07T00:00:00.000Z" },
            },
      onHealthObserved: (obs) => cgEvents.push(obs),
    });
    await collector.refresh({ force: true });
    nextSnapStatus = "available";
    await collector.refresh({ force: true });
    expect(cgEvents.map((e) => e.status)).toEqual(["auth_failed", "ok"]);
    expect(cgEvents[0]?.problemKind).toBe("unauthenticated");
    collector.dispose();
  });

  it("skips unconfigured passive usage sources in SmartRouterUsageCache refresh cycles", async () => {
    const dir = await makeTempDir();
    const observedSlots: string[] = [];
    const cache = new SmartRouterUsageCache({
      statePath: join(dir, "router-state.json"),
      probeCodexExtras: async () => [],
      readProviderMeta: async () => [
        {
          id: "omp",
          label: "OMP",
          extendsProvider: null,
          baseFamily: "omp",
          enabled: true,
          isCustomProfile: false,
          isolatedHomePath: null,
          authStatus: "authenticated",
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          accountLabel: null,
        },
      ],
      probeUsage: async () =>
        parseUsageEntriesForTest([
          {
            id: "omp:google-ai-ultra.test-acct",
            sourceId: "omp",
            fetchedAt: "2027-01-01T10:00:00.000Z",
            report: { status: "available", windows: [{ id: "monthly", usedPct: 10, remainingPct: 90 }] },
          },
          {
            id: "cursor:acct-unused",
            sourceId: "cursor",
            fetchedAt: "2027-01-01T10:00:00.000Z",
            report: { status: "unavailable", problem: { kind: "rejected" } },
          },
        ]) ?? [],
    });
    cache.subscribeRefreshCycle((cycle) => {
      for (const obs of cycle.authObservations ?? []) {
        observedSlots.push(obs.slotKey);
      }
    });
    await cache.refreshUsage(null, { forceRefresh: true });
    expect(observedSlots).toContain("omp:google-ai-ultra");
    expect(observedSlots).not.toContain("cursor");
    cache.dispose();
  });

  it("E13: warms host providers on cold start and after invalidation, includes active third-party plugins, preserves LKG meta on transient readError, and skips unconfigured sources", async () => {
    const dir = await makeTempDir();
    const workDir = join(dir, ".ai-accounts", "claude", "work");
    await mkdir(workDir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(workDir, ".claude.json"),
      JSON.stringify({ oauthAccount: { accountUuid: "acct-work", organizationUuid: "org-work" } }),
    );

    let loadingPhase = true;
    let snapshotCalls = 0;
    const fakePaseo = {
      providers: {
        snapshot: async () => {
          snapshotCalls += 1;
          return {
            providers: [
              { provider: "claude", label: "Claude", available: true, enabled: true, status: "ready", models: [{ id: "claude-sonnet" }] },
              { provider: "omp", label: "OMP", available: true, enabled: true, status: "ready", models: [{ id: "gemini-pro" }] },
              { provider: "better-paseo-antigravity", label: "AGY", available: true, enabled: true, status: "ready", models: [{ id: "gemini-4-neon" }] },
              { provider: "kimi", label: "Kimi Plugin", available: !loadingPhase, enabled: true, status: loadingPhase ? "loading" : "ready", models: loadingPhase ? [] : [{ id: "kimi-k2" }] },
              { provider: "pi-acme", label: "Pi Acme Plugin", available: true, enabled: true, status: "ready", models: [{ id: "acme-1" }] },
              { provider: "mistral-vibe", label: "Mistral Vibe", available: false, enabled: true, status: "unavailable", models: [] },
            ],
          };
        },
        waitForReady: async () => null,
      },
    } as never;

    let clock = Date.parse("2027-01-02T01:00:00.000Z");
    let configReadError = false;
    let includeWorkSlot = false;
    const makeEntries = (iso: string) => [
      ...(includeWorkSlot
        ? [
            {
              id: "claude:acct-work.org-work",
              sourceId: "claude",
              fetchedAt: iso,
              providerInstances: [{ id: "claude-work" }],
              report: { status: "unavailable", problem: { kind: "rejected" } },
            },
          ]
        : [
            {
              id: "claude:acct-default.org-default",
              sourceId: "claude",
              fetchedAt: iso,
              providerInstances: [{ id: "claude" }],
              report: { status: "unavailable", problem: { kind: "rejected" } },
            },
          ]),
      {
        id: "omp:google-ai-ultra.u1",
        sourceId: "omp",
        fetchedAt: iso,
        report: { status: "unavailable", problem: { kind: "rejected" } },
      },
      {
        id: "better-paseo-antigravity:a1",
        sourceId: "better-paseo-antigravity",
        fetchedAt: iso,
        report: { status: "unavailable", problem: { kind: "expired" } },
      },
      {
        id: "kimi:k1",
        sourceId: "kimi",
        fetchedAt: iso,
        report: { status: "unavailable", problem: { kind: "rejected" } },
      },
      {
        id: "pi-acme:p1",
        sourceId: "pi-acme",
        fetchedAt: iso,
        report: { status: "unavailable", problem: { kind: "rejected" } },
      },
      {
        id: "mistral-vibe:m1",
        sourceId: "mistral-vibe",
        fetchedAt: iso,
        report: { status: "unavailable", problem: { kind: "rejected" } },
      },
      {
        id: "cursor:c1",
        sourceId: "cursor",
        fetchedAt: iso,
        report: { status: "unavailable", problem: { kind: "rejected" } },
      },
    ];

    const cache = new SmartRouterUsageCache({
      paseo: fakePaseo,
      statePath: join(dir, "state-e13.json"),
      homeOverride: dir,
      now: () => clock,
      probeCodexExtras: async () => [],
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: async () => {
        if (configReadError) return { readError: true, meta: [] };
        return {
          readError: false,
          meta: includeWorkSlot
            ? [
                {
                  id: "claude-work",
                  label: "Claude Work",
                  extendsProvider: "claude",
                  baseFamily: "claude",
                  enabled: true,
                  isCustomProfile: true,
                  billingMode: "subscription",
                  hasApiKeyEnv: false,
                  baseUrlHost: null,
                  isolatedHomePath: workDir,
                  authStatus: "authenticated",
                  accountLabel: null,
                },
                {
                  id: "work",
                  label: "Custom Omp Work",
                  extendsProvider: "omp",
                  baseFamily: "omp",
                  enabled: true,
                  isCustomProfile: true,
                  billingMode: "subscription",
                  hasApiKeyEnv: false,
                  baseUrlHost: null,
                  isolatedHomePath: null,
                  authStatus: "authenticated",
                  accountLabel: null,
                },
              ]
            : [],
        };
      },
      probeUsage: async () => parseUsageEntriesForTest(makeEntries(new Date(clock).toISOString())) ?? [],
    });

    const batches: ProviderAuthObservation[][] = [];
    cache.subscribeRefreshCycle((c) => {
      batches.push([...(c.authObservations ?? [])]);
    });

    try {
      // 1) Cold start with persistentPaseo while kimi is still "loading": built-ins + ready pi-acme emit;
      // then a NON-FORCED 3m background cycle refreshes the loading catalog and picks up kimi (F3/F4).
      await cache.refreshUsage(fakePaseo, { forceRefresh: false });
      expect(batches[0]!.map((o) => `${o.slotKey}:${o.status}`).sort()).toEqual([
        "better-paseo-antigravity:auth_failed",
        "claude:auth_failed",
        "omp:google-ai-ultra:auth_failed",
        "pi-acme:auth_failed",
      ]);

      loadingPhase = false;
      clock += 3 * 60_000;
      await cache.refreshUsage(fakePaseo, { forceRefresh: false });
      expect(snapshotCalls).toBe(2);
      expect(batches[1]!.map((o) => `${o.slotKey}:${o.status}`).sort()).toEqual([
        "better-paseo-antigravity:auth_failed",
        "claude:auth_failed",
        "kimi:auth_failed",
        "omp:google-ai-ultra:auth_failed",
        "pi-acme:auth_failed",
      ]);

      // 2) After invalidateHostProviders(): next refreshUsage re-warms hostProvidersCache cleanly.
      cache.invalidateHostProviders();
      clock += 3 * 60_000;
      await cache.refreshUsage(fakePaseo, { forceRefresh: true });
      expect(batches[2]!.map((o) => `${o.slotKey}:${o.status}`).sort()).toEqual([
        "better-paseo-antigravity:auth_failed",
        "claude:auth_failed",
        "kimi:auth_failed",
        "omp:google-ai-ultra:auth_failed",
        "pi-acme:auth_failed",
      ]);

      // 3) Transient config.json readError (even after an unrelated invalidateHostProviders("kimi")):
      // - Auth health keeps claude-work, kimi, and pi-acme while skipping cursor (E13/F4).
      // - Authoritative routing meta stays FAIL-CLOSED (work is NOT returned to peekProviderMeta / resolveKnownFamilyOrFailClosed) (F1).
      includeWorkSlot = true;
      clock += 3 * 60_000;
      await cache.refreshUsage(fakePaseo, { forceRefresh: true });
      expect(batches[3]!.some((o) => o.slotKey === "claude-work" && o.status === "auth_failed")).toBe(true);

      configReadError = true;
      cache.invalidateHostProviders("kimi");
      clock += 3 * 60_000;
      await cache.refreshUsage(fakePaseo, { forceRefresh: true });
      expect(cache.peekProviderMetaUnavailable()).toBe(true);
      expect(cache.peekProviderMeta().find((m) => m.id === "work")).toBeUndefined();
      expect(
        resolveKnownFamilyOrFailClosed("work", cache.peekProviderMeta(), cache.peekProviderMetaUnavailable()),
      ).toBeNull();
      expect(batches[4]!.some((o) => o.slotKey === "claude-work" && o.status === "auth_failed")).toBe(true);
      expect(batches[4]!.some((o) => o.slotKey === "kimi" && o.status === "auth_failed")).toBe(true);
      expect(batches[4]!.some((o) => o.slotKey === "pi-acme" && o.status === "auth_failed")).toBe(true);
      expect(batches[4]!.some((o) => o.slotKey === "cursor")).toBe(false);

      // Recovery control: once config.json becomes readable again, non-forced getProviderMeta(false) retries immediately.
      configReadError = false;
      await cache.getProviderMeta(false);
      expect(cache.peekProviderMetaUnavailable()).toBe(false);
      expect(cache.peekProviderMeta().find((m) => m.id === "work")?.baseFamily).toBe("omp");
    } finally {
      cache.dispose();
    }

    // F3 control: listAvailable() fallback must keep catalog[].available in sync with availableProviders.
    const fallbackCache = new SmartRouterUsageCache({
      paseo: {
        providers: {
          snapshot: async () => ({
            providers: [{ provider: "kimi", label: "Kimi", available: false, enabled: true, status: "loading" }],
          }),
          listAvailable: async () => ({
            providers: [{ provider: "kimi", label: "Kimi", available: true }],
          }),
        },
      } as never,
      statePath: join(dir, "state-e13-fallback.json"),
      homeOverride: dir,
      now: () => clock,
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: async () => ({ readError: false, meta: [] }),
    });
    try {
      const host = await fallbackCache.getHostProviders(null, { forceRefresh: true });
      expect(host.availableProviders.has("kimi")).toBe(true);
      expect(host.catalog.find((c) => c.id === "kimi")?.available).toBe(true);
    } finally {
      fallbackCache.dispose();
    }

    // P0 #1 security control: cold-start readError with no prior LKG MUST NOT synthesize prefixed custom slots from host catalog.
    const coldErrCache = new SmartRouterUsageCache({
      paseo: {
        providers: {
          snapshot: async () => ({
            providers: [
              { provider: "codex-red", label: "Custom Claude named codex-red", available: true, enabled: true },
              { provider: "kimi", label: "Kimi", available: true, enabled: true },
            ],
          }),
        },
      } as never,
      statePath: join(dir, "state-e13-colderr.json"),
      homeOverride: dir,
      now: () => clock,
      probeCodexExtras: async () => [],
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: async () => ({ readError: true, meta: [] }),
      probeUsage: async () => [],
    });
    try {
      await coldErrCache.refreshUsage(null, { forceRefresh: true });
      expect(coldErrCache.peekProviderMeta().find((m) => m.id === "codex-red")).toBeUndefined();
      expect(coldErrCache.peekProviderMeta().find((m) => m.id === "kimi")).toBeUndefined();
    } finally {
      coldErrCache.dispose();
    }
  });

  it("A01: consecutive Claude auth rejections reach Speed 2 alert threshold without self-quarantining, recover cleanly, and keep disk/account quarantine intact", async () => {
    const dir = await makeTempDir();
    const workDir = join(dir, ".ai-accounts", "claude", "work");
    const otherDir = join(dir, ".ai-accounts", "claude", "other");
    await mkdir(workDir, { recursive: true, mode: 0o700 });
    await mkdir(otherDir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(workDir, ".claude.json"),
      JSON.stringify({ oauthAccount: { accountUuid: "acct-work", organizationUuid: "org-1" } }),
    );
    await writeFile(
      join(otherDir, ".claude.json"),
      JSON.stringify({ oauthAccount: { accountUuid: "acct-different", organizationUuid: "org-1" } }),
    );

    let clock = Date.parse("2027-01-02T02:00:00.000Z");
    const sent: Array<{ agentId: string; text: string }> = [];
    const basePaseo = makeFakePaseo(sent);
    const fakePaseo = {
      ...basePaseo,
      providers: {
        snapshot: async () => ({
          providers: [
            { provider: "claude", label: "Claude", available: true, enabled: true },
            { provider: "claude-work", label: "Claude Work", available: true, enabled: true },
          ],
        }),
      },
    } as never;

    const parsedCfg = parseRuntimeAlertsIsolated({
      runtimeAlerts: {
        ...DEFAULT_RUNTIME_ALERTS_POLICY,
        enabled: true,
        targetAgentId: "bot-flow",
        consecutiveThreshold: 2,
        windowMinutes: 60,
        perFingerprintCooldownMinutes: 60,
        globalMinIntervalMinutes: 1,
      },
    });
    expect(parsedCfg.invalid).toBe(false);
    expect(parsedCfg.config.enabled).toBe(true);
    const cfg: RuntimeAlertsPolicy = parsedCfg.config;
    const rsiAlerts = new RsiAlertEmitter({
      pluginId: "paseo-smart-router",
      dataDir: dir,
      getConfig: () => cfg,
      getPaseo: () => fakePaseo,
      now: () => clock,
    });
    const tracker = new ProviderAuthHealthTracker({
      dataDir: dir,
      rsiAlerts,
      now: () => clock,
    });

    let nextEntries: unknown[] = [];
    let includeQuarantineSlots = false;
    const cache = new SmartRouterUsageCache({
      paseo: fakePaseo,
      statePath: join(dir, "state-a01.json"),
      homeOverride: dir,
      now: () => clock,
      probeCodexExtras: async () => [],
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: async () => ({
        readError: false,
        meta: [
          {
            id: "claude-work",
            label: "Claude Work",
            extendsProvider: "claude",
            baseFamily: "claude",
            enabled: true,
            isCustomProfile: true,
            billingMode: "subscription",
            hasApiKeyEnv: false,
            baseUrlHost: null,
            isolatedHomePath: workDir,
            authStatus: "authenticated",
            accountLabel: null,
          },
          ...(includeQuarantineSlots
            ? [
                {
                  id: "claude-disk-unauth",
                  label: "Claude Logged Out",
                  extendsProvider: "claude",
                  baseFamily: "claude" as const,
                  enabled: true,
                  isCustomProfile: true,
                  billingMode: "subscription" as const,
                  hasApiKeyEnv: false,
                  baseUrlHost: null,
                  isolatedHomePath: null,
                  authStatus: "unauthenticated" as const,
                  accountLabel: null,
                },
                {
                  id: "claude-other",
                  label: "Claude Other",
                  extendsProvider: "claude",
                  baseFamily: "claude" as const,
                  enabled: true,
                  isCustomProfile: true,
                  billingMode: "subscription" as const,
                  hasApiKeyEnv: false,
                  baseUrlHost: null,
                  isolatedHomePath: otherDir,
                  authStatus: "authenticated" as const,
                  accountLabel: null,
                },
              ]
            : []),
        ],
      }),
      probeUsage: async () => parseUsageEntriesForTest(nextEntries) ?? [],
    });

    const cycleObs: string[][] = [];
    const pendingObs: Promise<void>[] = [];
    cache.subscribeRefreshCycle((c) => {
      const obs = c.authObservations ?? [];
      cycleObs.push(obs.map((o) => `${o.slotKey}:${o.status}`).sort());
      pendingObs.push(tracker.observe(obs, `${c.source}-${c.refreshSeq}`));
    });

    try {
      // Cycle 1: first fresh rejection for both built-in claude and custom claude-work (Strike 1 -> no alert yet)
      const t1 = new Date(clock).toISOString();
      nextEntries = [
        {
          id: "claude:acct-work.org-1",
          sourceId: "claude",
          fetchedAt: t1,
          providerInstances: [{ id: "claude-work" }],
          report: { status: "unavailable", problem: { kind: "rejected" } },
        },
        {
          id: "claude:acct-default.org-1",
          sourceId: "claude",
          fetchedAt: t1,
          providerInstances: [{ id: "claude" }],
          report: { status: "unavailable", problem: { kind: "rejected" } },
        },
      ];
      await cache.refreshUsage(fakePaseo, { forceRefresh: true });
      await Promise.all(pendingObs.splice(0));
      expect(cycleObs[0]).toEqual(["claude-work:auth_failed", "claude:auth_failed"]);
      expect(sent.length).toBe(0);
      // External consumer view still reflects runtime authStatus = "unauthenticated" to block routing!
      expect(cache.peekProviderMeta().find((m) => m.id === "claude-work")?.authStatus).toBe("unauthenticated");
      expect(cache.peekProviderMeta().find((m) => m.id === "claude")?.authStatus).toBe("unauthenticated");

      // Cycle 2: second fresh rejection MUST NOT self-quarantine; both slots emit auth_failed,
      // and valid production globalMinIntervalMinutes=1 emits 1 alert while rate-limiting the simultaneous sibling.
      clock += 3 * 60_000;
      const t2 = new Date(clock).toISOString();
      nextEntries = [
        {
          id: "claude:acct-work.org-1",
          sourceId: "claude",
          fetchedAt: t2,
          providerInstances: [{ id: "claude-work" }],
          report: { status: "unavailable", problem: { kind: "rejected" } },
        },
        {
          id: "claude:acct-default.org-1",
          sourceId: "claude",
          fetchedAt: t2,
          providerInstances: [{ id: "claude" }],
          report: { status: "unavailable", problem: { kind: "rejected" } },
        },
      ];
      await cache.refreshUsage(fakePaseo, { forceRefresh: true });
      await Promise.all(pendingObs.splice(0));
      expect(cycleObs[1]).toEqual(["claude-work:auth_failed", "claude:auth_failed"]);
      expect(sent.length).toBe(1);
      expect(sent[0]?.text).toContain('"code":"provider_auth_failed"');
      expect(sent[0]?.text).toContain('"detail_code":"rejected"');

      // Cycle 3 (Normal-path recovery control): fresh available reading immediately clears runtime unauthenticated state & resets streak.
      clock += 3 * 60_000;
      const t3 = new Date(clock).toISOString();
      nextEntries = [
        {
          id: "claude:acct-work.org-1",
          sourceId: "claude",
          fetchedAt: t3,
          providerInstances: [{ id: "claude-work" }],
          report: {
            status: "available",
            observedAt: t3,
            windows: [{ id: "weekly", usedPct: 10, remainingPct: 90 }],
          },
        },
        {
          id: "claude:acct-default.org-1",
          sourceId: "claude",
          fetchedAt: t3,
          providerInstances: [{ id: "claude" }],
          report: {
            status: "available",
            observedAt: t3,
            windows: [{ id: "weekly", usedPct: 15, remainingPct: 85 }],
          },
        },
      ];
      await cache.refreshUsage(fakePaseo, { forceRefresh: true });
      await Promise.all(pendingObs.splice(0));
      expect(cycleObs[2]).toEqual(["claude-work:ok", "claude:ok"]);
      expect(cache.peekProviderMeta().find((m) => m.id === "claude-work")?.authStatus).toBe("authenticated");
      expect(cache.peekProviderMeta().find((m) => m.id === "claude")?.authStatus).toBe("authenticated");

      // Account-continuity quarantine control: shared reports attached to a disk-unauthenticated slot OR mismatched disk account MUST still be quarantined.
      includeQuarantineSlots = true;
      clock += 3 * 60_000;
      const t4 = new Date(clock).toISOString();
      nextEntries = [
        {
          id: "claude:acct-work.org-1",
          sourceId: "claude",
          fetchedAt: t4,
          providerInstances: [{ id: "claude-work" }, { id: "claude-disk-unauth" }],
          report: {
            status: "available",
            observedAt: t4,
            windows: [{ id: "weekly", usedPct: 20, remainingPct: 80 }],
          },
        },
        {
          id: "claude:acct-work.org-1",
          sourceId: "claude",
          fetchedAt: t4,
          providerInstances: [{ id: "claude-work" }, { id: "claude-other" }],
          report: {
            status: "available",
            observedAt: t4,
            windows: [{ id: "weekly", usedPct: 20, remainingPct: 80 }],
          },
        },
      ];
      await cache.refreshUsage(fakePaseo, { forceRefresh: true });
      await Promise.all(pendingObs.splice(0));
      expect(cycleObs[3]).toEqual([]);
    } finally {
      cache.dispose();
      await tracker.dispose();
      await rsiAlerts.dispose();
    }
  });
});
