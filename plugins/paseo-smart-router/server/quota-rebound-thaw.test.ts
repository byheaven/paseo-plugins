import { evaluateCodexFastDecision } from "../shared/codex-fast";
import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportConfigJson, parseConfigImport } from "../client/config-edit";
import type { HostHealthSnapshot } from "../shared/cluster";
import { appliesToModel } from "../shared/omp-quota";
import {
  AUTO_RESUME_METADATA_KEY,
  buildAutoResumeMessageId,
  readAgentAutoResumeState,
} from "../shared/auto-resume";
import {
  canonicalizeWindowEvidence,
  evaluateCooldownThawCandidate,
  evaluateStrictSubscriptionAdmission,
  stepWindowReboundState,
  windowStateKey,
  type ProviderObservationEvidence,
} from "../shared/quota-rebound";
import { partitionSameFamilyTargets, resolveSmartRoute } from "../shared/routing-engine";
import { parseSmartRouterConfig, type SmartRouterConfig } from "../shared/settings";
import { hasAntigravityNoCreditsLaunch, hashAnonymousAccountId } from "./account-identity";
import { AutoResumeCoordinator } from "./auto-resume";
import { ClusterHealthCollector } from "./cluster-health";
import { CooldownStore } from "./cooldown-store";
import { QuotaReboundCoordinator } from "./quota-rebound";
import { SmartRouterUsageCache, parseCliUsageJsonForTest } from "./usage-cache";
import { createSmartRouterUsageSource } from "./usage-source";

const NOW = Date.parse("2026-12-25T03:00:00.000Z");
const MIN = 60_000;
const HOUR = 3_600_000;

function makeSample(
  overrides: Partial<ProviderObservationEvidence> & {
    provider: string;
    probeId: string;
    observedAtMs: number;
    windows: ProviderObservationEvidence["windows"];
  },
): ProviderObservationEvidence {
  return {
    accountKey: "acct:stable-account-1",
    sourceKind: "cli",
    probeStartedAtMs: overrides.observedAtMs,
    refreshSeq: overrides.observedAtMs,
    isConflicting: false,
    isMetered: false,
    isFreeOrProtected: false,
    hasPaidCredits: false,
    authStatus: "authenticated",
    planLabel: "Pro",
    ...overrides,
  };
}

function makeReboundMockEnv(options: {
  dir: string;
  nowRef: { ms: number };
  configRef: { cfg: SmartRouterConfig };
  agents?: Array<Record<string, unknown>>;
  botAgent?: Record<string, unknown>;
  extraRunningAgents?: number;
  sendBotError?: Error | null;
  onInspectTimeline?: () => void;
  onSetMetadata?: (agentId: string, patch: Record<string, unknown>) => void;
  onRefreshAgent?: (agentId: string) => void;
  seedBotEvidence?: boolean;
  localHealth?: Partial<HostHealthSnapshot> | (() => HostHealthSnapshot | null | Promise<HostHealthSnapshot | null>);
  omitClusterHealth?: boolean;
}) {
  const sentMessages: Array<{ agentId: string; text: string; messageId?: string }> = [];
  const allAgents = new Map<string, Record<string, unknown>>();
  for (const a of options.agents ?? []) {
    allAgents.set(String(a.id), a);
  }
  if (options.botAgent) {
    allAgents.set(String(options.botAgent.id), options.botAgent);
  }
  const extraCount = options.extraRunningAgents ?? 0;
  for (let i = 0; i < extraCount; i += 1) {
    const id = `busy-worker-${i}`;
    allAgents.set(id, {
      id,
      workspaceId: `ws-busy-${i}`,
      provider: "antigravity",
      model: "gemini-4-neon",
      status: "running",
      title: `Worker ${i}`,
      cwd: "/tmp/work",
      archivedAt: null,
      background: true,
      internal: false,
      activeTurn: { turnId: `t-${i}` },
      labels: {},
      metadata: {},
    });
  }

  const makeHandle = (id: string) => ({
    refresh: async () => {
      options.onRefreshAgent?.(id);
      const a = allAgents.get(id);
      if (!a) return null;
      return { agent: { ...a, metadata: { ...(a.metadata as Record<string, unknown>) } } };
    },
    setMetadata: async (patch: Record<string, unknown>) => {
      const a = allAgents.get(id);
      if (!a) return;
      const meta = (a.metadata as Record<string, unknown>) ?? {};
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) delete meta[k];
        else meta[k] = v;
      }
      a.metadata = meta;
      options.onSetMetadata?.(id, patch);
    },
    send: async (text: string, opts?: { messageId?: string }) => {
      if (options.botAgent && id === options.botAgent.id && options.sendBotError) {
        throw options.sendBotError;
      }
      sentMessages.push({ agentId: id, text, messageId: opts?.messageId });
    },
    timeline: {
      refetch: async () => {
        options.onInspectTimeline?.();
        return {
          entries: [{ turnId: "turn-1", item: { type: "user_message", text: "Continue" } }],
          gap: false,
          hasOlder: false,
          startCursor: null,
        };
      },
    },
  });

  const paseo = {
    agents: {
      ref: (id: string) => makeHandle(id),
      list: async (opts?: { page?: { limit?: number; cursor?: string } }) => {
        const entries = Array.from(allAgents.values()).map((agent) => ({ agent }));
        // Exercise real multi-page pagination when >2 entries exist.
        const pageSize = Math.min(opts?.page?.limit ?? 200, 2);
        const start = opts?.page?.cursor ? Number(opts.page.cursor) : 0;
        const slice = entries.slice(start, start + pageSize);
        const nextIdx = start + pageSize;
        return {
          entries: slice,
          pageInfo: {
            hasMore: nextIdx < entries.length,
            nextCursor: nextIdx < entries.length ? String(nextIdx) : null,
          },
        };
      },
      subscribe: () => () => {},
    },
    workspaces: {
      ref: () => ({ refresh: async () => ({ id: "ws-1", background: false }) }),
    },
    hosts: {
      list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }),
    },
    providers: {
      snapshot: async () => ({
        entries: [
          { provider: "claude", label: "Claude", available: true, models: [{ id: "claude-opus-5-6" }] },
          { provider: "antigravity", label: "Antigravity", available: true, models: [{ id: "gemini-4-neon" }, { id: "claude-opus-5-5" }] },
          { provider: "codex", label: "Codex", available: true, models: [{ id: "gpt-6.3-astra" }] },
          { provider: "codex-credits", label: "Codex Credits", available: true, models: [{ id: "gpt-6.3-astra" }] },
        ],
      }),
    },
  } as never;

  const cooldownStore = new CooldownStore(join(options.dir, "cooldowns.json"));
  const evidenceOverlay = new Map<string, ProviderObservationEvidence>();
  const accountKeyOverlay = new Map<string, string>();
  const seedSample = (sample: ProviderObservationEvidence) => {
    evidenceOverlay.set(sample.provider, sample);
    if (sample.accountKey) accountKeyOverlay.set(sample.provider, sample.accountKey);
  };
  if (options.seedBotEvidence !== false && options.botAgent) {
    const botProvider = String(options.botAgent.provider ?? "antigravity");
    seedSample(
      makeSample({
        provider: botProvider,
        accountKey: `acct:bot-${botProvider}`,
        probeId: "seed-bot",
        observedAtMs: options.nowRef.ms - 5_000,
        windows:
          botProvider === "antigravity"
            ? [
                { windowId: "gemini-weekly", label: "Gemini Weekly", windowKind: "weekly", modelPool: "gemini", usedPct: 10, remainingPct: 90, resetsAtMs: options.nowRef.ms + 45 * HOUR, durationSeconds: 604800 },
                { windowId: "gemini-5h", label: "Gemini 5h", windowKind: "session", modelPool: "gemini", usedPct: 10, remainingPct: 90, resetsAtMs: options.nowRef.ms + 3 * HOUR, durationSeconds: 18000 },
              ]
            : [
                { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 10, remainingPct: 90, resetsAtMs: options.nowRef.ms + 45 * HOUR, durationSeconds: 604800 },
                { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 10, remainingPct: 90, resetsAtMs: options.nowRef.ms + 3 * HOUR, durationSeconds: 18000 },
              ],
      }),
    );
  }
  const usageCache = new SmartRouterUsageCache({
    cooldownStore,
    statePath: join(options.dir, "router-state.json"),
    now: () => options.nowRef.ms,
    probeUsage: async () => [],
    readProviderMeta: async () => [],
    readDisabledProviders: async () => new Set<string>(),
  });
  const origPeekLatest = usageCache.peekLatestEvidence.bind(usageCache);
  usageCache.peekLatestEvidence = (provider: string, model?: string | null) =>
    origPeekLatest(provider, model) ?? evidenceOverlay.get(provider);
  const origGetAcct = usageCache.getStableAccountKey.bind(usageCache);
  usageCache.getStableAccountKey = (provider: string, model?: string | null) =>
    origGetAcct(provider, model) ?? accountKeyOverlay.get(provider) ?? null;
  const origInvalidate = usageCache.invalidateHostProviders.bind(usageCache);
  usageCache.invalidateHostProviders = (changedProviderId?: string) => {
    if (changedProviderId) {
      evidenceOverlay.delete(changedProviderId);
      accountKeyOverlay.delete(changedProviderId);
    } else {
      evidenceOverlay.clear();
      accountKeyOverlay.clear();
    }
    origInvalidate(changedProviderId);
  };
  const autoResume = new AutoResumeCoordinator(
    { reportFailure: async () => {} },
    {
      indexPath: join(options.dir, "auto-resume-index.json"),
      legacyIndexPath: join(options.dir, "legacy-auto-resume-index.json"),
      now: () => options.nowRef.ms,
      getConfig: () => options.configRef.cfg,
      isSettingsUsable: () => true,
      usageCache,
      cooldownStore,
      checkAntigravityNoCredits: async () => true,
    },
  );
  const defaultHealthyLocal = (): HostHealthSnapshot => ({
    serverId: "srv-local",
    label: "Local Host",
    isSelf: true,
    online: true,
    sampledAt: new Date(options.nowRef.ms).toISOString(),
    state: "ready",
    reason: "可用余量 7.0 核、8.0 GiB",
    hostRole: "auto",
    preferredForHeavy: false,
    hostNote: "",
    cpuCores: 12,
    loadAvg1m: 1.2,
    cpuBusyPct: 20,
    totalMemoryGiB: 24,
    availableMemoryGiB: 12,
    freeDiskGiB: 80,
    runningAgents: allAgents.size,
    worktree: { status: "ready", freeDiskGiB: 80 },
    headroom: { cpuCores: 7.0, memoryGiB: 8.0, processCpuCores: 0, processRssGiB: 0 },
    busyProcessMatches: [],
    resourceLocks: [],
    availableProviders: ["claude", "antigravity", "codex"],
    availableFamilies: ["claude", "better-paseo-antigravity", "codex"],
    readySubscriptionPools: [],
    disabledFamilies: [],
    providerFamilies: {
      claude: "claude",
      antigravity: "better-paseo-antigravity",
      codex: "codex",
    },
    eligibleForOffload: true,
    telemetrySource: "smart_router_rpc",
  });
  const clusterHealth = options.omitClusterHealth
    ? undefined
    : ({
        collectLocalHostHealth: async () => {
          if (typeof options.localHealth === "function") {
            return options.localHealth();
          }
          return {
            ...defaultHealthyLocal(),
            ...(options.localHealth ?? {}),
          };
        },
      } as unknown as ClusterHealthCollector);
  const rebound = new QuotaReboundCoordinator({
    statePath: join(options.dir, "quota-rebound-state.json"),
    now: () => options.nowRef.ms,
    getConfig: () => options.configRef.cfg,
    isSettingsUsable: () => true,
    cooldownStore,
    usageCache,
    clusterHealth,
    triggerAutoResumeWake: (api, req) => autoResume.triggerReboundWake(api, req),
    checkAntigravityNoCredits: async () => true,
  });
  const origObserve = rebound.observeSamples.bind(rebound);
  rebound.observeSamples = (samples, api, nowOverride) => {
    for (const s of samples) {
      if (!s.isConflicting && s.windows.length > 0) seedSample(s);
    }
    return origObserve(samples, api, nowOverride);
  };

  return {
    paseo,
    cooldownStore,
    usageCache,
    clusterHealth,
    autoResume,
    rebound,
    sentMessages,
    allAgents,
    seedSample,
    dispose: () => {
      rebound.dispose();
      autoResume.dispose();
      usageCache.dispose();
      cooldownStore.dispose();
    },
  };
}

