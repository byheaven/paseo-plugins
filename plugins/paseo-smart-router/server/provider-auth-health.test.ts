import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_RUNTIME_ALERTS_POLICY, type RuntimeAlertsPolicy } from "../shared/runtime-alerts";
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
});