describe("Cooldown self-healing thaw (H1–H6, M8)", () => {
  test("a change of account starts a new pair of thaw observations, including across reload", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-thaw-"));
    const file = join(dir, "cooldowns.json");
    let store = new CooldownStore(file);
    try {
      await store.setCooldown({
        provider: "codex", nowMs: NOW - MIN, untilMs: NOW + HOUR, reason: "weekly",
        trigger: "threshold", windowKind: "weekly", windowId: "weekly",
      });
      for (const [i, accountKey] of ["first", "second", "second"].entries()) {
        const sample = makeSample({
          provider: "codex", accountKey, observedAtMs: NOW + i, probeId: String(i),
          windows: [{ windowId: "weekly", label: "Weekly", windowKind: "weekly",
            usedPct: 10, remainingPct: 90, resetsAtMs: NOW + HOUR, durationSeconds: 604800 }],
        });
        const thawed = await store.observeSamplesForThaw([sample], { nowMs: NOW + i });
        expect(thawed.map((event) => event.accountKey)).toEqual(i === 2 ? ["second"] : []);
        store.dispose();
        store = new CooldownStore(file);
        expect(await store.listActive(NOW + i)).toHaveLength(i === 2 ? 0 : 1);
      }
    } finally {
      store.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("legacy Claude weekly cooldown requires two independent fresh post-setAt readings and restores routing + host-summary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-thaw-legacy-"));
    try {
      const cooldownPath = join(dir, "cooldowns.json");
      const setAtIso = "2026-12-24T23:52:15.498Z";
      const untilIso = "2026-12-25T05:52:15.498Z";
      await writeFile(
        cooldownPath,
        JSON.stringify({
          version: 1,
          entries: [
            {
              provider: "claude",
              untilIso,
              reason: "周额度已用满",
              setAt: setAtIso,
            },
          ],
        }),
        "utf8",
      );

      const store = new CooldownStore(cooldownPath);
      try {
        const weeklyReset = Date.parse("2026-12-27T21:00:00.000Z");
        const fiveHourReset = Date.parse("2026-12-25T06:40:00.000Z");

        // Pre-stop stale reading (observedAt <= setAt) MUST NOT count.
        expect(
          await store.observeSamplesForThaw(
            [
              makeSample({
                provider: "claude",
                probeId: "p-pre",
                observedAtMs: Date.parse(setAtIso) - 1_000,
                windows: [
                  { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 8, remainingPct: 92, resetsAtMs: weeklyReset, durationSeconds: 604800 },
                  { windowId: "five_hour", label: "Session", windowKind: "session", usedPct: 77, remainingPct: 23, resetsAtMs: fiveHourReset, durationSeconds: 18000 },
                ],
              }),
            ],
            { nowMs: NOW },
          ),
        ).toEqual([]);

        // Reading #1 (post-setAt, fresh): records pending confirmation, does NOT thaw yet.
        const t1 = NOW - 2 * MIN;
        expect(
          await store.observeSamplesForThaw(
            [
              makeSample({
                provider: "claude",
                probeId: "p-1",
                observedAtMs: t1,
                windows: [
                  { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 8, remainingPct: 92, resetsAtMs: weeklyReset, durationSeconds: 604800 },
                  { windowId: "five_hour", label: "Session", windowKind: "session", usedPct: 77, remainingPct: 23, resetsAtMs: fiveHourReset, durationSeconds: 18000 },
                ],
              }),
            ],
            { nowMs: NOW },
          ),
        ).toEqual([]);
        expect(await store.listActive(NOW)).toHaveLength(1);

        // Duplicate cached Paseo reading (identical observedAtMs): MUST NOT confirm.
        expect(
          await store.observeSamplesForThaw(
            [
              makeSample({
                provider: "claude",
                probeId: "p-dup",
                observedAtMs: t1,
                windows: [
                  { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 8, remainingPct: 92, resetsAtMs: weeklyReset, durationSeconds: 604800 },
                  { windowId: "five_hour", label: "Session", windowKind: "session", usedPct: 77, remainingPct: 23, resetsAtMs: fiveHourReset, durationSeconds: 18000 },
                ],
              }),
            ],
            { nowMs: NOW },
          ),
        ).toEqual([]);
        expect(await store.listActive(NOW)).toHaveLength(1);

        // Reading #2 (distinct probeId + strictly newer observedAtMs): thaws cleanly!
        const t2 = NOW - 30_000;
        const thawed = await store.observeSamplesForThaw(
          [
            makeSample({
              provider: "claude",
              probeId: "p-2",
              observedAtMs: t2,
              windows: [
                { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 8, remainingPct: 92, resetsAtMs: weeklyReset, durationSeconds: 604800 },
                { windowId: "five_hour", label: "Session", windowKind: "session", usedPct: 77, remainingPct: 23, resetsAtMs: fiveHourReset, durationSeconds: 18000 },
              ],
            }),
          ],
          { nowMs: NOW },
        );
        expect(thawed).toHaveLength(1);
        expect(thawed[0]).toMatchObject({ provider: "claude", windowKind: "weekly" });
        expect(await store.listActive(NOW)).toEqual([]);

        // Routing and host-summary immediately see Claude healthy again.
        const cfg = parseSmartRouterConfig({
          routes: [
            {
              id: "design",
              name: "Design",
              strategy: "priority",
              candidates: [
                { provider: "claude", model: "claude-opus-5-6", tier: "primary" },
                { provider: "antigravity", model: "gemini-4-neon", tier: "secondary" },
              ],
            },
          ],
        });
        const claudeReport = parseCliUsageJsonForTest(
          JSON.stringify([
            {
              id: "claude:acct-1",
              sourceId: "claude",
              successfulAt: new Date(t2).toISOString(),
              report: {
                status: "available",
                planLabel: "Pro",
                windows: [
                  { id: "five_hour", label: "Session", usedPct: 77, remainingPct: 23, resetsAt: new Date(fiveHourReset).toISOString(), durationSeconds: 18000 },
                  { id: "weekly", label: "Weekly", usedPct: 8, remainingPct: 92, resetsAt: new Date(weeklyReset).toISOString(), durationSeconds: 604800 },
                ],
              },
            },
          ]),
        )![0]!;
        const resolved = resolveSmartRoute({
          route: cfg.routes[0]!,
          policy: cfg.policy,
          reports: [claudeReport],
          cooldowns: store.peekActive(NOW),
          nowMs: NOW,
        });
        expect(resolved.ok && resolved.winner.provider).toBe("claude");

        const cache = new SmartRouterUsageCache({
          cooldownStore: store,
          statePath: join(dir, "state.json"),
          now: () => NOW,
          probeUsage: async () => [claudeReport],
          readProviderMeta: async () => [],
          readDisabledProviders: async () => new Set<string>(),
        });
        try {
          await cache.refreshUsage(null);
          const source = createSmartRouterUsageSource({
            getConfig: () => cfg,
            usageCache: cache,
            cooldownStore: store,
            now: () => NOW,
          });
          const [summary] = await source.discover({
            kind: "session",
            provider: "smart-router",
            model: "design",
            env: {},
          });
          const anthropicPref = summary?.report?.status === "available"
            ? summary.report.details?.find((d) => d.id === "preferred-native:anthropic")
            : null;
          expect(anthropicPref?.value).toContain("claude (healthy");
        } finally {
          cache.dispose();
        }
      } finally {
        store.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects 0% single glitch, local probe started before setAt, explicit_error same-cycle thaw, and non-whitelisted legacy reasons", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-thaw-guards-"));
    try {
      const store = new CooldownStore(join(dir, "cooldowns.json"));
      try {
        const setAt = NOW - 10 * MIN;
        const resetsAt = new Date(NOW + 20 * HOUR).toISOString();

        // 1. Threshold cooldown hit by 99 -> 0 -> 99 single glitch MUST NOT thaw.
        await store.setCooldown({
          provider: "claude",
          nowMs: setAt,
          untilMs: NOW + 5 * HOUR,
          reason: "周额度已用满",
          trigger: "threshold",
          windowKind: "weekly",
          windowId: "weekly",
          resetsAt,
        });
        await store.observeSamplesForThaw(
          [
            makeSample({
              provider: "claude",
              probeId: "glitch-0",
              observedAtMs: NOW - 3 * MIN,
              windows: [{ windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 0, remainingPct: 100, resetsAtMs: Date.parse(resetsAt), durationSeconds: 604800 }],
            }),
          ],
          { nowMs: NOW },
        );
        // Next reading bounces back to 99% -> resets pending confirmation.
        await store.observeSamplesForThaw(
          [
            makeSample({
              provider: "claude",
              probeId: "bounce-99",
              observedAtMs: NOW - 2 * MIN,
              windows: [{ windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 99, remainingPct: 1, resetsAtMs: Date.parse(resetsAt), durationSeconds: 604800 }],
            }),
          ],
          { nowMs: NOW },
        );
        // Another single 0% glitch still must NOT thaw.
        await store.observeSamplesForThaw(
          [
            makeSample({
              provider: "claude",
              probeId: "glitch-0-b",
              observedAtMs: NOW - 1 * MIN,
              windows: [{ windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 0, remainingPct: 100, resetsAtMs: Date.parse(resetsAt), durationSeconds: 604800 }],
            }),
          ],
          { nowMs: NOW },
        );
        expect(await store.listActive(NOW)).toHaveLength(1);

        // 2. Local direct probe started BEFORE setAt (even if finished after) MUST NOT confirm (H2).
        const localSetAt = NOW - 2 * MIN;
        await store.setCooldown({
          provider: "codex-slot",
          nowMs: localSetAt,
          untilMs: NOW + 4 * HOUR,
          reason: "周额度已用满",
          trigger: "threshold",
          windowKind: "weekly",
          windowId: "weekly",
        });
        await store.observeSamplesForThaw(
          [
            makeSample({
              provider: "codex-slot",
              sourceKind: "direct_probe",
              probeId: "pre-start-1",
              probeStartedAtMs: localSetAt - 5_000,
              observedAtMs: localSetAt + 10_000,
              windows: [{ windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 5, remainingPct: 95, resetsAtMs: Date.parse(resetsAt), durationSeconds: 604800 }],
            }),
            makeSample({
              provider: "codex-slot",
              sourceKind: "direct_probe",
              probeId: "pre-start-2",
              probeStartedAtMs: localSetAt - 1_000,
              observedAtMs: localSetAt + 20_000,
              windows: [{ windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 5, remainingPct: 95, resetsAtMs: Date.parse(resetsAt), durationSeconds: 604800 }],
            }),
          ],
          { nowMs: NOW },
        );
        expect((await store.listActive(NOW)).some((c) => c.provider === "codex-slot")).toBe(true);

        // 3. explicit_error cannot be downgraded to threshold AND cannot thaw on same resetsAt (H3).
        await store.setCooldown({
          provider: "codex",
          nowMs: setAt,
          untilMs: NOW + 4 * HOUR,
          reason: "触发上游限额或速率限制",
          trigger: "explicit_error",
          windowKind: "weekly",
          windowId: "weekly",
          resetsAt,
        });
        // Attempted threshold downgrade must be ignored.
        await store.setCooldown({
          provider: "codex",
          nowMs: setAt + 5_000,
          untilMs: NOW + 4 * HOUR,
          reason: "周额度已用满",
          trigger: "threshold",
          windowKind: "weekly",
          windowId: "weekly",
          resetsAt,
        });
        expect((await store.listActive(NOW)).find((c) => c.provider === "codex")?.trigger).toBe("explicit_error");
        // Two independent 5% readings with the SAME resetsAt must NOT thaw explicit_error!
        await store.observeSamplesForThaw(
          [
            makeSample({
              provider: "codex",
              probeId: "e1",
              observedAtMs: NOW - 2 * MIN,
              windows: [{ windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 5, remainingPct: 95, resetsAtMs: Date.parse(resetsAt), durationSeconds: 604800 }],
            }),
          ],
          { nowMs: NOW },
        );
        await store.observeSamplesForThaw(
          [
            makeSample({
              provider: "codex",
              probeId: "e2",
              observedAtMs: NOW - 1 * MIN,
              windows: [{ windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 5, remainingPct: 95, resetsAtMs: Date.parse(resetsAt), durationSeconds: 604800 }],
            }),
          ],
          { nowMs: NOW },
        );
        expect((await store.listActive(NOW)).some((c) => c.provider === "codex")).toBe(true);

        // 4. Non-whitelisted legacy reason NEVER auto-thaws (H4).
        await writeFile(
          join(dir, "legacy-non-wl.json"),
          JSON.stringify({
            version: 1,
            entries: [
              {
                provider: "claude",
                untilIso: new Date(NOW + 3 * HOUR).toISOString(),
                reason: "触发上游限额或速率限制",
                setAt: new Date(setAt).toISOString(),
              },
            ],
          }),
          "utf8",
        );
        const legacyStore = new CooldownStore(join(dir, "legacy-non-wl.json"));
        try {
          await legacyStore.observeSamplesForThaw(
            [
              makeSample({
                provider: "claude",
                probeId: "l1",
                observedAtMs: NOW - 2 * MIN,
                windows: [{ windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 5, remainingPct: 95, resetsAtMs: Date.parse(resetsAt), durationSeconds: 604800 }],
              }),
            ],
            { nowMs: NOW },
          );
          await legacyStore.observeSamplesForThaw(
            [
              makeSample({
                provider: "claude",
                probeId: "l2",
                observedAtMs: NOW - 1 * MIN,
                windows: [{ windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 5, remainingPct: 95, resetsAtMs: Date.parse(resetsAt), durationSeconds: 604800 }],
              }),
            ],
            { nowMs: NOW },
          );
          expect(await legacyStore.listActive(NOW)).toHaveLength(1);
        } finally {
          legacyStore.dispose();
        }
      } finally {
        store.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Antigravity 3p vs gemini cooldowns stay isolated, survive independently, and write longest protection last for rollback (H5, M8)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-agy-pools-"));
    try {
      const filePath = join(dir, "cooldowns.json");
      const store = new CooldownStore(filePath);
      try {
        const setAt = NOW - 10 * MIN;
        const longUntil = NOW + 5 * HOUR;
        const shortUntil = NOW + 1 * HOUR;
        await store.setCooldown({
          provider: "antigravity",
          nowMs: setAt,
          untilMs: longUntil,
          reason: "周额度已用满",
          trigger: "threshold",
          windowKind: "weekly",
          windowId: "3p-weekly",
          modelPool: "3p",
        });
        await store.setCooldown({
          provider: "antigravity",
          nowMs: setAt,
          untilMs: shortUntil,
          reason: "5h 窗口已用满",
          trigger: "threshold",
          windowKind: "session",
          windowId: "gemini-5h",
          modelPool: "gemini",
        });
        const both = await store.listActive(NOW);
        expect(both).toHaveLength(2);

        // Disk snapshot orders ascending by untilIso so older rollback readers overwrite with the longest cooldown (M8).
        const onDisk = JSON.parse(await readFile(filePath, "utf8")) as { entries: Array<{ untilIso: string }> };
        expect(onDisk.entries.map((e) => e.untilIso)).toEqual([
          new Date(shortUntil).toISOString(),
          new Date(longUntil).toISOString(),
        ]);

        // Gemini recovery thaws ONLY gemini-5h while leaving 3p-weekly active!
        const resets = NOW + 20 * HOUR;
        for (const [idx, obs] of [NOW - 2 * MIN, NOW - 1 * MIN].entries()) {
          await store.observeSamplesForThaw(
            [
              makeSample({
                provider: "antigravity",
                sourceKind: "antigravity",
                probeId: `agy-${idx}`,
                probeStartedAtMs: obs,
                observedAtMs: obs,
                windows: [
                  { windowId: "gemini-weekly", label: "Gemini · weekly", windowKind: "weekly", modelPool: "gemini", usedPct: 1, remainingPct: 99, resetsAtMs: resets, durationSeconds: 604800 },
                  { windowId: "gemini-5h", label: "Gemini · 5h", windowKind: "session", modelPool: "gemini", usedPct: 4, remainingPct: 96, resetsAtMs: NOW + 2 * HOUR, durationSeconds: 18000 },
                  { windowId: "3p-weekly", label: "3p · weekly", windowKind: "weekly", modelPool: "3p", usedPct: 96, remainingPct: 4, resetsAtMs: resets, durationSeconds: 604800 },
                  { windowId: "3p-5h", label: "3p · 5h", windowKind: "session", modelPool: "3p", usedPct: 4, remainingPct: 96, resetsAtMs: NOW + 2 * HOUR, durationSeconds: 18000 },
                ],
              }),
            ],
            { nowMs: NOW },
          );
        }
        const remaining = await store.listActive(NOW);
        expect(remaining).toHaveLength(1);
        expect(remaining[0]).toMatchObject({ provider: "antigravity", modelPool: "3p", windowId: "3p-weekly" });

        // appliesToModel + partitionSameFamilyTargets + ClusterHealth all respect pool isolation!
        expect(appliesToModel(remaining[0]!, "antigravity", "gemini-4-neon")).toBe(false);
        expect(appliesToModel(remaining[0]!, "antigravity", "claude-opus-5-5")).toBe(true);
        expect(appliesToModel(remaining[0]!, "antigravity", null)).toBe(true);

        const part = partitionSameFamilyTargets({
          evaluated: [
            {
              provider: "antigravity",
              baseFamily: "better-paseo-antigravity",
              inRoutes: true,
              routeRank: 0,
              evaluation: {
                candidate: { provider: "antigravity", model: "gemini-4-neon", tier: "primary", enabled: true },
                index: 0,
                status: "healthy",
                baseFamily: "better-paseo-antigravity",
                isMetered: false,
                weeklyUsedPct: 1,
                weeklyRemainingPct: 99,
                weeklyResetsAt: new Date(resets).toISOString(),
                hoursToReset: 20,
                sessionUsedPct: 4,
                sessionRemainingPct: 96,
                isExpiring: true,
                burnUrgency: 4.95,
                skipReason: null,
                quotaSummary: "周余 99%",
              },
            },
          ],
          baseFamily: "better-paseo-antigravity",
          reports: [],
          metaMap: new Map(),
          cooldowns: remaining,
          nowMs: NOW,
          requestedModel: "gemini-4-neon",
          getSlotAccountIdentity: () => ({ accountId: "agy-acct", accountLabel: null }),
        });
        expect(part.eligible.map((e) => e.provider)).toEqual(["antigravity"]);

        const cache = new SmartRouterUsageCache({
          cooldownStore: store,
          statePath: join(dir, "state.json"),
          now: () => NOW,
          probeUsage: async () => [],
          readProviderMeta: async () => [],
          readDisabledProviders: async () => new Set<string>(),
        });
        try {
          await cache.getHostProviders(
            {
              providers: {
                snapshot: async () => ({
                  entries: [{ provider: "antigravity", available: true, models: [{ id: "gemini-4-neon" }] }],
                }),
              },
            } as never,
            { forceRefresh: true },
          );
          const health = await new ClusterHealthCollector().collectLocalHostHealth({
            config: parseSmartRouterConfig({}),
            paseo: null,
            usageCache: cache,
            cooldownStore: store,
            nowMs: NOW,
          });
          expect(health.availableProviders).toContain("antigravity");
        } finally {
          cache.dispose();
        }
      } finally {
        store.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Pure rebound state machine, anti-spike & strict admission (C1, C3, H6, M2, M3)", () => {
  const cfg = parseSmartRouterConfig({});
  const reboundPolicy = cfg.recovery.quotaRebound;

  test("rejects 8->99->8->8 upward glitch, 99->0->99 downward glitch, and out-of-range/inconsistent percentages", () => {
    const resets = NOW + 45 * HOUR;
    // Inconsistent percentages rejected during canonicalization.
    expect(
      canonicalizeWindowEvidence({
        provider: "claude",
        windows: [
          { id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 10, resetsAt: new Date(resets).toISOString(), durationSeconds: 604800 },
          { id: "five_hour", label: "5h", usedPct: 105, remainingPct: -5, resetsAt: null, durationSeconds: 18000 },
        ],
      }),
    ).toEqual([]);

    // 8 -> 8 (confirmed baseline) -> 99 (single spike) -> 8 -> 8 MUST NEVER fire rebound!
    const mkWin = (usedPct: number) => ({
      windowId: "weekly",
      label: "Weekly",
      windowKind: "weekly" as const,
      usedPct,
      remainingPct: 100 - usedPct,
      resetsAtMs: resets,
      durationSeconds: 604800,
    });

    let rec = undefined;
    const seq = [8, 8, 99, 8, 8];
    const events = [];
    for (let i = 0; i < seq.length; i += 1) {
      const res = stepWindowReboundState({
        existing: rec,
        provider: "claude",
        accountKey: "acct:1",
        window: mkWin(seq[i]!),
        observedAtMs: NOW + i * 3 * MIN,
        probeId: `p-${i}`,
        refreshSeq: i + 1,
        nowMs: NOW + i * 3 * MIN,
        reboundPolicy,
        cutoffPct: 98,
      });
      rec = res.next;
      if (res.confirmed) events.push(res.confirmed);
    }
    expect(events).toEqual([]);
    expect(rec?.highWaterUsedPct).toBe(8);

    // 99 -> 99 (confirmed high-water) -> 0 (glitch) -> 99 -> 0 (single) MUST NEVER fire rebound!
    let rec2 = undefined;
    const seq2 = [99, 99, 0, 99, 0];
    const events2 = [];
    for (let i = 0; i < seq2.length; i += 1) {
      const res = stepWindowReboundState({
        existing: rec2,
        provider: "claude",
        accountKey: "acct:1",
        window: mkWin(seq2[i]!),
        observedAtMs: NOW + i * 3 * MIN,
        probeId: `q-${i}`,
        refreshSeq: i + 1,
        nowMs: NOW + i * 3 * MIN,
        reboundPolicy,
        cutoffPct: 98,
      });
      rec2 = res.next;
      if (res.confirmed) events2.push(res.confirmed);
    }
    expect(events2).toEqual([]);
    expect(rec2?.highWaterUsedPct).toBe(99);
  });

  test("only this account's unexpired early reset relaxes the weekly stop, never the short stop", () => {
    const { policy } = parseSmartRouterConfig({
      policy: { codexFast: {
        earlyResetAt: new Date(NOW).toISOString(),
        earlyResetDeclaredAt: new Date(NOW - HOUR).toISOString(),
      } },
    });
    const reboundedAfterDeclaredAtKeys = new Set([windowStateKey("codex", "reset", "weekly")]);
    for (const accountKey of ["reset", "waiting"]) {
      for (const [weekly, short, ordinary, expiring] of [
        [94, 94, true, true], [95, 94, false, true], [97, 94, false, true],
        [98, 94, false, false], [94, 95, false, false], [97, 95, false, false],
      ] as const) {
        const observed = [-1, 0, 1].map((offset) => {
          const sample = makeSample({
            provider: "codex", accountKey, observedAtMs: NOW - MIN, probeId: "sample",
            windows: [
              { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: weekly,
                remainingPct: 100 - weekly, resetsAtMs: NOW + 100 * HOUR, durationSeconds: 604800 },
              { windowId: "five_hour", label: "Session", windowKind: "session", usedPct: short,
                remainingPct: 100 - short, resetsAtMs: NOW + HOUR, durationSeconds: 18000 },
            ],
          });
          return evaluateStrictSubscriptionAdmission({
            provider: "codex", model: null, policy, sample, nowMs: NOW + offset, reboundedAfterDeclaredAtKeys,
          }).admitted;
        });
        expect(observed, JSON.stringify({ accountKey, weekly, short })).toEqual([
          accountKey === "waiting" ? expiring : ordinary, ordinary, ordinary,
        ]);
      }
    }
  });

  test("strict admission enforces whole-slot credits exclusion, 95%/98% stop lines, and window capability completeness", () => {
    const normalReset = NOW + 100 * HOUR;
    const expiringReset = NOW + 24 * HOUR;
    const fiveHourReset = NOW + 3 * HOUR;

    const baseSample = makeSample({
      provider: "codex",
      probeId: "a1",
      observedAtMs: NOW - 30_000,
      windows: [
        { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 95, remainingPct: 5, resetsAtMs: normalReset, durationSeconds: 604800 },
      ],
    });
    // Normal window: 95% blocked, 94.9% admitted (ProLite single-window allowed when 5h never seen).
    expect(
      evaluateStrictSubscriptionAdmission({
        provider: "codex",
        model: "gpt-6.3-astra",
        sample: baseSample,
        policy: cfg.policy,
        nowMs: NOW,
      }).admitted,
    ).toBe(false);
    expect(
      evaluateStrictSubscriptionAdmission({
        provider: "codex",
        model: "gpt-6.3-astra",
        sample: { ...baseSample, windows: [{ ...baseSample.windows[0]!, usedPct: 94.9, remainingPct: 5.1 }] },
        policy: cfg.policy,
        nowMs: NOW,
      }).admitted,
    ).toBe(true);

    // If account previously emitted five_hour and it suddenly vanished -> fail closed (H6)!
    expect(
      evaluateStrictSubscriptionAdmission({
        provider: "codex",
        model: "gpt-6.3-astra",
        sample: { ...baseSample, windows: [{ ...baseSample.windows[0]!, usedPct: 20, remainingPct: 80 }] },
        policy: cfg.policy,
        capabilities: { hasFiveHourWindow: true, hasWeeklyWindow: true, hasMonthlyWindow: false, hasGeminiPool: false, hasPartnerPool: false, updatedAtMs: NOW },
        nowMs: NOW,
      }),
    ).toMatchObject({ admitted: false, reason: "missing_expected_five_hour_window" });

    // Expiring window: 96% admitted, 98% blocked.
    const expSample = {
      ...baseSample,
      windows: [{ ...baseSample.windows[0]!, usedPct: 96, remainingPct: 4, resetsAtMs: expiringReset }],
    };
    expect(
      evaluateStrictSubscriptionAdmission({
        provider: "codex",
        model: "gpt-6.3-astra",
        sample: expSample,
        policy: { ...cfg.policy, expiringWindowHours: 48 },
        nowMs: NOW,
      }),
    ).toMatchObject({ admitted: true, isExpiring: true });
    expect(
      evaluateStrictSubscriptionAdmission({
        provider: "codex",
        model: "gpt-6.3-astra",
        sample: { ...expSample, windows: [{ ...expSample.windows[0]!, usedPct: 98, remainingPct: 2 }] },
        policy: { ...cfg.policy, expiringWindowHours: 48 },
        nowMs: NOW,
      }).admitted,
    ).toBe(false);

    // Whole-slot allowCreditsBurn: true exclusion even when weekly is low (C1)!
    expect(
      evaluateStrictSubscriptionAdmission({
        provider: "codex",
        model: "gpt-6.3-astra",
        sample: { ...baseSample, windows: [{ ...baseSample.windows[0]!, usedPct: 10, remainingPct: 90 }] },
        policy: cfg.policy,
        providerControls: { codex: { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" } },
        nowMs: NOW,
      }),
    ).toMatchObject({ admitted: false, reason: "credits_burn_slot_excluded" });

    // Claude model-specific window (seven_day_opus exhausted while global weekly healthy) denies opus, admits sonnet!
    const claudeSample = makeSample({
      provider: "claude",
      probeId: "c1",
      observedAtMs: NOW - 30_000,
      windows: [
        { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 10, remainingPct: 90, resetsAtMs: normalReset, durationSeconds: 604800 },
        { windowId: "seven_day_opus", label: "Opus", windowKind: "weekly", usedPct: 96, remainingPct: 4, resetsAtMs: normalReset, durationSeconds: 604800 },
        { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 20, remainingPct: 80, resetsAtMs: fiveHourReset, durationSeconds: 18000 },
      ],
    });
    expect(
      evaluateStrictSubscriptionAdmission({
        provider: "claude",
        model: "claude-opus-5-6",
        sample: claudeSample,
        policy: cfg.policy,
        nowMs: NOW,
      }).admitted,
    ).toBe(false);
    expect(
      evaluateStrictSubscriptionAdmission({
        provider: "claude",
        model: "claude-sonnet-5",
        sample: claudeSample,
        policy: cfg.policy,
        nowMs: NOW,
      }).admitted,
    ).toBe(true);
  });
});

describe("End-to-end rebound coordinator: Priority 1, Priority 2, cross-window, restart, and credits/brake guards", () => {
  test("persists pendingRebound across restart, wakes authorized Priority 1 wait session, and sends 1 deduplicated Priority 2 Manager wake", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-e2e-rebound-"));
    try {
      const nowRef = { ms: NOW };
      const acctKey = "acct:claude-main";
      const cfg = parseSmartRouterConfig({
        cluster: { maxRunningAgents: 4 },
        recovery: {
          enabled: true,
          quotaRebound: {
            enabled: true,
            managerWakeEnabled: true,
            managerTargets: [{ botMatch: "Primary Manager", agentId: "bot-manager-alpha", families: ["anthropic"] }],
          },
        },
      });
      const configRef = { cfg };

      const pausedWaitAgent = {
        id: "agent-paused-1",
        workspaceId: "ws-1",
        provider: "claude",
        model: "claude-opus-5-6",
        status: "idle",
        title: "Paused Design Task",
        cwd: "/tmp/repo",
        archivedAt: null,
        background: false,
        internal: false,
        activeTurn: null,
        lastUserMessageAt: new Date(NOW - HOUR).toISOString(),
        labels: {},
        metadata: {
          [AUTO_RESUME_METADATA_KEY]: {
            jobId: "job-wake-1",
            stopTurnId: "turn-1",
            mode: "wait",
            provider: "claude",
            model: "claude-opus-5-6",
            windowId: "weekly",
            windowLabel: "Weekly",
            windowKind: "weekly",
            reasonMessage: "Weekly limit reached",
            stoppedAt: new Date(NOW - 3 * HOUR).toISOString(),
            dueAt: new Date(NOW + 25 * MIN).toISOString(),
            resetAt: new Date(NOW + 22 * MIN).toISOString(),
            baseline: new Date(NOW - HOUR).toISOString(),
            attempts: 0,
            maxAttempts: 3,
            verifyChecks: 0,
            lastSentAt: null,
            status: "waiting",
            statusNote: "Waiting",
            delegatedBot: null,
            accountKey: acctKey,
          },
        } as Record<string, unknown>,
      };

      // Legacy job lacking accountKey MUST NOT be early-woken (H7).
      const legacyNoAcctAgent = {
        ...pausedWaitAgent,
        id: "agent-legacy-no-acct",
        metadata: {
          [AUTO_RESUME_METADATA_KEY]: {
            ...(pausedWaitAgent.metadata[AUTO_RESUME_METADATA_KEY] as Record<string, unknown>),
            jobId: "job-legacy",
            accountKey: null,
          },
        } as Record<string, unknown>,
      };

      const idleBot = {
        id: "bot-manager-alpha",
        workspaceId: "ws-bot",
        provider: "antigravity",
        model: "gemini-4-neon",
        status: "idle",
        title: "Primary Manager",
        cwd: "/tmp/bot",
        archivedAt: null,
        background: false,
        internal: false,
        activeTurn: null,
        labels: {},
        metadata: { "personal-assistants.bot-id": "primary" },
      };

      const env1 = makeReboundMockEnv({
        dir,
        nowRef,
        configRef,
        agents: [pausedWaitAgent, legacyNoAcctAgent],
        botAgent: idleBot,
      });

      const resetsAtMs = NOW + 45 * HOUR;
      const fiveHourReset = NOW + 3 * HOUR;
      const mkClaude = (probeId: string, observedAtMs: number, weeklyUsed: number, sessionUsed = 20) =>
        makeSample({
          provider: "claude",
          accountKey: acctKey,
          probeId,
          observedAtMs,
          windows: [
            { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: weeklyUsed, remainingPct: 100 - weeklyUsed, resetsAtMs, durationSeconds: 604800 },
            { windowId: "five_hour", label: "Session", windowKind: "session", usedPct: sessionUsed, remainingPct: 100 - sessionUsed, resetsAtMs: fiveHourReset, durationSeconds: 18000 },
          ],
        });

      // Establish confirmed high-water at 96% (2 polls), then Reading #1 of rebound at 8%.
      await env1.rebound.observeSamples([mkClaude("p1", NOW - 9 * MIN, 96)], env1.paseo, NOW - 9 * MIN);
      await env1.rebound.observeSamples([mkClaude("p2", NOW - 6 * MIN, 96)], env1.paseo, NOW - 6 * MIN);
      const r1 = await env1.rebound.observeSamples([mkClaude("p3", NOW - 3 * MIN, 8)], env1.paseo, NOW - 3 * MIN);
      expect(r1.rebounded).toEqual([]);
      await env1.rebound.flushForTest();
      expect(env1.sentMessages).toEqual([]);
      env1.dispose();

      // Simulate plugin restart! Reload coordinator from disk, attach autoResume, send Reading #2 at 8%.
      const env2 = makeReboundMockEnv({
        dir,
        nowRef,
        configRef,
        agents: [pausedWaitAgent, legacyNoAcctAgent],
        botAgent: idleBot,
      });
      try {
        await env2.autoResume.recover(env2.paseo);
        const r2 = await env2.rebound.observeSamples([mkClaude("p4", NOW - 10_000, 8)], env2.paseo, NOW);
        expect(r2.rebounded).toHaveLength(1);
        expect(r2.rebounded[0]).toMatchObject({
          provider: "claude",
          reboundKind: "early_rebound",
          dropPp: 88,
          remainingPct: 92,
        });
        await env2.rebound.flushForTest();

        // Priority 1 woke pausedWaitAgent with idempotent messageId, did NOT wake legacyNoAcctAgent.
        const p1Msgs = env2.sentMessages.filter((m) => m.agentId === "agent-paused-1");
        expect(p1Msgs).toHaveLength(1);
        expect(p1Msgs[0]?.messageId).toBe(buildAutoResumeMessageId("job-wake-1", 1));
        expect(env2.sentMessages.some((m) => m.agentId === "agent-legacy-no-acct")).toBe(false);

        // Priority 2 sent strictly ONE Manager wakeup to idle Primary Manager with objective headroom (no X/<max> slot cap).
        const p2Msgs = env2.sentMessages.filter((m) => m.agentId === "bot-manager-alpha");
        expect(p2Msgs).toHaveLength(1);
        expect(p2Msgs[0]?.text).toContain("[配额回血事件]");
        expect(p2Msgs[0]?.text).toContain("当前活跃会话 1");
        expect(p2Msgs[0]?.text).not.toContain("当前活跃会话 1/4");
        expect(p2Msgs[0]?.text).toContain("客观硬件余量");
        expect(p2Msgs[0]?.text).toContain("smart-router.noCreditsBurn: true");

        // 3rd poll at 8% does NOT re-trigger rebound or duplicate Manager wake!
        nowRef.ms = NOW + 3 * MIN;
        await env2.rebound.observeSamples([mkClaude("p5", NOW + 2 * MIN, 8)], env2.paseo, NOW + 3 * MIN);
        await env2.rebound.flushForTest();
        expect(env2.sentMessages.filter((m) => m.agentId === "bot-manager-alpha")).toHaveLength(1);
      } finally {
        env2.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("cross-window deferral: weekly rebound with 5h exhausted suppresses dispatch until 5h recovers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-cross-win-"));
    try {
      const nowRef = { ms: NOW };
      const acctKey = "acct:claude-cross";
      const cfg = parseSmartRouterConfig({
        cluster: { maxRunningAgents: 4 },
        recovery: {
          enabled: true,
          quotaRebound: {
            enabled: true,
            managerWakeEnabled: true,
            managerTargets: [{ botMatch: "Primary Manager", agentId: "bot-manager-alpha" }],
          },
        },
      });
      const idleBot = {
        id: "bot-manager-alpha",
        workspaceId: "ws-bot",
        provider: "antigravity",
        model: "gemini-4-neon",
        status: "idle",
        title: "Primary Manager",
        cwd: "/tmp/bot",
        archivedAt: null,
        background: false,
        internal: false,
        activeTurn: null,
        labels: {},
        metadata: { "personal-assistants.bot-id": "primary" },
      };
      const env = makeReboundMockEnv({ dir, nowRef, configRef: { cfg }, botAgent: idleBot });
      try {
        const resetsAtMs = NOW + 40 * HOUR;
        const fiveHourReset = NOW + 2 * HOUR;
        const mk = (id: string, ts: number, wk: number, sh: number) =>
          makeSample({
            provider: "claude",
            accountKey: acctKey,
            probeId: id,
            observedAtMs: ts,
            windows: [
              { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: wk, remainingPct: 100 - wk, resetsAtMs, durationSeconds: 604800 },
              { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: sh, remainingPct: 100 - sh, resetsAtMs: fiveHourReset, durationSeconds: 18000 },
            ],
          });

        await env.rebound.observeSamples([mk("1", NOW - 12 * MIN, 95, 100)], env.paseo, NOW - 12 * MIN);
        await env.rebound.observeSamples([mk("2", NOW - 9 * MIN, 95, 100)], env.paseo, NOW - 9 * MIN);
        await env.rebound.observeSamples([mk("3", NOW - 6 * MIN, 10, 100)], env.paseo, NOW - 6 * MIN);
        await env.rebound.observeSamples([mk("4", NOW - 3 * MIN, 10, 100)], env.paseo, NOW - 3 * MIN);
        await env.rebound.flushForTest();
        // Weekly rebounded while 5h = 100% -> MUST NOT wake Manager yet!
        expect(env.sentMessages).toEqual([]);

        // Later 5h recovers to 15% -> deferred wake re-evaluates and wakes Manager ONCE!
        await env.rebound.observeSamples([mk("5", NOW - 10_000, 10, 15)], env.paseo, NOW);
        await env.rebound.flushForTest();
        expect(env.sentMessages.filter((m) => m.agentId === "bot-manager-alpha")).toHaveLength(1);
      } finally {
        env.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("blocks Priority 2 on busy Manager, objective CPU/RAM/disk/worktree pressure, normal 7d reset, qualityBrake=2, allowCreditsBurn, and ignores deprecated maxRunningAgents", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-p2-guards-"));
    try {
      const nowRef = { ms: NOW };
      const brakePath = join(dir, "quality-brake.json");
      await writeFile(brakePath, JSON.stringify({ consecutiveDiscards: 2 }), "utf8");

      const baseCfg = (extra: Partial<SmartRouterConfig["recovery"]["quotaRebound"]> = {}) =>
        parseSmartRouterConfig({
          cluster: { maxRunningAgents: 2, maxCpuBusyPct: 75, minAvailableMemoryGiB: 4, minFreeDiskGiB: 15 },
          recovery: {
            enabled: true,
            quotaRebound: {
              enabled: true,
              managerWakeEnabled: true,
              managerTargets: [{ botMatch: "Primary Manager", agentId: "bot-manager-alpha" }],
              ...extra,
            },
          },
        });

      const runScenario = async (opts: {
        cfg: SmartRouterConfig;
        botStatus?: string;
        botWaitingOn?: number;
        botBackgroundWork?: { count: number; runningCount?: number };
        botProvider?: string;
        extraRunningAgents?: number;
        resetsAtMs?: number;
        prevResetsAtMs?: number;
        sendBotError?: Error | null;
        checkAntigravityNoCredits?: boolean;
        seedBotEvidence?: boolean;
        localHealth?: Partial<HostHealthSnapshot> | (() => HostHealthSnapshot | null | Promise<HostHealthSnapshot | null>);
        omitClusterHealth?: boolean;
        onPreSendHealthProbe?: (ctx: { botAgent: Record<string, unknown> }) => Promise<void> | void;
      }) => {
        const subDir = await mkdtemp(join(dir, "case-"));
        const botAgentObj: Record<string, unknown> = {
          id: "bot-manager-alpha",
          workspaceId: "ws-bot",
          provider: opts.botProvider ?? "antigravity",
          model: "gemini-4-neon",
          status: opts.botStatus ?? "idle",
          title: "Primary Manager",
          cwd: "/tmp/bot",
          archivedAt: null,
          background: false,
          internal: false,
          activeTurn: opts.botStatus === "running" ? { turnId: "t-live" } : null,
          waitingOn: opts.botWaitingOn ?? 0,
          localWaitingOn: opts.botWaitingOn ?? 0,
          ...(opts.botBackgroundWork ? { backgroundWork: opts.botBackgroundWork } : {}),
          labels: {},
          metadata: { "personal-assistants.bot-id": "primary" },
        };
        let healthCallCount = 0;
        const baseLocalHealth = opts.localHealth;
        const wrappedLocalHealth = opts.onPreSendHealthProbe
          ? async () => {
              healthCallCount += 1;
              if (healthCallCount === 2) {
                await opts.onPreSendHealthProbe!({ botAgent: botAgentObj });
              }
              if (typeof baseLocalHealth === "function") return baseLocalHealth();
              return {
                serverId: "srv-local",
                label: "Local Host",
                isSelf: true,
                online: true,
                sampledAt: new Date(nowRef.ms).toISOString(),
                state: "ready" as const,
                reason: "可用余量 7.0 核、8.0 GiB",
                hostRole: "auto" as const,
                preferredForHeavy: false,
                hostNote: "",
                cpuCores: 12,
                loadAvg1m: 1.2,
                cpuBusyPct: 20,
                totalMemoryGiB: 24,
                availableMemoryGiB: 12,
                freeDiskGiB: 80,
                runningAgents: 0,
                worktree: { status: "ready" as const, freeDiskGiB: 80 },
                headroom: { cpuCores: 7.0, memoryGiB: 8.0, processCpuCores: 0, processRssGiB: 0 },
                busyProcessMatches: [],
                resourceLocks: [],
                availableProviders: ["claude", "antigravity", "codex"],
                availableFamilies: ["claude", "better-paseo-antigravity", "codex"] as const,
                readySubscriptionPools: [],
                disabledFamilies: [] as const,
                providerFamilies: {
                  claude: "claude" as const,
                  antigravity: "better-paseo-antigravity" as const,
                  codex: "codex" as const,
                },
                eligibleForOffload: true,
                telemetrySource: "smart_router_rpc" as const,
                ...(baseLocalHealth ?? {}),
              };
            }
          : baseLocalHealth;
        const env = makeReboundMockEnv({
          dir: subDir,
          nowRef,
          configRef: { cfg: opts.cfg },
          extraRunningAgents: opts.extraRunningAgents ?? 0,
          sendBotError: opts.sendBotError ?? null,
          seedBotEvidence: opts.seedBotEvidence,
          localHealth: wrappedLocalHealth,
          omitClusterHealth: opts.omitClusterHealth,
          botAgent: botAgentObj,
        });
        try {
          const prevReset = opts.prevResetsAtMs ?? NOW + 45 * HOUR;
          const nextReset = opts.resetsAtMs ?? NOW + 45 * HOUR;
          const mk = (id: string, ts: number, wk: number, r: number) =>
            makeSample({
              provider: "claude",
              accountKey: "acct:guard",
              probeId: id,
              observedAtMs: ts,
              windows: [
                { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: wk, remainingPct: 100 - wk, resetsAtMs: r, durationSeconds: 604800 },
                { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 10, remainingPct: 90, resetsAtMs: NOW + 3 * HOUR, durationSeconds: 18000 },
              ],
            });
          await env.rebound.observeSamples([mk("1", NOW - 9 * MIN, 95, prevReset)], env.paseo, NOW - 9 * MIN);
          await env.rebound.observeSamples([mk("2", NOW - 6 * MIN, 95, prevReset)], env.paseo, NOW - 6 * MIN);
          await env.rebound.observeSamples([mk("3", NOW - 3 * MIN, 5, nextReset)], env.paseo, NOW - 3 * MIN);
          await env.rebound.observeSamples([mk("4", NOW - 10_000, 5, nextReset)], env.paseo, NOW);
          await env.rebound.flushForTest();
          const stateRaw = await readFile(join(subDir, "quota-rebound-state.json"), "utf8").catch(() => "{}");
          return {
            sent: env.sentMessages.length,
            messages: env.sentMessages.map((m) => m.text),
            state: JSON.parse(stateRaw) as { deliveries?: Record<string, { status: string }> },
          };
        } finally {
          env.dispose();
        }
      };

      // 1. Busy Manager refused (never queue stale wake).
      expect((await runScenario({ cfg: baseCfg(), botStatus: "running" })).sent).toBe(0);
      // 2a. High active count (6 running > legacy maxRunningAgents 2) WITH healthy CPU/RAM/disk still wakes and prints no /2 ceiling!
      const highCountRes = await runScenario({ cfg: baseCfg(), extraRunningAgents: 6 });
      expect(highCountRes.sent).toBe(1);
      expect(highCountRes.messages[0]).toContain("当前活跃会话 6");
      expect(highCountRes.messages[0]).not.toContain("6/2");
      expect(highCountRes.messages[0]).toContain("CPU 20%");
      expect(highCountRes.messages[0]).toContain("可用内存 12.0 GiB");
      // 1b. Idle Manager holding control-plane waitingOn/backgroundWork IS woken (decoupled from worker waits).
      expect(
        (await runScenario({
          cfg: baseCfg(),
          botStatus: "idle",
          botWaitingOn: 1,
          botBackgroundWork: { count: 1 },
        })).sent,
      ).toBe(1);
      // 2b. Real CPU, RAM, disk, worktree, incomplete telemetry, degraded state, or missing collector fails closed!
      expect((await runScenario({ cfg: baseCfg(), localHealth: { cpuBusyPct: 80 } })).sent).toBe(0);
      expect((await runScenario({ cfg: baseCfg(), localHealth: { availableMemoryGiB: 2.5 } })).sent).toBe(0);
      expect((await runScenario({ cfg: baseCfg(), localHealth: { freeDiskGiB: 10 } })).sent).toBe(0);
      expect((await runScenario({ cfg: baseCfg(), localHealth: { worktree: { status: "unmounted", freeDiskGiB: null } } })).sent).toBe(0);
      expect((await runScenario({ cfg: baseCfg(), localHealth: { worktree: undefined } })).sent).toBe(0);
      expect((await runScenario({ cfg: baseCfg(), localHealth: { headroom: undefined } })).sent).toBe(0);
      expect((await runScenario({ cfg: baseCfg(), localHealth: { cpuCores: null } })).sent).toBe(0);
      expect((await runScenario({ cfg: baseCfg(), localHealth: { state: "resource_pressure" } })).sent).toBe(0);
      expect((await runScenario({ cfg: baseCfg(), omitClusterHealth: true })).sent).toBe(0);
      // 2c. Pre-send race: Manager becoming running OR quality brake tripping during hardware probe cancels send and releases durable claim.
      const raceBusy = await runScenario({
        cfg: baseCfg(),
        onPreSendHealthProbe: ({ botAgent }) => {
          botAgent.status = "running";
          botAgent.activeTurn = { turnId: "t-race" };
        },
      });
      expect(raceBusy.sent).toBe(0);
      expect(Object.keys(raceBusy.state.deliveries ?? {})).toEqual([]);
      const liveBrakePath = join(dir, "live-race-brake.json");
      await writeFile(liveBrakePath, JSON.stringify({ consecutiveDiscards: 0 }), "utf8");
      const raceBrake = await runScenario({
        cfg: baseCfg({ qualityBrakePath: liveBrakePath }),
        onPreSendHealthProbe: async () => {
          await writeFile(liveBrakePath, JSON.stringify({ consecutiveDiscards: 2 }), "utf8");
        },
      });
      expect(raceBrake.sent).toBe(0);
      expect(Object.keys(raceBrake.state.deliveries ?? {})).toEqual([]);
      // 3. Normal 7-day reset (168h left -> 0.56%/h < 0.80%/h baseline) suppressed.
      expect(
        (await runScenario({ cfg: baseCfg(), prevResetsAtMs: NOW - HOUR, resetsAtMs: NOW + 168 * HOUR })).sent,
      ).toBe(0);
      // 4. Quality brake tripped (consecutiveDiscards = 2).
      expect((await runScenario({ cfg: baseCfg({ qualityBrakePath: brakePath }) })).sent).toBe(0);
      // 5. Missing/unreadable quality brake file fails closed.
      expect((await runScenario({ cfg: baseCfg({ qualityBrakePath: join(dir, "missing.json") }) })).sent).toBe(0);
      // 6. Manager running on an allowCreditsBurn: true provider blocked (C2).
      const creditsBotCfg = parseSmartRouterConfig({
        ...baseCfg(),
        providerControls: {
          "codex-credits": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
        },
      });
      expect((await runScenario({ cfg: creditsBotCfg, botProvider: "codex-credits" })).sent).toBe(0);
      // 6b. Manager missing execution usage evidence fails closed (F2).
      expect((await runScenario({ cfg: baseCfg(), seedBotEvidence: false })).sent).toBe(0);
      // 7. Send error marks delivery `uncertain` and never resends (H10).
      const errRes = await runScenario({ cfg: baseCfg(), sendBotError: new Error("timeout") });
      expect(errRes.sent).toBe(0);
      expect(Object.values(errRes.state.deliveries ?? {})[0]?.status).toBe("uncertain");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each(["opt-in", "known", "revoked", "clear"])("rebound respects credit isolation with missing balances: %s", async (state) => {
    const provider = state === "opt-in" ? "claude" : "codex";
    const model = state === "opt-in" ? "claude-opus-5-6" : "gpt-6.3-astra";
    const dir = await mkdtemp(join(tmpdir(), "sr-c4-revoke-"));
    try {
      const nowRef = { ms: NOW };
      const acctKey = "acct:revoke-1";
      const cfg = parseSmartRouterConfig({
        recovery: { enabled: true, quotaRebound: { enabled: true } },
      });
      const configRef = { cfg };
      const agent = {
        id: "agent-revoke",
        workspaceId: "ws-1",
        provider,
        model,
        status: "idle",
        title: "Task",
        cwd: "/tmp/repo",
        archivedAt: null,
        background: false,
        internal: false,
        activeTurn: null,
        lastUserMessageAt: new Date(NOW - HOUR).toISOString(),
        labels: {},
        metadata: {
          [AUTO_RESUME_METADATA_KEY]: {
            jobId: "job-rev",
            stopTurnId: "turn-1",
            mode: "wait",
            provider,
            model,
            windowId: "weekly",
            windowLabel: "Weekly",
            windowKind: "weekly",
            reasonMessage: "Weekly limit reached",
            stoppedAt: new Date(NOW - 3 * HOUR).toISOString(),
            dueAt: new Date(NOW + 25 * MIN).toISOString(),
            resetAt: new Date(NOW + 22 * MIN).toISOString(),
            baseline: new Date(NOW - HOUR).toISOString(),
            attempts: 0,
            maxAttempts: 3,
            verifyChecks: 0,
            lastSentAt: null,
            status: "waiting",
            statusNote: "Waiting",
            delegatedBot: null,
            accountKey: acctKey,
          },
        } as Record<string, unknown>,
      };

      if (state === "known") {
        await writeFile(join(dir, "router-state.json"), JSON.stringify({ creditsProviders: ["codex"] }), { mode: 0o600 });
      }
      const env = makeReboundMockEnv({
        dir,
        nowRef,
        configRef,
        agents: [agent],
        onSetMetadata: (_id, patch) => {
          const st = readAgentAutoResumeState(patch);
          if (st?.status !== "resuming") return;
          if (state === "revoked") void env.usageCache.revokeCreditsAuthorization("codex");
          if (state === "opt-in") {
            configRef.cfg = parseSmartRouterConfig({
              ...configRef.cfg,
              providerControls: {
                [provider]: { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
              },
            });
          }
        },
      });
      try {
        await env.autoResume.recover(env.paseo);
        const liveSample = makeSample({
          provider,
          accountKey: acctKey,
          probeId: "p-ok",
          observedAtMs: NOW - 10_000,
          windows: [
            { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 10, remainingPct: 90, resetsAtMs: NOW + 45 * HOUR, durationSeconds: 604800 },
            { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 10, remainingPct: 90, resetsAtMs: NOW + 3 * HOUR, durationSeconds: 18000 },
          ],
        });
        env.seedSample(liveSample);
        const resumed = await env.autoResume.triggerReboundWake(env.paseo, {
          provider,
          accountKey: acctKey,
          windowKind: "weekly",
          windowId: "weekly",
          source: "rebound",
          sample: liveSample,
        });
        if (state === "clear") {
          expect(resumed).toBe(1);
          expect(env.sentMessages).toHaveLength(1);
          return;
        }
        expect(resumed).toBe(0);
        expect(env.sentMessages).toEqual([]);
        // Wait job stays intact (never retired, never verifyChecks incremented).
        const afterJob = readAgentAutoResumeState(agent.metadata);
        expect(afterJob?.status).toBe("waiting");
        expect(afterJob?.verifyChecks).toBe(0);
      } finally {
        env.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Antigravity useG1Credits check fails closed without explicit false, and JSON export/import keeps Manager settings host-private (C2, M7)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-config-priv-"));
    try {
      await writeFile(
        join(dir, "config.json"),
        JSON.stringify({
          agents: {
            providers: {
              antigravity: { enabled: true, command: ["agy", "acp"] },
            },
          },
        }),
        "utf8",
      );
      expect(await hasAntigravityNoCreditsLaunch("antigravity", dir)).toBe(false);

      await writeFile(
        join(dir, "config.json"),
        JSON.stringify({
          agents: {
            providers: {
              antigravity: {
                enabled: true,
                command: ["agy", "--settings", '{"useG1Credits":false}', "acp", "--disable-telemetry"],
              },
            },
          },
        }),
        "utf8",
      );
      expect(await hasAntigravityNoCreditsLaunch("antigravity", dir)).toBe(true);

      // Export strips managerWakeEnabled, managerTargets, and qualityBrakePath; import preserves local host values (M7).
      const localCfg = parseSmartRouterConfig({
        recovery: {
          quotaRebound: {
            enabled: true,
            managerWakeEnabled: true,
            managerTargets: [{ botMatch: "LocalBot", agentId: "id-local" }],
            qualityBrakePath: "~/.local/state/brake.json",
          },
        },
      });
      const exportedText = exportConfigJson(localCfg);
      const exported = JSON.parse(exportedText) as SmartRouterConfig;
      expect(exported.recovery.quotaRebound.managerWakeEnabled).toBe(false);
      expect(exported.recovery.quotaRebound.managerTargets).toEqual([]);
      expect(exported.recovery.quotaRebound.qualityBrakePath).toBeUndefined();

      const foreignJson = JSON.stringify({
        recovery: {
          enabled: true,
          routeFailoverMinWaitMinutes: 45,
          quotaRebound: {
            enabled: true,
            minDropPp: 30,
            managerWakeEnabled: true,
            managerTargets: [{ botMatch: "ForeignBot", agentId: "id-foreign" }],
            qualityBrakePath: "/foreign/brake.json",
          },
        },
      });
      const imported = parseConfigImport(foreignJson, localCfg);
      expect(imported.ok).toBe(true);
      if (imported.ok) {
        expect(imported.config.recovery.quotaRebound.minDropPp).toBe(30);
        expect(imported.config.recovery.quotaRebound.managerWakeEnabled).toBe(true);
        expect(imported.config.recovery.quotaRebound.managerTargets).toEqual([
          { botMatch: "LocalBot", agentId: "id-local", requireLocalHost: true },
        ]);
        expect(imported.config.recovery.quotaRebound.qualityBrakePath).toBe("~/.local/state/brake.json");
      }

      // F11: When local qualityBrakePath is unset, importing a foreign qualityBrakePath strips it cleanly.
      const unsetLocalCfg = parseSmartRouterConfig({});
      const importedUnset = parseConfigImport(foreignJson, unsetLocalCfg);
      expect(importedUnset.ok).toBe(true);
      if (importedUnset.ok) {
        expect(importedUnset.config.recovery.quotaRebound.qualityBrakePath).toBeUndefined();
      }

      // Account key hashing never emits raw UUIDs.
      const hashed = hashAnonymousAccountId("acct", "5123bbd5-b182-413c-b971-97ffb7226ae7");
      expect(hashed).toMatch(/^acct:[0-9a-f]{16}$/);
      expect(hashed).not.toContain("5123bbd5");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("pre-merge evidence isolation: stale CLI weekly merged with direct 5h probe cannot confirm a 2nd weekly reading, and account switch resets high-water (H1, H7)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-premerge-"));
    try {
      const nowRef = { ms: NOW };
      const store = new CooldownStore(join(dir, "cooldowns.json"));
      const setAt = NOW - 10 * MIN;
      const resetsAt = new Date(NOW + 45 * HOUR).toISOString();
      await store.setCooldown({
        provider: "claude",
        nowMs: setAt,
        untilMs: NOW + 4 * HOUR,
        reason: "周额度已用满",
        trigger: "threshold",
        windowKind: "weekly",
        windowId: "weekly",
      });

      const cliObservedAt = new Date(NOW - 2 * MIN).toISOString();
      let directCall = 0;
      const cache = new SmartRouterUsageCache({
        cooldownStore: store,
        statePath: join(dir, "router-state.json"),
        now: () => nowRef.ms,
        probeUsage: async () => {
          directCall += 1;
          return (
            parseCliUsageJsonForTest(
              JSON.stringify([
                {
                  id: "claude:acct-A",
                  sourceId: "claude",
                  successfulAt: cliObservedAt,
                  report: {
                    status: "available",
                    planLabel: "Pro",
                    windows: [
                      { id: "weekly", label: "Weekly", usedPct: 8, remainingPct: 92, resetsAt, durationSeconds: 604800 },
                    ],
                  },
                },
                {
                  id: "claude:acct-A",
                  sourceId: "claude",
                  successfulAt: new Date(nowRef.ms).toISOString(),
                  report: {
                    status: "available",
                    planLabel: "Pro",
                    windows: [
                      { id: "five_hour", label: "5h", usedPct: 20, remainingPct: 80, resetsAt: new Date(NOW + 2 * HOUR).toISOString(), durationSeconds: 18000 },
                    ],
                  },
                },
              ]),
            ) ?? []
          );
        },
        readProviderMeta: async () => [],
        readDisabledProviders: async () => new Set<string>(),
      });
      const observedBatches: Array<readonly ProviderObservationEvidence[]> = [];
      const stopSub = cache.subscribeObservations((samples, ts) => {
        observedBatches.push(samples);
        void store.observeSamplesForThaw(samples, { nowMs: ts });
      });
      try {
        // Two forced refreshes where CLI keeps the SAME old observedAt (8% weekly) and direct probe returns only 5h.
        await cache.refreshUsage(null, { forceRefresh: true });
        nowRef.ms = NOW + 60_000;
        await cache.refreshUsage(null, { forceRefresh: true });
        expect(directCall).toBe(2);
        expect(observedBatches.length).toBeGreaterThanOrEqual(2);
        // Because weekly came ONLY from CLI with unchanged observedAt, cooldown MUST NOT thaw!
        expect(await store.listActive(nowRef.ms)).toHaveLength(1);
      } finally {
        stopSub();
        cache.dispose();
        store.dispose();
      }

      // Verify account switch (acct:A at 96% -> acct:B at 5%) never fires a fake rebound!
      const reboundDir = await mkdtemp(join(dir, "acct-switch-"));
      const cfg = parseSmartRouterConfig({ recovery: { enabled: true, quotaRebound: { enabled: true } } });
      const env = makeReboundMockEnv({ dir: reboundDir, nowRef: { ms: NOW }, configRef: { cfg } });
      try {
        await env.rebound.observeSamples(
          [
            makeSample({
              provider: "claude",
              accountKey: "acct:A",
              probeId: "a1",
              observedAtMs: NOW - 9 * MIN,
              windows: [{ windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 96, remainingPct: 4, resetsAtMs: Date.parse(resetsAt), durationSeconds: 604800 }],
            }),
          ],
          env.paseo,
          NOW - 9 * MIN,
        );
        await env.rebound.observeSamples(
          [
            makeSample({
              provider: "claude",
              accountKey: "acct:A",
              probeId: "a2",
              observedAtMs: NOW - 6 * MIN,
              windows: [{ windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 96, remainingPct: 4, resetsAtMs: Date.parse(resetsAt), durationSeconds: 604800 }],
            }),
          ],
          env.paseo,
          NOW - 6 * MIN,
        );
        // Switch to account B at 5% across two polls -> MUST produce 0 rebounds!
        const rB1 = await env.rebound.observeSamples(
          [
            makeSample({
              provider: "claude",
              accountKey: "acct:B",
              probeId: "b1",
              observedAtMs: NOW - 3 * MIN,
              windows: [{ windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 5, remainingPct: 95, resetsAtMs: Date.parse(resetsAt), durationSeconds: 604800 }],
            }),
          ],
          env.paseo,
          NOW - 3 * MIN,
        );
        const rB2 = await env.rebound.observeSamples(
          [
            makeSample({
              provider: "claude",
              accountKey: "acct:B",
              probeId: "b2",
              observedAtMs: NOW - 10_000,
              windows: [{ windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 5, remainingPct: 95, resetsAtMs: Date.parse(resetsAt), durationSeconds: 604800 }],
            }),
          ],
          env.paseo,
          NOW,
        );
        expect(rB1.rebounded).toEqual([]);
        expect(rB2.rebounded).toEqual([]);
      } finally {
        env.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("claim persistence failure aborts Manager send cleanly (H10)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-claim-fail-"));
    try {
      const nowRef = { ms: NOW };
      const cfg = parseSmartRouterConfig({
        cluster: { maxRunningAgents: 4 },
        recovery: {
          enabled: true,
          quotaRebound: {
            enabled: true,
            managerWakeEnabled: true,
            managerTargets: [{ botMatch: "Primary Manager", agentId: "bot-manager-alpha" }],
          },
        },
      });
      const idleBot = {
        id: "bot-manager-alpha",
        workspaceId: "ws-bot",
        provider: "antigravity",
        model: "gemini-4-neon",
        status: "idle",
        title: "Primary Manager",
        cwd: "/tmp/bot",
        archivedAt: null,
        background: false,
        internal: false,
        activeTurn: null,
        labels: {},
        metadata: { "personal-assistants.bot-id": "primary" },
      };
      const readonlySubDir = join(dir, "locked");
      const env = makeReboundMockEnv({ dir, nowRef, configRef: { cfg }, botAgent: idleBot });
      // Override rebound coordinator with a state path inside a read-only directory so strict claim fails.
      const blockedRebound = new QuotaReboundCoordinator({
        statePath: join(readonlySubDir, "quota-rebound-state.json"),
        now: () => nowRef.ms,
        getConfig: () => cfg,
        isSettingsUsable: () => true,
        cooldownStore: env.cooldownStore,
        usageCache: env.usageCache,
        clusterHealth: env.clusterHealth,
        triggerAutoResumeWake: async () => 0,
        checkAntigravityNoCredits: async () => true,
      });
      try {
        const resetsAtMs = NOW + 45 * HOUR;
        const mk = (id: string, ts: number, wk: number) =>
          makeSample({
            provider: "claude",
            accountKey: "acct:locked",
            probeId: id,
            observedAtMs: ts,
            windows: [
              { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: wk, remainingPct: 100 - wk, resetsAtMs, durationSeconds: 604800 },
              { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 10, remainingPct: 90, resetsAtMs: NOW + 3 * HOUR, durationSeconds: 18000 },
            ],
          });
        // Prime state first, then lock directory read-only before Reading #2 triggers claim write.
        await blockedRebound.observeSamples([mk("1", NOW - 9 * MIN, 96)], env.paseo, NOW - 9 * MIN);
        await blockedRebound.observeSamples([mk("2", NOW - 6 * MIN, 96)], env.paseo, NOW - 6 * MIN);
        await blockedRebound.observeSamples([mk("3", NOW - 3 * MIN, 5)], env.paseo, NOW - 3 * MIN);
        await chmod(readonlySubDir, 0o500);
        try {
          await blockedRebound.observeSamples([mk("4", NOW - 10_000, 5)], env.paseo, NOW);
          await blockedRebound.flushForTest();
          expect(env.sentMessages).toEqual([]);
        } finally {
          await chmod(readonlySubDir, 0o700).catch(() => {});
        }
      } finally {
        blockedRebound.dispose();
        env.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("hardened invariants: alias thaw, OMP fallback boundary, stale/partial rejection, strict noCreditsBurn routing, restart retention, exact P1 window/budget, P2 alias dedupe & deferred spend-back", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-hardened-"));
    try {
      const nowRef = { ms: NOW };
      const resetsAt = new Date(NOW + 45 * HOUR).toISOString();
      const fiveHourReset = new Date(NOW + 2 * HOUR).toISOString();

      // F4: Cooldowns saved with raw provider aliases ("5h", "seven_day") thaw on canonical evidence.
      const store = new CooldownStore(join(dir, "cooldowns-alias.json"));
      await store.setCooldown({
        provider: "codex",
        nowMs: NOW - 10 * MIN,
        untilMs: NOW + 2 * HOUR,
        reason: "5h 已用满",
        trigger: "threshold",
        windowKind: "session",
        windowId: "5h",
      });
      await store.setCooldown({
        provider: "claude",
        nowMs: NOW - 10 * MIN,
        untilMs: NOW + 4 * HOUR,
        reason: "周额度已用满",
        trigger: "threshold",
        windowKind: "weekly",
        windowId: "seven_day",
      });
      // F5: OMP explicit_error without resetsAt (6h fallback untilIso) MUST NOT thaw on future monthly resetsAt.
      await store.observeOmpQuota([], NOW - 10 * MIN, true);

      const mkObs = (probeId: string, observedAtMs: number): ProviderObservationEvidence[] => [
        makeSample({
          provider: "codex",
          probeId,
          observedAtMs,
          windows: [{ windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 8, remainingPct: 92, resetsAtMs: Date.parse(fiveHourReset), durationSeconds: 18000 }],
        }),
        makeSample({
          provider: "claude",
          probeId,
          observedAtMs,
          windows: [{ windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 8, remainingPct: 92, resetsAtMs: Date.parse(resetsAt), durationSeconds: 604800 }],
        }),
        makeSample({
          provider: "omp",
          ompGoogleUltra: true,
          probeId,
          observedAtMs,
          windows: [{ windowId: "monthly", label: "Monthly", windowKind: "monthly", usedPct: 10, remainingPct: 90, resetsAtMs: NOW + 20 * 24 * HOUR, durationSeconds: 30 * 24 * 3600 }],
        }),
      ];
      await store.observeSamplesForThaw(mkObs("a1", NOW - 3 * MIN), { nowMs: NOW - 3 * MIN });
      const thawed = await store.observeSamplesForThaw(mkObs("a2", NOW - 10_000), { nowMs: NOW });
      expect(thawed.map((t) => t.provider).sort()).toEqual(["claude", "codex"]);
      const remaining = await store.listActive(NOW);
      expect(remaining.map((c) => `${c.provider}:${c.scope ?? ""}`)).toEqual(["omp:google-ai-ultra"]);
      store.dispose();

      // F3: strictNoCreditsBurn enforces whole-slot allowCreditsBurn exclusion & 95% normal stop.
      const defaultCfg = parseSmartRouterConfig({});
      const route = {
        id: "feature",
        name: "Feature",
        description: "",
        strategy: "priority" as const,
        candidates: [{ provider: "codex", model: "gpt-6.3-astra", tier: "primary" as const, enabled: true }],
      };
      const makeCodexReport = (weeklyUsed: number) => ({
        sourceId: "codex",
        status: "available" as const,
        planLabel: "Plus",
        authStatus: "authenticated" as const,
        observedAt: new Date(NOW - 5_000).toISOString(),
        windows: [
          { id: "weekly", label: "Weekly", usedPct: weeklyUsed, remainingPct: 100 - weeklyUsed, resetsAt: new Date(NOW + 96 * HOUR).toISOString(), durationSeconds: 604800 },
          { id: "five_hour", label: "5h", usedPct: 10, remainingPct: 90, resetsAt: fiveHourReset, durationSeconds: 18000 },
        ],
        balances: [{ id: "credits", label: "Credits", remaining: 500, unit: "credits" }],
      });
      const excludedBurnControls = {
        codex: { paused: true, billingMode: "auto" as const, allowCreditsBurn: false, note: "" },
      };
      expect(
        resolveSmartRoute({
          route,
          policy: defaultCfg.policy,
          reports: [makeCodexReport(20)],
          availableProviders: new Set(["codex"]),
          providerControls: excludedBurnControls,
          nowMs: NOW,
          strictNoCreditsBurn: true,
        }).ok,
      ).toBe(false);
      expect(
        resolveSmartRoute({
          route,
          policy: defaultCfg.policy,
          reports: [makeCodexReport(96)],
          availableProviders: new Set(["codex"]),
          nowMs: NOW,
          strictNoCreditsBurn: true,
        }).ok,
      ).toBe(false);

      // F2, F6, F7, F8, F9, F10 end-to-end stateful checks:
      const e2eDir = await mkdtemp(join(dir, "e2e-"));
      const cfg = parseSmartRouterConfig({
        cluster: { maxRunningAgents: 2 },
        recovery: {
          enabled: true,
          quotaRebound: {
            enabled: true,
            managerWakeEnabled: true,
            // F9: Duplicate aliases pointing to the exact same Manager + a second distinct Manager.
            managerTargets: [
              { botMatch: "Primary Manager", agentId: "bot-manager-alpha" },
              { botMatch: "Primary Manager" },
              { botMatch: "Secondary Manager", agentId: "bot-manager-beta" },
            ],
          },
        },
      });
      const configRef = { cfg };
      const mkWaitJob = (id: string, windowId: string, windowKind: "weekly" | "session") => ({
        id,
        workspaceId: "ws-1",
        provider: "claude",
        model: "claude-opus-5-6",
        status: "idle",
        title: `Task ${id}`,
        cwd: "/tmp/repo",
        archivedAt: null,
        background: false,
        internal: false,
        activeTurn: null,
        lastUserMessageAt: new Date(NOW - HOUR).toISOString(),
        labels: {},
        metadata: {
          [AUTO_RESUME_METADATA_KEY]: {
            jobId: `job-${id}`,
            stopTurnId: "turn-1",
            mode: "wait",
            provider: "claude",
            model: "claude-opus-5-6",
            windowId,
            blockingWindowIds: [windowId],
            windowLabel: windowId,
            windowKind,
            reasonMessage: `${windowId} exhausted`,
            stoppedAt: new Date(NOW - 3 * HOUR).toISOString(),
            dueAt: new Date(NOW + 25 * MIN).toISOString(),
            resetAt: new Date(NOW + 22 * MIN).toISOString(),
            baseline: new Date(NOW - HOUR).toISOString(),
            attempts: 0,
            maxAttempts: 3,
            verifyChecks: 0,
            lastSentAt: null,
            status: "waiting",
            statusNote: "Waiting",
            delegatedBot: null,
            accountKey: "acct:h-main",
          },
        } as Record<string, unknown>,
      });

      // F8: Waiting job on `seven_day_opus` MUST NOT wake on `five_hour` rebound; 3 weekly wait jobs respect shared cap=2.
      const opusOnlyJob = mkWaitJob("opus-only", "seven_day_opus", "weekly");
      const wk1 = mkWaitJob("wk-1", "weekly", "weekly");
      const wk2 = mkWaitJob("wk-2", "weekly", "weekly");
      const wk3 = mkWaitJob("wk-3", "weekly", "weekly");
      const botA = {
        id: "bot-manager-alpha",
        workspaceId: "ws-bot-a",
        provider: "antigravity",
        model: "gemini-4-neon",
        status: "idle",
        title: "Primary Manager",
        cwd: "/tmp/bot-a",
        archivedAt: null,
        background: false,
        internal: false,
        activeTurn: null,
        labels: {},
        metadata: { "personal-assistants.bot-id": "alpha" },
      };
      const botB = {
        ...botA,
        id: "bot-manager-beta",
        title: "Secondary Manager",
        metadata: { "personal-assistants.bot-id": "beta" },
      };
      const env = makeReboundMockEnv({
        dir: e2eDir,
        nowRef,
        configRef,
        agents: [opusOnlyJob, wk1, wk2, wk3, botB],
        botAgent: botA,
      });
      try {
        await env.autoResume.recover(env.paseo);
        const mkFull = (id: string, ts: number, wk: number, sh: number, rMs: number | null = Date.parse(resetsAt)) =>
          makeSample({
            provider: "claude",
            accountKey: "acct:h-main",
            probeId: id,
            observedAtMs: ts,
            windows: [
              { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: wk, remainingPct: 100 - wk, resetsAtMs: rMs, durationSeconds: 604800 },
              { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: sh, remainingPct: 100 - sh, resetsAtMs: Date.parse(fiveHourReset), durationSeconds: 18000 },
            ],
          });

        // Establish 96% high-water across 2 fresh readings.
        await env.rebound.observeSamples([mkFull("h1", NOW - 9 * MIN, 96, 95)], env.paseo, NOW - 9 * MIN);
        await env.rebound.observeSamples([mkFull("h2", NOW - 6 * MIN, 96, 95)], env.paseo, NOW - 6 * MIN);
        // F7: Global cache invalidation (`invalidateHostProviders()`) MUST NOT wipe persisted high-water!
        env.usageCache.invalidateHostProviders();
        // Refresh bot execution provider evidence after cache invalidation so P2 Manager eligibility is observable.
        env.seedSample(
          makeSample({
            provider: "antigravity",
            accountKey: "acct:bot-antigravity",
            probeId: "seed-bot-post-invalidation",
            observedAtMs: NOW - 5_000,
            windows: [
              { windowId: "gemini-weekly", label: "Gemini Weekly", windowKind: "weekly", modelPool: "gemini", usedPct: 10, remainingPct: 90, resetsAtMs: NOW + 45 * HOUR, durationSeconds: 604800 },
              { windowId: "gemini-5h", label: "Gemini 5h", windowKind: "session", modelPool: "gemini", usedPct: 10, remainingPct: 90, resetsAtMs: NOW + 3 * HOUR, durationSeconds: 18000 },
            ],
          }),
        );
        // F6: Stale low reading (>5m old) + partial reading (missing five_hour) + single fresh 0% MUST NOT confirm rebound!
        await env.rebound.observeSamples([mkFull("stale", NOW - 15 * MIN, 0, 10)], env.paseo, NOW - 4 * MIN);
        await env.rebound.observeSamples(
          [
            makeSample({
              provider: "claude",
              accountKey: "acct:h-main",
              probeId: "partial",
              observedAtMs: NOW - 3 * MIN,
              windows: [{ windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 0, remainingPct: 100, resetsAtMs: Date.parse(resetsAt), durationSeconds: 604800 }],
            }),
          ],
          env.paseo,
          NOW - 3 * MIN,
        );
        const glitchRes = await env.rebound.observeSamples([mkFull("glitch0", NOW - 2 * MIN, 0, 95)], env.paseo, NOW - 2 * MIN);
        expect(glitchRes.rebounded).toEqual([]);
        // Bounce back to 96% cancels the single fresh 0% pendingRebound.
        await env.rebound.observeSamples([mkFull("bounce", NOW - 90_000, 96, 95)], env.paseo, NOW - 90_000);

        // Now confirm real five_hour rebound ONLY (weekly stays 96%): opusOnlyJob MUST NOT wake!
        await env.rebound.observeSamples([mkFull("sh1", NOW - 60_000, 96, 10)], env.paseo, NOW - 60_000);
        await env.rebound.observeSamples([mkFull("sh2", NOW - 30_000, 96, 10)], env.paseo, NOW - 30_000);
        await env.rebound.flushForTest();
        expect(env.sentMessages.some((m) => m.agentId === "opus-only")).toBe(false);

        // Now confirm real weekly rebound (96% -> 8% while 5h=10%):
        // P1 wakes at most 2 of [wk1, wk2, wk3] (shared batch cap=2) and skips opus-only (missing seven_day_opus)!
        // Legacy maxRunningAgents=2 no longer blocks P2 when objective hardware headroom is healthy;
        // duplicate alias for botA is deduplicated so botA and botB each wake once (2 sends total).
        await env.rebound.observeSamples([mkFull("w1", NOW - 15_000, 8, 10)], env.paseo, NOW - 15_000);
        await env.rebound.observeSamples([mkFull("w2", NOW - 5_000, 8, 10)], env.paseo, NOW);
        await env.rebound.flushForTest();
        const p1Woken = env.sentMessages.filter((m) => m.agentId.startsWith("wk-"));
        expect(p1Woken).toHaveLength(2);
        expect(env.sentMessages.some((m) => m.agentId === "opus-only")).toBe(false);
        const p2BotIds = env.sentMessages.filter((m) => m.agentId.startsWith("bot-")).map((m) => m.agentId);
        expect(p2BotIds).toEqual(["bot-manager-alpha", "bot-manager-beta"]);

        // Now verify F9 alias dedupe + dynamic objective hardware backpressure mid-loop
        // (botA wakes while healthy; host pressure hits before botB's pre-send check -> botB blocked!).
        const p2Dir = await mkdtemp(join(dir, "p2-cap-"));
        const p2Cfg = parseSmartRouterConfig({
          cluster: { maxRunningAgents: 1, maxCpuBusyPct: 75, minAvailableMemoryGiB: 4, minFreeDiskGiB: 15 },
          recovery: {
            enabled: true,
            quotaRebound: {
              enabled: true,
              managerWakeEnabled: true,
              managerTargets: [
                { botMatch: "Primary Manager", agentId: "bot-manager-alpha" },
                { botMatch: "Primary Manager" },
                { botMatch: "Secondary Manager", agentId: "bot-manager-beta" },
              ],
            },
          },
        });
        let healthProbes = 0;
        const envP2 = makeReboundMockEnv({
          dir: p2Dir,
          nowRef: { ms: NOW },
          configRef: { cfg: p2Cfg },
          agents: [botB],
          botAgent: botA,
          localHealth: () => {
            healthProbes += 1;
            const underPressure = healthProbes >= 3;
            return {
              serverId: "srv-local",
              label: "Local Host",
              isSelf: true,
              online: true,
              sampledAt: new Date(NOW).toISOString(),
              state: underPressure ? "resource_pressure" : "ready",
              reason: underPressure ? "CPU 占用达到上限" : "可用余量 7.0 核、8.0 GiB",
              hostRole: "auto",
              preferredForHeavy: false,
              hostNote: "",
              cpuCores: 12,
              loadAvg1m: underPressure ? 11.5 : 1.2,
              cpuBusyPct: underPressure ? 94 : 20,
              totalMemoryGiB: 24,
              availableMemoryGiB: underPressure ? 2.0 : 12,
              freeDiskGiB: 80,
              runningAgents: 1,
              worktree: { status: "ready", freeDiskGiB: 80 },
              headroom: {
                cpuCores: underPressure ? 0 : 7.0,
                memoryGiB: underPressure ? 0 : 8.0,
                processCpuCores: 0,
                processRssGiB: 0,
              },
              busyProcessMatches: [],
              resourceLocks: [],
              availableProviders: ["claude", "antigravity", "codex"],
              availableFamilies: ["claude", "better-paseo-antigravity", "codex"],
              readySubscriptionPools: [],
              disabledFamilies: [],
              providerFamilies: { claude: "claude", antigravity: "better-paseo-antigravity", codex: "codex" },
              eligibleForOffload: !underPressure,
              telemetrySource: "smart_router_rpc",
            };
          },
        });
        try {
          // F10: Defer on session-only cooldown (explicit_error keeps 5h in cooldown even at 10% used),
          // then spend weekly back up to 90% before 5h clears -> MUST NOT wake!
          await envP2.cooldownStore.setCooldown({
            provider: "claude",
            nowMs: NOW - 20 * MIN,
            untilMs: NOW + HOUR,
            reason: "5h 已用满",
            trigger: "explicit_error",
            windowKind: "session",
            windowId: "five_hour",
            resetsAt: fiveHourReset,
          });
          await envP2.rebound.observeSamples([mkFull("d1", NOW - 12 * MIN, 96, 10)], envP2.paseo, NOW - 12 * MIN);
          await envP2.rebound.observeSamples([mkFull("d2", NOW - 9 * MIN, 96, 10)], envP2.paseo, NOW - 9 * MIN);
          await envP2.rebound.observeSamples([mkFull("d3", NOW - 6 * MIN, 8, 10)], envP2.paseo, NOW - 6 * MIN);
          await envP2.rebound.observeSamples([mkFull("d4", NOW - 4 * MIN, 8, 10)], envP2.paseo, NOW - 4 * MIN);
          await envP2.rebound.flushForTest();
          expect(envP2.sentMessages).toEqual([]);
          // Clear session cooldown and emit weekly spent back to 90% -> deferred wake discarded!
          await envP2.cooldownStore.clearCooldown("claude");
          await envP2.rebound.observeSamples([mkFull("d5", NOW - 3 * MIN, 90, 10)], envP2.paseo, NOW - 3 * MIN);
          await envP2.rebound.flushForTest();
          expect(envP2.sentMessages).toEqual([]);

          // Fresh clean rebound: probe #1 (loop start) and #2 (botA pre-send) are healthy -> botA wakes once;
          // duplicate alias of botA is deduped; probe #3 (botB pre-send) spikes into resource_pressure -> botB blocked!
          healthProbes = 0;
          await envP2.rebound.observeSamples([mkFull("c1", NOW - 2 * MIN, 90, 10)], envP2.paseo, NOW - 2 * MIN);
          await envP2.rebound.observeSamples([mkFull("c2", NOW - 60_000, 10, 10)], envP2.paseo, NOW - 60_000);
          await envP2.rebound.observeSamples([mkFull("c3", NOW - 5_000, 10, 10)], envP2.paseo, NOW);
          await envP2.rebound.flushForTest();
          expect(envP2.sentMessages).toHaveLength(1);
          expect(envP2.sentMessages[0]?.agentId).toBe("bot-manager-alpha");
        } finally {
          envP2.dispose();
        }
      } finally {
        env.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F4 & F9: pool-scoped cooldown clear & Pi fallback isolation, incomplete 3p rejection, and reset disabled-5h thaw/waiver", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-3p-f4-f9-"));
    try {
      const store = new CooldownStore(join(dir, "cooldowns.json"));
      await store.setCooldown({
        provider: "antigravity",
        modelPool: "3p",
        windowKind: "weekly",
        windowId: "3p-weekly",
        trigger: "threshold",
        reason: "3p 周额度已用满",
        nowMs: NOW - 10 * MIN,
        untilMs: NOW + 12 * HOUR,
      });
      await store.setCooldown({
        provider: "antigravity",
        modelPool: "gemini",
        windowKind: "session",
        windowId: "gemini-5h",
        trigger: "threshold",
        reason: "Gemini 5h 已用满",
        nowMs: NOW - 10 * MIN,
        untilMs: NOW + 2 * HOUR,
      });

      // F4: Clearing only 3p cooldown preserves Gemini cooldown; Pi fallback checks appliesToModel per pool.
      await store.clearCooldown("antigravity", NOW, null, "3p");
      const activeAfter3pClear = await store.listActive(NOW);
      expect(activeAfter3pClear.map((c) => c.modelPool)).toEqual(["gemini"]);
      expect(activeAfter3pClear.some((c) => appliesToModel(c, "antigravity", "claude-opus-5-5"))).toBe(false);
      expect(activeAfter3pClear.some((c) => appliesToModel(c, "antigravity", "gemini-4-neon"))).toBe(true);

      // F9a: Partially consumed 3p-weekly (20% used) missing non-disabled 3p-5h MUST NOT thaw.
      const weeklyEntry = {
        provider: "antigravity",
        modelPool: "3p" as const,
        windowKind: "weekly" as const,
        windowId: "3p-weekly",
        trigger: "threshold" as const,
        reason: "3p 周额度已用满",
        setAt: new Date(NOW - 20 * MIN).toISOString(),
        untilIso: new Date(NOW + 12 * HOUR).toISOString(),
      };
      const partialSample = makeSample({
        provider: "antigravity",
        accountKey: "agy:acct-f9",
        sourceKind: "antigravity",
        probeId: "p-partial",
        probeStartedAtMs: NOW - 30_000,
        observedAtMs: NOW - 10_000,
        windows: [
          { windowId: "3p-weekly", label: "3p Weekly", windowKind: "weekly", modelPool: "3p", usedPct: 20, remainingPct: 80, resetsAtMs: NOW + 100 * HOUR, durationSeconds: 604800 },
        ],
      });
      expect(
        evaluateCooldownThawCandidate({ entry: weeklyEntry, sample: partialSample, nowMs: NOW }).eligible,
      ).toBe(false);

      // F9b: Reset unactivated 3p-weekly (0% used, fiveHourDisabled: true) thaws 3p-weekly & 3p-5h threshold cooldowns,
      // waives absent 3p-5h in requiredBlockingWindowIds, yet still blocks explicit_error without new boundary and cross-pool gemini-5h.
      const unactivatedSample = makeSample({
        provider: "antigravity",
        accountKey: "agy:acct-f9",
        sourceKind: "antigravity",
        probeId: "p-reset",
        probeStartedAtMs: NOW - 30_000,
        observedAtMs: NOW - 10_000,
        windows: [
          { windowId: "gemini-weekly", label: "Gemini Weekly", windowKind: "weekly", modelPool: "gemini", usedPct: 20, remainingPct: 80, resetsAtMs: NOW + 100 * HOUR, durationSeconds: 604800 },
          { windowId: "gemini-5h", label: "Gemini 5h", windowKind: "session", modelPool: "gemini", usedPct: 10, remainingPct: 90, resetsAtMs: NOW + 3 * HOUR, durationSeconds: 18000 },
          { windowId: "3p-weekly", label: "3p Weekly", windowKind: "weekly", modelPool: "3p", usedPct: 0, remainingPct: 100, resetsAtMs: null, durationSeconds: 604800, fiveHourDisabled: true },
        ],
      });
      expect(
        evaluateCooldownThawCandidate({ entry: weeklyEntry, sample: unactivatedSample, nowMs: NOW }).eligible,
      ).toBe(true);
      expect(
        evaluateCooldownThawCandidate({
          entry: { ...weeklyEntry, windowKind: "session", windowId: "3p-5h" },
          sample: unactivatedSample,
          nowMs: NOW,
        }).eligible,
      ).toBe(true);
      expect(
        evaluateCooldownThawCandidate({
          entry: { ...weeklyEntry, trigger: "explicit_error", resetsAt: new Date(NOW + 2 * HOUR).toISOString() },
          sample: unactivatedSample,
          nowMs: NOW,
        }).eligible,
      ).toBe(false);

      const policy = parseSmartRouterConfig({}).policy;
      expect(
        evaluateStrictSubscriptionAdmission({
          provider: "antigravity",
          model: "claude-opus-5-5",
          sample: unactivatedSample,
          policy,
          requiredBlockingWindowIds: ["3p-weekly", "3p-5h"],
          nowMs: NOW,
        }).admitted,
      ).toBe(true);
      // Cross-pool missing gemini-5h is NEVER waived when admitting a gemini model.
      const missingGemini5hSample = {
        ...unactivatedSample,
        windows: unactivatedSample.windows.filter((w) => w.windowId !== "gemini-5h"),
      };
      expect(
        evaluateStrictSubscriptionAdmission({
          provider: "antigravity",
          model: "gemini-4-neon",
          sample: missingGemini5hSample,
          policy,
          requiredBlockingWindowIds: ["gemini-weekly", "gemini-5h"],
          nowMs: NOW,
        }).admitted,
      ).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("missing state is clean and concurrent corrupt files remain independently visible after repair", async () => {
  const dir = await mkdtemp(join(tmpdir(), "state-health-"));
  const setup = () => makeReboundMockEnv({ dir, nowRef: { ms: NOW }, configRef: { cfg: parseSmartRouterConfig({}) } });
  let env = setup();
  const healthPath = join(dir, "state-health.json");
  const health = async () => JSON.parse(await readFile(healthPath, "utf8"));
  const files = ["router-state.json", "quota-rebound-state.json", "expiring-pump-state.json"];
  try {
    await Promise.all([env.rebound.ensureLoaded(), env.usageCache.getCodexFastPrevState()]);
    await expect(readFile(healthPath)).rejects.toMatchObject({ code: "ENOENT" });
    env.dispose();
    await Promise.all(files.map((name, i) => writeFile(join(dir, name), i === 1 ? "[]" : "{")));
    env = setup();
    await Promise.all([env.rebound.ensureLoaded(), env.usageCache.getCodexFastPrevState()]);
    expect((await health()).corruptedFiles.sort()).toEqual([...files].sort());
    await writeFile(join(dir, files[0]!), "{}");
    await env.usageCache.rememberCodexFastPace(evaluateCodexFastDecision({
      policy: parseSmartRouterConfig({}).policy.codexFast, nowMs: NOW, report: undefined,
    }), "codex");
    expect((await health()).corruptedFiles.sort()).toEqual(files.slice(1).sort());
  } finally {
    env.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
