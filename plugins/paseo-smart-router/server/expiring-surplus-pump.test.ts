import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { exportConfigJson, parseConfigImport } from "../client/config-edit";
import { createSmartRouterServer } from "../index.server";
import {
  SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY,
  SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY,
  SMART_ROUTER_NO_CREDITS_BURN_LABEL_KEY,
  SMART_ROUTER_NO_CREDITS_BURN_METADATA_KEY,
  hasNoCreditsBurnOptOut,
  stripCreditsBurnFromControls,
} from "../shared/route-metadata";
import {
  evaluateExpiringPumpCandidates,
  isAgentBusyForIdlePump,
  isManagerTurnExecuting,
  persistedExpiringPumpStateSchema,
  stepExpiringPumpConfirmations,
  type ProviderObservationEvidence,
} from "../shared/quota-rebound";
import { evaluateSameFamilySlots } from "../shared/routing-engine";
import {
  canBurnCreditsForSession,
  isAuthorizedExpiringFreeCredits,
  isBlockedByNoCreditsBurn,
  normalizeSmartRouterConfigForWrite,
  parseCreditsExpiresAtMs,
  parseSmartRouterConfig,
  resolveAuthorizedExpiringFreeCreditsExpiresAtMs,
  smartRouterSettingsSchema,
  tryParseSmartRouterConfig,
  type SmartRouterConfig,
} from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { hasAntigravityNoCreditsLaunch, hashAnonymousAccountId } from "./account-identity";
import { ClusterHealthCollector } from "./cluster-health";
import { CooldownStore } from "./cooldown-store";
import { DecisionLogStore } from "./decision-log";
import { QuotaReboundCoordinator } from "./quota-rebound";
import {
  enforceStrictNoCreditsBurnAtOpen,
  handleAgentCreateBefore,
  verifyStrictSlotAdmissionSync,
} from "./route-hook";
import { createSwitchAgentProviderTool, executeAuthorizedLocalSwitch } from "./switch-tool";
import { SmartRouterUsageCache, parseCliUsageJsonForTest } from "./usage-cache";

const NOW = Date.parse("2026-12-25T05:00:00.000Z");
const MIN = 60_000;
const HOUR = 3_600_000;

function makeObs(
  overrides: Partial<ProviderObservationEvidence> & {
    provider: string;
    probeId: string;
    observedAtMs: number;
    windows: ProviderObservationEvidence["windows"];
  },
): ProviderObservationEvidence {
  return {
    accountKey: "acct:1111222233334444",
    sourceKind: "cli",
    refreshSeq: 1,
    probeStartedAtMs: overrides.observedAtMs,
    isConflicting: false,
    isMetered: false,
    isFreeOrProtected: false,
    hasPaidCredits: false,
    authStatus: "authenticated",
    planLabel: "Plus",
    ...overrides,
  };
}

function makeCodexCreditsReport(params: {
  sourceId?: string;
  observedAtMs: number;
  weeklyUsedPct?: number;
  fiveHourUsedPct?: number;
  creditsRemaining?: number;
  planLabel?: string;
}): NormalizedUsageReport {
  const weeklyUsed = params.weeklyUsedPct ?? 100;
  const fiveHourUsed = params.fiveHourUsedPct ?? 0;
  return {
    sourceId: params.sourceId ?? "codex",
    status: "available",
    planLabel: params.planLabel ?? "Plus",
    authStatus: "authenticated",
    observedAt: new Date(params.observedAtMs).toISOString(),
    windows: [
      {
        id: "five_hour",
        label: "5h",
        usedPct: fiveHourUsed,
        remainingPct: 100 - fiveHourUsed,
        resetsAt: new Date(params.observedAtMs + 4 * HOUR).toISOString(),
        durationSeconds: 18000,
      },
      {
        id: "weekly",
        label: "Weekly",
        usedPct: weeklyUsed,
        remainingPct: 100 - weeklyUsed,
        resetsAt: new Date(params.observedAtMs + 30 * HOUR).toISOString(),
        durationSeconds: 604800,
      },
    ],
    balances:
      params.creditsRemaining !== undefined
        ? [{ id: "credits", label: "Credits", remaining: params.creditsRemaining, unit: "credits" }]
        : [],
  };
}

function makePumpHarness(opts: {
  dir: string;
  nowRef: { ms: number };
  configRef: { cfg: SmartRouterConfig };
  localAgents?: Array<Record<string, unknown>>;
  peerHosts?: Array<{
    serverId: string;
    label: string;
    state?: "ready" | "busy_process" | "resource_pressure";
    runningAgents?: number;
    disabledFamilies?: string[];
    providerFamilies?: Record<string, string>;
    unreachable?: boolean;
    agents?: Array<Record<string, unknown>>;
  }>;
  botAgent?: Record<string, unknown>;
  localHealthState?: "ready" | "busy_process" | "resource_pressure" | "degraded";
  localCpuBusyPct?: number;
  localMemoryGiB?: number;
  localRunning?: number;
  localFreeDiskGiB?: number | null;
  antigravityModels?: string[];
  peerClientFail?: boolean;
  sendBotError?: Error | null;
  onBotRefresh?: () => Promise<void>;
  onSend?: (id: string, agent: Record<string, unknown>) => Promise<void>;
  isSettingsUsable?: () => boolean;
  recoveryReady?: () => boolean;
  pendingRecoveryWork?: (matches: (work: { provider: string; model: string | null }) => boolean) => boolean;
  checkAntigravityNoCredits?: (providerId: string) => Promise<boolean>;
}) {
  const sentMessages: Array<{ agentId: string; text: string; messageId?: string }> = [];
  const localAgents = new Map<string, Record<string, unknown>>();
  for (const a of opts.localAgents ?? []) localAgents.set(String(a.id), a);
  const botAgent = opts.botAgent ?? {
    id: "bot-manager-1",
    workspaceId: "ws-bot-1",
    provider: "antigravity",
    model: "gemini-4-neon",
    status: "idle",
    title: "Manager",
    cwd: "/tmp/bot",
    archivedAt: null,
    background: false,
    internal: false,
    activeTurn: null,
    labels: { "personal-assistants.bot-id": "primary" },
    metadata: { "personal-assistants.bot-id": "primary" },
  };
  localAgents.set(String(botAgent.id), botAgent);

  const peerAgentMaps = new Map<string, Map<string, Record<string, unknown>>>();
  for (const peer of opts.peerHosts ?? []) {
    const m = new Map<string, Record<string, unknown>>();
    for (const a of peer.agents ?? []) m.set(String(a.id), a);
    peerAgentMaps.set(peer.serverId, m);
  }

  const makeAgentHandle = (map: Map<string, Record<string, unknown>>, id: string) => ({
    refresh: async () => {
      if (id === botAgent.id) await opts.onBotRefresh?.();
      const a = map.get(id);
      return a ? { agent: { ...a } } : null;
    },
    send: async (text: string, sendOpts?: { messageId?: string }) => {
      await opts.onSend?.(id, map.get(id)!);
      if (id === botAgent.id && opts.sendBotError) throw opts.sendBotError;
      sentMessages.push({ agentId: id, text, messageId: sendOpts?.messageId });
    },
  });

  const makePagedList = (map: Map<string, Record<string, unknown>>) => async (listOpts?: {
    page?: { limit?: number; cursor?: string };
  }) => {
    const entries = Array.from(map.values()).map((agent) => ({ agent }));
    const pageSize = Math.min(listOpts?.page?.limit ?? 200, 2);
    const start = listOpts?.page?.cursor ? Number(listOpts.page.cursor) : 0;
    const slice = entries.slice(start, start + pageSize);
    const nextIdx = start + pageSize;
    return {
      entries: slice,
      pageInfo: {
        hasMore: nextIdx < entries.length,
        nextCursor: nextIdx < entries.length ? String(nextIdx) : null,
      },
    };
  };

  const paseo = {
    agents: {
      ref: (id: string) => makeAgentHandle(localAgents, id),
      list: makePagedList(localAgents),
    },
    hosts: {
      list: async () => ({
        self: { serverId: "srv-local", label: "Local" },
        hosts: (opts.peerHosts ?? []).map((p) => ({
          serverId: p.serverId,
          label: p.label,
          enabled: true,
          status: "online",
        })),
      }),
      client: async (serverId: string) => {
        if (opts.peerClientFail || opts.peerHosts?.find((p) => p.serverId === serverId)?.unreachable) {
          throw new Error("peer offline");
        }
        const peerMap = peerAgentMaps.get(serverId) ?? new Map();
        return {
          agents: {
            ref: (id: string) => makeAgentHandle(peerMap, id),
            list: makePagedList(peerMap),
          },
          dispose: async () => {},
        };
      },
    },
    providers: {
      snapshot: async () => ({
        entries: [
          { provider: "claude", label: "Claude", available: true, models: [{ id: "claude-opus-5-6" }] },
          {
            provider: "antigravity",
            label: "Antigravity",
            available: true,
            models: (opts.antigravityModels ?? ["gemini-4-neon", "claude-opus-5-5"]).map((id) => ({ id })),
          },
          { provider: "codex", label: "Codex", available: true, models: [{ id: "gpt-6.3-astra" }] },
          { provider: "codex-paid", label: "Codex Paid", available: true, models: [{ id: "gpt-6.3-astra" }] },
        ],
      }),
    },
  } as never;

  const cooldownStore = new CooldownStore(join(opts.dir, "cooldowns.json"));
  const evidenceOverlay = new Map<string, ProviderObservationEvidence>();
  const reportsOverlay: NormalizedUsageReport[] = [];

  const usageCache = new SmartRouterUsageCache({
    cooldownStore,
    statePath: join(opts.dir, "router-state.json"),
    now: () => opts.nowRef.ms,
    probeUsage: async () => [],
    readProviderMeta: async () => [
      { id: "opencode", label: "OpenCode", extendsProvider: null, baseFamily: "other", enabled: true, isCustomProfile: false, billingMode: "metered", hasApiKeyEnv: false, baseUrlHost: null, isolatedHomePath: null, authStatus: "authenticated", accountLabel: null },
      { id: "claude", label: "Claude", extendsProvider: null, baseFamily: "claude", enabled: true, isCustomProfile: false, billingMode: "subscription", hasApiKeyEnv: false, baseUrlHost: null, isolatedHomePath: null, authStatus: "authenticated", accountLabel: null },
      { id: "antigravity", label: "Antigravity", extendsProvider: null, baseFamily: "better-paseo-antigravity", enabled: true, isCustomProfile: false, billingMode: "subscription", hasApiKeyEnv: false, baseUrlHost: null, isolatedHomePath: null, authStatus: "authenticated", accountLabel: null },
      { id: "codex", label: "Codex", extendsProvider: null, baseFamily: "codex", enabled: true, isCustomProfile: false, billingMode: "subscription", hasApiKeyEnv: false, baseUrlHost: null, isolatedHomePath: null, authStatus: "authenticated", accountLabel: null },
      { id: "codex-paid", label: "Codex Paid", extendsProvider: "codex", baseFamily: "codex", enabled: true, isCustomProfile: true, billingMode: "subscription", hasApiKeyEnv: false, baseUrlHost: null, isolatedHomePath: null, authStatus: "authenticated", accountLabel: null },
    ],
    readDisabledProviders: async () => new Set<string>(),
  });

  const seedEvidence = (
    sample: ProviderObservationEvidence,
    report?: NormalizedUsageReport | null,
  ) => {
    evidenceOverlay.set(sample.provider, sample);
    if (report === null) {
      const idx = reportsOverlay.findIndex((r) => r.sourceId === sample.provider);
      if (idx >= 0) reportsOverlay.splice(idx, 1);
      return;
    }
    const resolvedReport: NormalizedUsageReport = report ?? {
      sourceId: sample.provider,
      status: "available",
      planLabel: sample.planLabel ?? "Plus",
      authStatus: sample.authStatus ?? "authenticated",
      observedAt: new Date(sample.observedAtMs).toISOString(),
      windows: sample.windows.map((w) => ({
        id: w.windowId,
        label: w.label,
        usedPct: w.usedPct,
        remainingPct: w.remainingPct,
        resetsAt: w.resetsAtMs !== null ? new Date(w.resetsAtMs).toISOString() : null,
        durationSeconds: w.durationSeconds,
        ...(w.fiveHourDisabled === true ? { fiveHourDisabled: true } : {}),
      })),
      balances:
        sample.creditsState === "positive" && typeof sample.creditsRemaining === "number"
          ? [{ id: "credits", label: "Credits", unit: "credits", remaining: sample.creditsRemaining }]
          : [],
    };
    const idx = reportsOverlay.findIndex((r) => r.sourceId === resolvedReport.sourceId);
    if (idx >= 0) reportsOverlay[idx] = resolvedReport;
    else reportsOverlay.push(resolvedReport);
  };

  // Seed healthy Manager execution slot (Antigravity Gemini) by default.
  const seedBotHealthy = (observedAtMs: number, refreshSeq = 1) => {
    seedEvidence(
      makeObs({
        provider: "antigravity",
        accountKey: "agy:bot-exec-slot",
        sourceKind: "antigravity",
        probeId: `bot-p-${refreshSeq}`,
        refreshSeq,
        observedAtMs,
        windows: [
          { windowId: "gemini-weekly", label: "Gemini Weekly", windowKind: "weekly", modelPool: "gemini", usedPct: 30, remainingPct: 70, resetsAtMs: observedAtMs + 96 * HOUR, durationSeconds: 604800 },
          { windowId: "gemini-5h", label: "Gemini 5h", windowKind: "session", modelPool: "gemini", usedPct: 10, remainingPct: 90, resetsAtMs: observedAtMs + 3 * HOUR, durationSeconds: 18000 },
        ],
      }),
    );
  };
  seedBotHealthy(opts.nowRef.ms - 5_000, 1);

  const origPeekLatest = usageCache.peekLatestEvidence.bind(usageCache);
  usageCache.peekLatestEvidence = (provider: string, model?: string | null) =>
    evidenceOverlay.get(provider) ?? origPeekLatest(provider, model);
  usageCache.peekAllLatestEvidence = () => Array.from(evidenceOverlay.values());
  const origPeekReports = usageCache.peekReports.bind(usageCache);
  usageCache.peekReports = () =>
    reportsOverlay.length > 0 ? [...reportsOverlay] : origPeekReports();
  usageCache.getStableAccountKey = (providerId: string) =>
    evidenceOverlay.get(providerId)?.accountKey ?? null;

  const healthStateRef = {
    state: (opts.localHealthState ?? "ready") as "ready" | "busy_process" | "resource_pressure" | "degraded",
    freeDiskGiB: opts.localFreeDiskGiB !== undefined ? opts.localFreeDiskGiB : 50,
  };

  const localHealth = () => {
    const cpuBusyPct = opts.localCpuBusyPct ?? (healthStateRef.state === "ready" ? 15 : 90);
    const availableMemoryGiB = opts.localMemoryGiB ?? (healthStateRef.state === "ready" ? 8 : 1);
    const maxCpuPct = opts.configRef.cfg.cluster.maxCpuBusyPct;
    const minMemGiB = opts.configRef.cfg.cluster.minAvailableMemoryGiB;
    return {
      serverId: "srv-local",
      label: "Local",
      isSelf: true,
      online: true,
      sampledAt: new Date(opts.nowRef.ms).toISOString(),
      state: healthStateRef.state,
      reason: healthStateRef.state === "ready" ? "空闲可用" : "繁忙",
      hostRole: "auto" as const,
      preferredForHeavy: false,
      hostNote: "",
      cpuCores: 8,
      loadAvg1m: 1.0,
      cpuBusyPct,
      totalMemoryGiB: 16,
      availableMemoryGiB,
      freeDiskGiB: healthStateRef.freeDiskGiB,
      runningAgents: opts.localRunning ?? 0,
      worktree: { status: "ready" as const, freeDiskGiB: healthStateRef.freeDiskGiB },
      headroom: {
        cpuCores: Math.max(0, (8 * maxCpuPct) / 100 - (8 * cpuBusyPct) / 100),
        memoryGiB: Math.max(0, availableMemoryGiB - minMemGiB),
        processCpuCores: 0,
        processRssGiB: 0,
      },
      busyProcessMatches: healthStateRef.state === "busy_process" ? ["xcodebuild"] : [],
      resourceLocks: [],
      availableProviders: ["claude", "antigravity", "codex"],
      availableFamilies: ["claude", "better-paseo-antigravity", "codex"] as const,
      disabledFamilies: [] as const,
      providerFamilies: { claude: "claude", antigravity: "better-paseo-antigravity", codex: "codex" } as const,
      eligibleForOffload: healthStateRef.state === "ready",
      telemetrySource: "smart_router_rpc" as const,
    };
  };
  const clusterHealth = {
    collectLocalHostHealth: async () => localHealth(),
    collectClusterStatus: async () => ({
      generatedAt: new Date(opts.nowRef.ms).toISOString(),
      selfServerId: "srv-local",
      hosts: [
        localHealth(),
        ...(opts.peerHosts ?? []).map((p) => ({
          serverId: p.serverId,
          label: p.label,
          isSelf: false,
          online: true,
          sampledAt: new Date(opts.nowRef.ms).toISOString(),
          state: p.state ?? "ready",
          reason: "ok",
          hostRole: "compute" as const,
          preferredForHeavy: true,
          hostNote: "",
          cpuCores: 12,
          loadAvg1m: 1.0,
          cpuBusyPct: 20,
          totalMemoryGiB: 32,
          availableMemoryGiB: 18,
          freeDiskGiB: 100,
          runningAgents: p.runningAgents ?? 0,
          maxRunningAgents: 4,
          busyProcessMatches: [],
          availableProviders: ["antigravity", "codex"],
          availableFamilies: ["better-paseo-antigravity", "codex"] as const,
          disabledFamilies: (p.disabledFamilies ?? []) as never,
          providerFamilies: p.providerFamilies ?? {},
          eligibleForOffload: true,
          telemetrySource: "smart_router_rpc" as const,
        })),
      ],
      recommendations: {
        heavyNonClaude: { serverId: "srv-local", label: "Local", reason: "ok" },
        lightweight: { serverId: "srv-local", label: "Local", reason: "ok" },
        claudeOnly: { serverId: "srv-local", label: "Local", reason: "ok" },
      },
    }),
  } as unknown as ClusterHealthCollector;

  const createCoordinator = () =>
    new QuotaReboundCoordinator({
      statePath: join(opts.dir, "quota-rebound-state.json"),
      pumpStatePath: join(opts.dir, "expiring-pump-state.json"),
      now: () => opts.nowRef.ms,
      getConfig: () => opts.configRef.cfg,
      isSettingsUsable: opts.isSettingsUsable ?? (() => true),
      isRecoveryReady: opts.recoveryReady ?? (() => true),
      hasPendingRecoveryWork: opts.pendingRecoveryWork ?? (() => false),
      cooldownStore,
      usageCache,
      clusterHealth,
      triggerAutoResumeWake: async () => 0,
      checkAntigravityNoCredits: opts.checkAntigravityNoCredits ?? (async () => true),
    });

  const coordinator = createCoordinator();

  return {
    paseo,
    cooldownStore,
    usageCache,
    clusterHealth,
    coordinator,
    createCoordinator,
    sentMessages,
    localAgents,
    peerAgentMaps,
    evidenceOverlay,
    reportsOverlay,
    healthStateRef,
    seedEvidence,
    seedBotHealthy,
    dispose: () => {
      coordinator.dispose();
      usageCache.dispose();
      cooldownStore.dispose();
    },
  };
}

describe("Expiring free credits vs protected/paid credits boundary (C1–C4, M2)", () => {
  test("literal MCP quotes preserve strict billing across conflicting labels in either order", () => {
    const key = "smart-router.no-credits-burn";
    const quoted = '"smart-router.no-credits-burn"';
    const disabled = { [key]: "false" };
    const strict = { [quoted]: "true" };
    expect(hasNoCreditsBurnOptOut({}, strict)).toBe(true);
    expect(hasNoCreditsBurnOptOut({}, { ...disabled, ...strict })).toBe(true);
    expect(hasNoCreditsBurnOptOut({}, { ...strict, ...disabled })).toBe(true);
    expect(hasNoCreditsBurnOptOut({}, { ['  " smart-router.no-credits-burn " ']: ' " 1 " ' })).toBe(true);
    expect(hasNoCreditsBurnOptOut({}, { [key]: '"TrUe"' })).toBe(true);
    expect(hasNoCreditsBurnOptOut({ "smart-router.noCreditsBurn": true }, disabled)).toBe(true);
    expect(hasNoCreditsBurnOptOut({}, Object.create(strict))).toBe(false);
    // Protective underscore & single-quote aliases catch Antigravity key mangling on detached tasks.
    expect(hasNoCreditsBurnOptOut({}, { smart_router_no_credits_burn: "true" })).toBe(true);
    expect(hasNoCreditsBurnOptOut({}, { "'smart-router.no-credits-burn'": "'true'" })).toBe(true);
    expect(hasNoCreditsBurnOptOut({}, { smart_router_no_credits_burn: "false" })).toBe(false);
    for (const other of ['"' + key, key + '"', '"' + quoted + '"', key + ".extra",
      key.toUpperCase(), "smart-router.noCreditsBurn"]) {
      expect(hasNoCreditsBurnOptOut({}, { [other]: "true" })).toBe(false);
    }
    for (const value of ['"false"', '"true', '""true""', "true-ish", "on", "yes", "0"]) {
      expect(hasNoCreditsBurnOptOut({}, { [quoted]: value })).toBe(false);
    }
  });

  test("canonical helpers fail closed on omitted/paid/expired/malformed/account-mismatched credits and permit authorized expiring_free", () => {
    const acctA = "acct:aaaa1111bbbb2222";
    const acctB = "acct:cccc3333dddd4444";

    expect(
      isAuthorizedExpiringFreeCredits({ allowCreditsBurn: false, creditsKind: "expiring_free" }, { nowMs: NOW }),
    ).toBe(false);
    expect(
      isAuthorizedExpiringFreeCredits({ allowCreditsBurn: true }, { nowMs: NOW }),
    ).toBe(false);
    expect(
      isAuthorizedExpiringFreeCredits({ allowCreditsBurn: true, creditsKind: "paid" }, { nowMs: NOW }),
    ).toBe(false);
    expect(
      isAuthorizedExpiringFreeCredits(
        { allowCreditsBurn: true, creditsKind: "expiring_free", creditsExpiresAt: "2026-12-24T00:00:00Z" },
        { nowMs: NOW },
      ),
    ).toBe(false);
    expect(
      isAuthorizedExpiringFreeCredits(
        { allowCreditsBurn: true, creditsKind: "expiring_free", creditsExpiresAt: "not-a-date" },
        { nowMs: NOW },
      ),
    ).toBe(false);
    expect(
      isAuthorizedExpiringFreeCredits(
        { allowCreditsBurn: true, creditsKind: "expiring_free", creditsAccountKey: acctA },
        { nowMs: NOW, accountKey: acctB },
      ),
    ).toBe(false);
    expect(
      isAuthorizedExpiringFreeCredits(
        { allowCreditsBurn: true, creditsKind: "expiring_free", creditsAccountKey: acctA },
        { nowMs: NOW, accountKey: null },
      ),
    ).toBe(false);

    const validCtrl = {
      paused: false,
      billingMode: "auto" as const,
      allowCreditsBurn: true,
      creditsKind: "expiring_free" as const,
      creditsExpiresAt: "2026-12-31T23:59:59Z",
      creditsAccountKey: acctA,
      note: "",
    };
    expect(isAuthorizedExpiringFreeCredits(validCtrl, { nowMs: NOW, accountKey: acctA })).toBe(true);
    expect(isBlockedByNoCreditsBurn(validCtrl, { nowMs: NOW, accountKey: acctA })).toBe(false);
    expect(isBlockedByNoCreditsBurn(validCtrl, { nowMs: NOW, accountKey: acctB })).toBe(true);
    expect(
      isBlockedByNoCreditsBurn(validCtrl, { nowMs: Date.parse("2027-01-01T00:00:01Z"), accountKey: acctA }),
    ).toBe(true);

    // Malformed creditsExpiresAt degrades ONLY that slot to paid without breaking whole config parsing (M2).
    const parsed = tryParseSmartRouterConfig({
      providerControls: {
        codex: { allowCreditsBurn: true, creditsKind: "expiring_free", creditsExpiresAt: "invalid-date" },
      },
    });
    expect(parsed.ok).toBe(true);
    expect(isBlockedByNoCreditsBurn(parsed.config.providerControls.codex, { nowMs: NOW })).toBe(true);

    // stripCreditsBurnFromControls preserves authorized expiring_free while whole-slot excluding paid/unmarked.
    const stripped = stripCreditsBurnFromControls(
      {
        "codex-free": validCtrl,
        "codex-paid": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
      },
      { nowMs: NOW, getAccountKey: () => acctA },
    );
    expect(stripped["codex-free"]?.paused).toBe(false);
    expect(stripped["codex-free"]?.allowCreditsBurn).toBe(true);
    expect(stripped["codex-paid"]?.paused).toBe(true);
    expect(stripped["codex-paid"]?.allowCreditsBurn).toBe(false);
  });

  test("C1: strict direct native launch and manual draft override block paid/expired/metered slots even with directReroute=false and permit fresh authorized expiring_free", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-c1-strict-"));
    try {
      const acctA = hashAnonymousAccountId("acct", "acct-alpha");
      const nowRef = { ms: NOW };
      const freshReport = makeCodexCreditsReport({
        sourceId: "codex",
        observedAtMs: NOW - 10_000,
        weeklyUsedPct: 100,
        fiveHourUsedPct: 0,
        creditsRemaining: 7500,
      });
      const cooldownStore = new CooldownStore(join(dir, "cooldowns.json"));
      const decisionLog = new DecisionLogStore(join(dir, "decisions.json"));
      const usageCache = new SmartRouterUsageCache({
        cooldownStore,
        statePath: join(dir, "router-state.json"),
        now: () => nowRef.ms,
        probeUsage: async () => [
          {
            ...freshReport,
            observedAt: new Date(nowRef.ms - 10_000).toISOString(),
          },
        ],
        readProviderMeta: async () => [
          { id: "codex", label: "Codex", extendsProvider: null, baseFamily: "codex", enabled: true, isCustomProfile: false, billingMode: "subscription", hasApiKeyEnv: false, baseUrlHost: null, isolatedHomePath: null, authStatus: "authenticated", accountLabel: null },
          { id: "codex-api", label: "Codex API", extendsProvider: "codex", baseFamily: "codex", enabled: true, isCustomProfile: true, billingMode: "metered", hasApiKeyEnv: true, baseUrlHost: "api.example.test", isolatedHomePath: null, authStatus: "authenticated", accountLabel: null },
        ],
        readDisabledProviders: async () => new Set<string>(),
      });
      usageCache.getStableAccountKey = () => acctA;

      const paseo = {
        providers: {
          snapshot: async () => ({
            entries: [
              { provider: "codex", label: "Codex", available: true, models: [{ id: "gpt-6.3-astra" }], modes: [] },
              { provider: "codex-api", label: "Codex API", available: true, models: [{ id: "gpt-6.3-astra" }], modes: [] },
            ],
          }),
        },
      } as never;

      await usageCache.refreshUsage(paseo, { forceRefresh: true });

      const buildConfig = (codexCtrl: SmartRouterConfig["providerControls"][string]) =>
        parseSmartRouterConfig({
          routes: [
            {
              id: "bug",
              name: "Bug",
              strategy: "priority",
              candidates: [
                { provider: "codex", model: "gpt-6.3-astra", tier: "primary", enabled: true },
                { provider: "codex-api", model: "gpt-6.3-astra", tier: "fallback", enabled: true },
              ],
            },
          ],
          policy: {
            codexFast: { enabled: false },
            exhaustionBehavior: "allow_fallback_tier",
          },
          providerControls: {
            codex: codexCtrl,
          },
        });

      const directPayload = (provider: string, labelOnly = false) =>
        ({
          request: {
            config: {
              provider,
              model: "gpt-6.3-astra",
              providerOptions: { service_tier: "default" },
            },
            labels: labelOnly ? { '"smart-router.no-credits-burn"': "true" } : {},
            metadata: {
              [SMART_ROUTER_NO_CREDITS_BURN_METADATA_KEY]: !labelOnly,
              [SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]: false,
            },
          },
        }) as never;

      // 1) Paid / unmarked allowCreditsBurn slot blocked even with directReroute=false, Fast off, pinned service_tier.
      await expect(
        handleAgentCreateBefore(directPayload("codex", true), {
          paseo,
          getConfig: () => buildConfig({ paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" }),
          usageCache,
          decisionLog,
          cooldownStore,
          now: () => nowRef.ms,
          isSettingsUsable: () => true,
        }),
      ).rejects.toThrow("noCreditsBurn");

      // 2) Expired expiring_free slot blocked on direct native launch.
      await expect(
        handleAgentCreateBefore(directPayload("codex"), {
          paseo,
          getConfig: () =>
            buildConfig({
              paused: false,
              billingMode: "auto",
              allowCreditsBurn: true,
              creditsKind: "expiring_free",
              creditsExpiresAt: "2026-12-24T23:59:59Z",
              creditsAccountKey: acctA,
              note: "",
            }),
          usageCache,
          decisionLog,
          cooldownStore,
          now: () => nowRef.ms,
          isSettingsUsable: () => true,
        }),
      ).rejects.toThrow("noCreditsBurn");

      // 3) Metered API slot blocked on strict direct launch.
      await expect(
        handleAgentCreateBefore(directPayload("codex-api"), {
          paseo,
          getConfig: () => buildConfig({ paused: false, billingMode: "auto", allowCreditsBurn: false, note: "" }),
          usageCache,
          decisionLog,
          cooldownStore,
          now: () => nowRef.ms,
          isSettingsUsable: () => true,
        }),
      ).rejects.toThrow("按量");

      // 4) Authorized non-expired expiring_free slot with matching accountKey & fresh positive credits SUCCEEDS,
      // and direct native strict launch strips CODEX_HOME overrides (Finding #2).
      const okDirect = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "codex",
              model: "gpt-6.3-astra",
              providerOptions: { service_tier: "default" },
            },
            env: { CODEX_HOME: "/tmp/hijack-paid", KEEP_VAR: "ok" },
            metadata: {
              [SMART_ROUTER_NO_CREDITS_BURN_METADATA_KEY]: true,
              [SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]: false,
            },
          },
          runtime: { labels: {} },
        } as never,
        {
          paseo,
          getConfig: () =>
            buildConfig({
              paused: false,
              billingMode: "auto",
              allowCreditsBurn: true,
              creditsKind: "expiring_free",
              creditsExpiresAt: "2026-12-31T23:59:59Z",
              creditsAccountKey: acctA,
              note: "",
            }),
          usageCache,
          decisionLog,
          cooldownStore,
          now: () => nowRef.ms,
          isSettingsUsable: () => true,
        },
      );
      expect(okDirect?.config?.provider).toBe("codex");
      expect(okDirect?.env).toEqual({ KEEP_VAR: "ok" });

      // Finding #3: blank/whitespace and calendar-invalid creditsExpiresAt fail closed.
      expect(Number.isNaN(parseCreditsExpiresAtMs("   "))).toBe(true);
      expect(Number.isNaN(parseCreditsExpiresAtMs("2027-02-30T12:00:00Z"))).toBe(true);
      for (const badExpiry of ["   ", "2027-02-30T12:00:00Z"]) {
        await expect(
          handleAgentCreateBefore(directPayload("codex"), {
            paseo,
            getConfig: () =>
              buildConfig({
                paused: false,
                billingMode: "auto",
                allowCreditsBurn: true,
                creditsKind: "expiring_free",
                creditsExpiresAt: badExpiry,
                creditsAccountKey: acctA,
                note: "",
              }),
            usageCache,
            decisionLog,
            cooldownStore,
            now: () => nowRef.ms,
            isSettingsUsable: () => true,
          }),
        ).rejects.toThrow("noCreditsBurn");
      }

      // Finding #4 & #7: label-only strict open hook enforces whole-slot isolation (unauthorized
      // credits-bearing slot and stale-balance expiring_free slot are blocked even below cutoff),
      // while fresh authorized expiring_free strips CODEX_HOME and opens cleanly.
      await expect(
        enforceStrictNoCreditsBurnAtOpen(
          {
            provider: "codex",
            purpose: "interactive",
            labels: { [SMART_ROUTER_NO_CREDITS_BURN_LABEL_KEY]: "true" },
            metadata: {},
            env: { CODEX_HOME: "/tmp/other" },
          },
          {
            paseo,
            getConfig: () =>
              buildConfig({ paused: false, billingMode: "auto", allowCreditsBurn: false, note: "" }),
            usageCache,
            cooldownStore,
            now: () => nowRef.ms,
            isSettingsUsable: () => true,
          },
        ),
      ).rejects.toThrow("严格");

      const openOk = await enforceStrictNoCreditsBurnAtOpen(
        {
          provider: "codex",
          purpose: "interactive",
          labels: { [SMART_ROUTER_NO_CREDITS_BURN_LABEL_KEY]: "true" },
          metadata: {},
          env: { CODEX_HOME: "/tmp/other", SAFE: "1" },
        },
        {
          paseo,
          getConfig: () =>
            buildConfig({
              paused: false,
              billingMode: "auto",
              allowCreditsBurn: true,
              creditsKind: "expiring_free",
              creditsExpiresAt: "2026-12-31T23:59:59Z",
              creditsAccountKey: acctA,
              note: "",
            }),
          usageCache,
          cooldownStore,
          now: () => nowRef.ms,
          isSettingsUsable: () => true,
        },
      );
      expect(openOk.envChanged).toBe(true);
      expect(openOk.nextEnv).toEqual({ SAFE: "1" });

      // Finding #5: synchronous pre-send guard catches stale balance after time advances past 60s.
      const staleSync = verifyStrictSlotAdmissionSync({
        provider: "codex",
        model: "gpt-6.3-astra",
        config: buildConfig({
          paused: false,
          billingMode: "auto",
          allowCreditsBurn: true,
          creditsKind: "expiring_free",
          creditsExpiresAt: "2026-12-31T23:59:59Z",
          creditsAccountKey: acctA,
          note: "",
        }),
        settingsUsable: true,
        usageCache,
        cooldownStore,
        nowMs: nowRef.ms + 90_000,
      });
      expect(staleSync.admitted).toBe(false);

      // Finding #12: evaluateSameFamilySlots admits account-bound expiring_free when getAccountKey is supplied.
      const sameFam = evaluateSameFamilySlots({
        baseFamily: "codex",
        slotIds: ["codex"],
        model: "gpt-6.3-astra",
        routes: [],
        policy: parseSmartRouterConfig({}).policy,
        reports: usageCache.peekReports(),
        availableProviders: new Set(["codex"]),
        providerControls: {
          codex: {
            paused: false,
            billingMode: "auto",
            allowCreditsBurn: true,
            creditsKind: "expiring_free",
            creditsExpiresAt: "2026-12-31T23:59:59Z",
            creditsAccountKey: acctA,
            note: "",
          },
        },
        providerMeta: usageCache.peekProviderMeta(),
        nowMs: nowRef.ms,
        strictNoCreditsBurn: true,
        getAccountKey: () => acctA,
      });
      expect(sameFam[0]?.evaluation.status).toBe("healthy");

      // 5) Manual draft override targeting metered_gated on strict routed session MUST NOT bypass guard.
      await expect(
        handleAgentCreateBefore(
          {
            request: {
              config: { provider: "smart-router", model: "bug" },
              labels: { '"smart-router.no-credits-burn"': ' "true" ' },
              metadata: {
                [SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY]: {
                  routeId: "bug",
                  provider: "codex-api",
                  model: "gpt-6.3-astra",
                },
              },
            },
          } as never,
          {
            paseo,
            getConfig: () => buildConfig({ paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" }),
            usageCache,
            decisionLog,
            cooldownStore,
            now: () => nowRef.ms,
            isSettingsUsable: () => true,
          },
        ),
      ).rejects.toThrow(/按量未授权|没有可用的候选引擎/);

      // 6) Settings unusable fails closed on strict direct launch.
      await expect(
        handleAgentCreateBefore(directPayload("codex"), {
          paseo,
          getConfig: () =>
            buildConfig({
              paused: false,
              billingMode: "auto",
              allowCreditsBurn: true,
              creditsKind: "expiring_free",
              creditsExpiresAt: "2026-12-31T23:59:59Z",
              creditsAccountKey: acctA,
              note: "",
            }),
          usageCache,
          decisionLog,
          cooldownStore,
          now: () => nowRef.ms,
          isSettingsUsable: () => false,
        }),
      ).rejects.toThrow("不可用");

      usageCache.dispose();
      cooldownStore.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("B03 unified contract: manual strict launch/open/sync/switch, parse tolerance, 3-way identity, and pre-send expiry race all fail closed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-b03-unified-"));
    try {
      const acctA = hashAnonymousAccountId("acct", "acct-alpha");
      const acctB = hashAnonymousAccountId("acct", "acct-beta");
      const nowRef = { ms: NOW };
      const freshReport: NormalizedUsageReport = {
        ...makeCodexCreditsReport({
          sourceId: "codex",
          observedAtMs: NOW - 10_000,
          weeklyUsedPct: 100,
          fiveHourUsedPct: 0,
          creditsRemaining: 7500,
        }),
        _accountId: "acct-alpha",
      };
      const cooldownStore = new CooldownStore(join(dir, "cooldowns.json"));
      const decisionLog = new DecisionLogStore(join(dir, "decisions.json"));
      const usageCache = new SmartRouterUsageCache({
        cooldownStore,
        statePath: join(dir, "router-state.json"),
        now: () => nowRef.ms,
        probeUsage: async () => [
          {
            ...freshReport,
            observedAt: new Date(nowRef.ms - 10_000).toISOString(),
          },
        ],
        readProviderMeta: async () => [
          { id: "codex", label: "Codex", extendsProvider: null, baseFamily: "codex", enabled: true, isCustomProfile: false, billingMode: "subscription", hasApiKeyEnv: false, baseUrlHost: null, isolatedHomePath: null, authStatus: "authenticated", accountLabel: null },
        ],
        readDisabledProviders: async () => new Set<string>(),
      });
      let liveAccountKeyOverride: string | null | undefined = undefined;
      const origGetStable = usageCache.getStableAccountKey.bind(usageCache);
      usageCache.getStableAccountKey = (providerId: string, model?: string | null) =>
        liveAccountKeyOverride !== undefined
          ? liveAccountKeyOverride
          : origGetStable(providerId, model);

      const paseo = {
        providers: {
          snapshot: async () => ({
            entries: [
              { provider: "codex", label: "Codex", available: true, models: [{ id: "gpt-6.3-astra" }], modes: [] },
            ],
          }),
        },
      } as never;

      await usageCache.refreshUsage(paseo, { forceRefresh: true });

      const validCtrl: SmartRouterConfig["providerControls"][string] = {
        paused: false,
        billingMode: "auto",
        allowCreditsBurn: true,
        creditsKind: "expiring_free",
        creditsExpiresAt: "2026-12-31T23:59:59+08:00",
        creditsAccountKey: acctA,
        note: "",
      };
      const validExpMs = Date.parse("2026-12-31T23:59:59+08:00");
      expect(
        resolveAuthorizedExpiringFreeCreditsExpiresAtMs(validCtrl, {
          nowMs: validExpMs - 1,
          accountKey: acctA,
        }),
      ).toBe(validExpMs);
      // Exact expiry, post-expiry, and non-finite nowMs all fail closed.
      for (const badNow of [validExpMs, validExpMs + 1, Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]) {
        expect(isAuthorizedExpiringFreeCredits(validCtrl, { nowMs: badNow, accountKey: acctA })).toBe(false);
      }

      // Positive control: complete expiring_free config succeeds identically in pump and strict launch/open/sync.
      const validCfg = parseSmartRouterConfig({
        policy: { codexFast: { enabled: false } },
        providerControls: { codex: validCtrl },
      });
      const validPumpHits = evaluateExpiringPumpCandidates({
        samples: usageCache.peekAllLatestEvidence(),
        reports: usageCache.peekReports(),
        policy: validCfg.policy,
        pumpPolicy: validCfg.recovery.quotaRebound.expiringPump,
        providerControls: validCfg.providerControls,
        getAccountKey: (prov) => usageCache.getStableAccountKey(prov),
        nowMs: nowRef.ms,
      }).filter((c) => c.kind === "expiring_free_credits");
      expect(validPumpHits).toHaveLength(1);
      expect(validPumpHits[0]?.creditsExpiresAtMs).toBe(validExpMs);
      expect(
        verifyStrictSlotAdmissionSync({
          provider: "codex",
          model: "gpt-6.3-astra",
          config: validCfg,
          settingsUsable: true,
          usageCache,
          cooldownStore,
          nowMs: nowRef.ms,
        }).admitted,
      ).toBe(true);

      // Non-regression: normal non-strict paid credits burn & strict pure subscription remain permitted.
      const paidCtrl = { paused: false, billingMode: "auto" as const, allowCreditsBurn: true, note: "" };
      expect(canBurnCreditsForSession(paidCtrl, false, { nowMs: nowRef.ms, accountKey: acctA })).toBe(true);
      expect(canBurnCreditsForSession(paidCtrl, true, { nowMs: nowRef.ms, accountKey: acctA })).toBe(false);
      expect(
        isBlockedByNoCreditsBurn(
          { paused: false, billingMode: "auto", allowCreditsBurn: false, note: "" },
          { nowMs: nowRef.ms, accountKey: acctA, hasCreditsBalance: false },
        ),
      ).toBe(false);

      // 3-way account identity parity: sample=acctA with live=null or live=acctB rejected by pump.
      for (const badLive of [null, acctB]) {
        liveAccountKeyOverride = badLive;
        const mismatchPump = evaluateExpiringPumpCandidates({
          samples: usageCache.peekAllLatestEvidence(),
          reports: usageCache.peekReports(),
          policy: validCfg.policy,
          pumpPolicy: validCfg.recovery.quotaRebound.expiringPump,
          providerControls: validCfg.providerControls,
          getAccountKey: (prov) => usageCache.getStableAccountKey(prov),
          nowMs: nowRef.ms,
        }).filter((c) => c.kind === "expiring_free_credits");
        expect(mismatchPump).toHaveLength(0);
      }
      liveAccountKeyOverride = undefined;

      // Fresh sample paired with stale (70s) or future-skewed (+10s) routing report rejected by pump.
      for (const badReportObsMs of [nowRef.ms - 70_000, nowRef.ms + 10_000]) {
        const badReports = usageCache.peekReports().map((r) => ({
          ...r,
          observedAt: new Date(badReportObsMs).toISOString(),
        }));
        const staleReportPump = evaluateExpiringPumpCandidates({
          samples: usageCache.peekAllLatestEvidence(),
          reports: badReports,
          policy: validCfg.policy,
          pumpPolicy: validCfg.recovery.quotaRebound.expiringPump,
          providerControls: validCfg.providerControls,
          getAccountKey: (prov) => usageCache.getStableAccountKey(prov),
          nowMs: nowRef.ms,
        }).filter((c) => c.kind === "expiring_free_credits");
        expect(staleReportPump).toHaveLength(0);
      }

      // Incomplete expiring_free configurations fail closed identically across pump and manual strict paths.
      const baseControl = {
        paused: false,
        billingMode: "auto" as const,
        allowCreditsBurn: true,
        creditsKind: "expiring_free" as const,
        note: "",
      };
      const incompleteControls: Array<SmartRouterConfig["providerControls"][string]> = [
        { ...baseControl, creditsAccountKey: acctA },
        { ...baseControl, creditsExpiresAt: "2026-12-31T23:59:59Z" },
        { ...baseControl },
        { ...baseControl, creditsExpiresAt: "2026-12-31T23:59:59", creditsAccountKey: acctA },
      ];

      for (const ctrl of incompleteControls) {
        const cfg = parseSmartRouterConfig({
          policy: { codexFast: { enabled: false } },
          providerControls: { codex: ctrl },
        });
        const pumpHits = evaluateExpiringPumpCandidates({
          samples: usageCache.peekAllLatestEvidence(),
          reports: usageCache.peekReports(),
          policy: cfg.policy,
          pumpPolicy: cfg.recovery.quotaRebound.expiringPump,
          providerControls: cfg.providerControls,
          getAccountKey: (prov) => usageCache.getStableAccountKey(prov),
          nowMs: nowRef.ms,
        }).filter((c) => c.kind === "expiring_free_credits");
        expect(pumpHits).toHaveLength(0);

        expect(isAuthorizedExpiringFreeCredits(ctrl, { nowMs: nowRef.ms, accountKey: acctA })).toBe(false);
        expect(
          isBlockedByNoCreditsBurn(ctrl, {
            nowMs: nowRef.ms,
            accountKey: acctA,
            providerId: "codex",
            hasCreditsBalance: true,
            creditsFresh: true,
          }),
        ).toBe(true);
        expect(canBurnCreditsForSession(ctrl, true, { nowMs: nowRef.ms, accountKey: acctA })).toBe(false);
        expect(canBurnCreditsForSession(ctrl, false, { nowMs: nowRef.ms, accountKey: acctA })).toBe(true);

        // Rollback-safe write normalization strips incomplete expiring_free while keeping allowCreditsBurn.
        const normalized = normalizeSmartRouterConfigForWrite(cfg);
        expect(normalized.providerControls.codex?.allowCreditsBurn).toBe(true);
        expect(normalized.providerControls.codex?.creditsKind).toBeUndefined();
        expect(normalized.providerControls.codex?.creditsExpiresAt).toBeUndefined();
        expect(normalized.providerControls.codex?.creditsAccountKey).toBeUndefined();

        await expect(
          handleAgentCreateBefore(
            {
              request: {
                config: {
                  provider: "codex",
                  model: "gpt-6.3-astra",
                  providerOptions: { service_tier: "default" },
                },
                metadata: {
                  [SMART_ROUTER_NO_CREDITS_BURN_METADATA_KEY]: true,
                  [SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]: false,
                },
              },
              runtime: { labels: {} },
            } as never,
            {
              paseo,
              getConfig: () => cfg,
              usageCache,
              decisionLog,
              cooldownStore,
              now: () => nowRef.ms,
              isSettingsUsable: () => true,
            },
          ),
        ).rejects.toThrow("noCreditsBurn");

        await expect(
          enforceStrictNoCreditsBurnAtOpen(
            {
              provider: "codex",
              purpose: "interactive",
              labels: { [SMART_ROUTER_NO_CREDITS_BURN_LABEL_KEY]: "true" },
              metadata: {},
              env: {},
              tools: [],
            },
            {
              paseo,
              getConfig: () => cfg,
              usageCache,
              cooldownStore,
              now: () => nowRef.ms,
              isSettingsUsable: () => true,
            },
          ),
        ).rejects.toThrow("严格");

        const syncVerdict = verifyStrictSlotAdmissionSync({
          provider: "codex",
          model: "gpt-6.3-astra",
          config: cfg,
          settingsUsable: true,
          usageCache,
          cooldownStore,
          nowMs: nowRef.ms,
        });
        expect(syncVerdict.admitted).toBe(false);
      }

      // Single-slot parse tolerance: malformed/blank/wrong-type/overlong free-credits fields and
      // invalid allowCreditsBurn degrade ONLY that slot fail-closed, remain host `z.json()`-valid
      // (zero explicit `undefined` properties), and keep direct schema writes rollback-safe.
      const rawHostSettings = {
        providerControls: {
          codex: {
            paused: false,
            billingMode: "subscription",
            allowCreditsBurn: true,
            creditsKind: "expiring_free",
            creditsExpiresAt: 12345,
            creditsAccountKey: "   ",
          },
          "codex-bad-bool": {
            paused: true,
            billingMode: "auto",
            allowCreditsBurn: "true",
            creditsKind: "expiring_free",
            creditsExpiresAt: "2026-12-31T23:59:59Z",
            creditsAccountKey: acctA,
          },
          "codex-overlong": {
            paused: true,
            billingMode: "auto",
            allowCreditsBurn: true,
            creditsKind: "bogus",
            creditsExpiresAt: "x".repeat(80),
            creditsAccountKey: "k".repeat(200),
          },
          "codex-incomplete-rpc": {
            paused: false,
            billingMode: "auto",
            allowCreditsBurn: true,
            creditsKind: "expiring_free",
            creditsAccountKey: acctA,
          },
          "codex-valid": validCtrl,
        },
      };
      const hostParsed = smartRouterSettingsSchema.safeParse(rawHostSettings);
      expect(hostParsed.success).toBe(true);
      if (hostParsed.success) {
        expect(z.json().safeParse(hostParsed.data).success).toBe(true);
        expect(hostParsed.data.providerControls.codex?.billingMode).toBe("subscription");
        expect(hostParsed.data.providerControls.codex?.allowCreditsBurn).toBe(true);
        expect(hostParsed.data.providerControls.codex?.creditsKind).toBeUndefined();
        expect("creditsExpiresAt" in (hostParsed.data.providerControls.codex ?? {})).toBe(false);
        expect(hostParsed.data.providerControls["codex-bad-bool"]?.allowCreditsBurn).toBe(false);
        expect(hostParsed.data.providerControls["codex-bad-bool"]?.paused).toBe(true);
        expect(hostParsed.data.providerControls["codex-overlong"]?.paused).toBe(true);
        expect(hostParsed.data.providerControls["codex-incomplete-rpc"]?.allowCreditsBurn).toBe(true);
        expect(hostParsed.data.providerControls["codex-incomplete-rpc"]?.creditsKind).toBeUndefined();
        expect(isAuthorizedExpiringFreeCredits(hostParsed.data.providerControls["codex-valid"], { nowMs: nowRef.ms, accountKey: acctA })).toBe(true);
      }

      // Real disk ~/.codex/auth.json account switch A -> B invalidates cached A immediately
      // without waiting for a forced usage refresh (Finding 1).
      const diskHome = join(dir, "disk-home");
      await mkdir(join(diskHome, ".codex"), { recursive: true });
      await writeFile(
        join(diskHome, ".codex", "auth.json"),
        JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "acct-alpha" } }),
        "utf8",
      );
      const diskCache = new SmartRouterUsageCache({
        cooldownStore,
        statePath: join(dir, "disk-router-state.json"),
        homeOverride: diskHome,
        now: () => nowRef.ms,
        probeUsage: async () => [
          {
            ...freshReport,
            observedAt: new Date(nowRef.ms - 10_000).toISOString(),
          },
        ],
        readProviderMeta: async () => [
          { id: "codex", label: "Codex", extendsProvider: null, baseFamily: "codex", enabled: true, isCustomProfile: false, billingMode: "subscription", hasApiKeyEnv: false, baseUrlHost: null, isolatedHomePath: null, authStatus: "authenticated", accountLabel: null },
        ],
        readDisabledProviders: async () => new Set<string>(),
      });
      await diskCache.refreshUsage(paseo, { forceRefresh: true });
      expect(diskCache.getStableAccountKey("codex")).toBe(acctA);
      // Switch credentials on disk from Account A -> Account B while cached report is still fresh.
      await writeFile(
        join(diskHome, ".codex", "auth.json"),
        JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "acct-beta" } }),
        "utf8",
      );
      await expect(
        handleAgentCreateBefore(
          {
            request: {
              config: {
                provider: "codex",
                model: "gpt-6.3-astra",
                providerOptions: { service_tier: "default" },
              },
              metadata: {
                [SMART_ROUTER_NO_CREDITS_BURN_METADATA_KEY]: true,
                [SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]: false,
              },
            },
            runtime: { labels: {} },
          } as never,
          {
            paseo,
            getConfig: () => validCfg,
            usageCache: diskCache,
            decisionLog,
            cooldownStore,
            now: () => nowRef.ms,
            isSettingsUsable: () => true,
          },
        ),
      ).rejects.toThrow("noCreditsBurn");
      expect(diskCache.getStableAccountKey("codex")).toBe(acctB);
      expect(diskCache.peekRevokedCreditsBurnProviders().has("codex")).toBe(true);
      expect(
        verifyStrictSlotAdmissionSync({
          provider: "codex",
          model: "gpt-6.3-astra",
          config: validCfg,
          settingsUsable: true,
          usageCache: diskCache,
          cooldownStore,
          nowMs: nowRef.ms,
        }).admitted,
      ).toBe(false);
      await expect(
        enforceStrictNoCreditsBurnAtOpen(
          {
            provider: "codex",
            purpose: "interactive",
            labels: { [SMART_ROUTER_NO_CREDITS_BURN_LABEL_KEY]: "true" },
            metadata: {},
            env: {},
          },
          {
            paseo,
            getConfig: () => validCfg,
            usageCache: diskCache,
            cooldownStore,
            now: () => nowRef.ms,
            isSettingsUsable: () => true,
          },
        ),
      ).rejects.toThrow("严格");
      diskCache.dispose();

      usageCache.dispose();
      cooldownStore.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("B03 pre-send race: pump cancels send and releases claim on fresh-sample expiry, exact expiry shift, or Manager revocation/pause/credits change", async () => {
    for (const scenario of ["expire_fresh", "expiry_shift", "remove_manager", "pause_manager", "burn_manager"] as const) {
      const dir = await mkdtemp(join(tmpdir(), `sr-b03-race-${scenario}-`));
      try {
        const codexAcct = "acct:codex-presend-race";
        const nowRef = { ms: NOW };
        // For `expire_fresh`, place expiry 2s past tick 2 and advance only 3s so the 60s credits
        // reading stays fresh (8s old), isolating expiry enforcement from staleness (Finding 7).
        const expiryIso =
          scenario === "expire_fresh"
            ? new Date(NOW + 11 * MIN + 2_000).toISOString()
            : new Date(NOW + 20 * MIN).toISOString();
        const configRef = {
          cfg: parseSmartRouterConfig({
            policy: { expiringWindowHours: 48 },
            recovery: {
              enabled: true,
              quotaRebound: {
                enabled: true,
                managerWakeEnabled: true,
                managerTargets: [{ botMatch: "Manager", agentId: "bot-manager-1" }],
                expiringPump: {
                  enabled: true,
                  minIdleMinutes: 10,
                  creditsExpiringWindowHours: 168,
                  minCreditsRemaining: 100,
                },
              },
            },
            providerControls: {
              codex: {
                paused: false,
                billingMode: "auto",
                allowCreditsBurn: true,
                creditsKind: "expiring_free",
                creditsExpiresAt: expiryIso,
                creditsAccountKey: codexAcct,
                note: "",
              },
            },
          }),
        };

        let tripped = false;
        const env = makePumpHarness({
          dir,
          nowRef,
          configRef,
          isSettingsUsable: () => {
            if (!tripped && nowRef.ms >= NOW + 11 * MIN) {
              const statePath = join(dir, "expiring-pump-state.json");
              try {
                const raw = JSON.parse(readFileSync(statePath, "utf8")) as {
                  deliveries?: Record<string, { status?: string }>;
                };
                if (Object.values(raw.deliveries ?? {}).some((d) => d.status === "claimed")) {
                  tripped = true;
                  if (scenario === "expire_fresh") {
                    nowRef.ms = Date.parse(expiryIso) + 1_000;
                  } else if (scenario === "expiry_shift") {
                    configRef.cfg = parseSmartRouterConfig({
                      ...configRef.cfg,
                      providerControls: {
                        ...configRef.cfg.providerControls,
                        codex: {
                          ...configRef.cfg.providerControls.codex!,
                          creditsExpiresAt: new Date(NOW + 19 * MIN).toISOString(),
                        },
                      },
                    });
                  } else if (scenario === "remove_manager") {
                    configRef.cfg = parseSmartRouterConfig({
                      ...configRef.cfg,
                      recovery: {
                        ...configRef.cfg.recovery,
                        quotaRebound: {
                          ...configRef.cfg.recovery.quotaRebound,
                          managerTargets: [],
                        },
                      },
                    });
                  } else if (scenario === "pause_manager") {
                    configRef.cfg = parseSmartRouterConfig({
                      ...configRef.cfg,
                      providerControls: {
                        ...configRef.cfg.providerControls,
                        antigravity: { paused: true, billingMode: "auto", allowCreditsBurn: false, note: "" },
                      },
                    });
                  } else if (scenario === "burn_manager") {
                    configRef.cfg = parseSmartRouterConfig({
                      ...configRef.cfg,
                      providerControls: {
                        ...configRef.cfg.providerControls,
                        antigravity: { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
                      },
                    });
                  }
                }
              } catch {
                // State file not written yet.
              }
            }
            return true;
          },
        });

        const emitTick = async (seq: number) => {
          env.seedBotHealthy(nowRef.ms - 5_000, seq);
          env.seedEvidence(
            makeObs({
              provider: "codex",
              accountKey: codexAcct,
              probeId: `race-${scenario}-${seq}`,
              refreshSeq: seq,
              observedAtMs: nowRef.ms - 5_000,
              hasPaidCredits: true,
              creditsState: "positive",
              creditsRemaining: 5000,
              creditsObservedAtMs: nowRef.ms - 5_000,
              windows: [
                { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 100, remainingPct: 0, resetsAtMs: NOW + 120 * HOUR, durationSeconds: 604800 },
                { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 5, remainingPct: 95, resetsAtMs: NOW + 4 * HOUR, durationSeconds: 18000 },
              ],
            }),
            makeCodexCreditsReport({
              sourceId: "codex",
              observedAtMs: nowRef.ms - 5_000,
              weeklyUsedPct: 100,
              fiveHourUsedPct: 5,
              creditsRemaining: 5000,
            }),
          );
          env.coordinator.onRefreshCycle(
            {
              source: "base",
              refreshSeq: seq,
              nowMs: nowRef.ms,
              failed: false,
              refreshedProviders: new Set(["codex"]),
              samples: env.usageCache.peekAllLatestEvidence(),
            },
            env.paseo,
          );
          await env.coordinator.flushForTest();
        };

        try {
          await emitTick(1);
          expect(env.sentMessages).toHaveLength(0);
          nowRef.ms = NOW + 11 * MIN;
          await emitTick(2);
          expect(tripped).toBe(true);
          expect(env.sentMessages).toHaveLength(0);
          const persisted = persistedExpiringPumpStateSchema.parse(
            JSON.parse(await readFile(join(dir, "expiring-pump-state.json"), "utf8")),
          );
          expect(Object.keys(persisted.deliveries)).toHaveLength(0);
        } finally {
          env.dispose();
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  test("C2 & C4: non-delegated switch_agent_provider blocks paid/expired/busy-queue strict switches and allows idle authorized expiring_free", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-c2-switch-"));
    try {
      const acctA = hashAnonymousAccountId("acct", "acct-alpha");
      const nowRef = { ms: NOW };
      const agentState: Record<string, unknown> = {
        id: "ag-1",
        workspaceId: "ws-1",
        provider: "antigravity",
        model: "gemini-4-neon",
        status: "idle",
        activeTurn: null,
        currentModeId: "full-access",
        labels: { '"smart-router.no-credits-burn"': "true" },
        metadata: {},
      };
      const switches: unknown[] = [];
      const paseo = {
        agents: {
          ref: () => ({
            refresh: async () => ({ agent: { ...agentState } }),
            setMetadata: async () => {},
          }),
        },
        hosts: {
          list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }),
        },
        providers: {
          snapshot: async () => ({
            entries: [{ provider: "codex", label: "Codex", available: true, models: [{ id: "gpt-6.3-astra" }], modes: [{ id: "full-access", label: "Full Access", isUnattended: true }] }],
          }),
        },
      } as never;

      const cooldownStore = new CooldownStore(join(dir, "cooldowns.json"));
      const usageCache = new SmartRouterUsageCache({
        cooldownStore,
        statePath: join(dir, "router-state.json"),
        now: () => nowRef.ms,
        probeUsage: async () => [
          makeCodexCreditsReport({ sourceId: "codex", observedAtMs: nowRef.ms - 5_000, creditsRemaining: 5000 }),
        ],
        readProviderMeta: async () => [
          { id: "codex", label: "Codex", extendsProvider: null, baseFamily: "codex", enabled: true, isCustomProfile: false, billingMode: "subscription", hasApiKeyEnv: false, baseUrlHost: null, isolatedHomePath: null, authStatus: "authenticated", accountLabel: null },
        ],
        readDisabledProviders: async () => new Set<string>(),
      });
      usageCache.getStableAccountKey = () => acctA;
      await usageCache.refreshUsage(paseo, { forceRefresh: true });

      const baseCfg = (ctrl: SmartRouterConfig["providerControls"][string]) =>
        parseSmartRouterConfig({ providerControls: { codex: ctrl } });

      // Paid credits blocked on non-delegated switch (no expectedJobId!).
      await expect(
        executeAuthorizedLocalSwitch(
          { agentId: "ag-1", provider: "codex", model: "gpt-6.3-astra", modeId: "full-access", prompt: "continue" },
          paseo,
          {
            getConfig: () => baseCfg({ paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" }),
            usageCache,
            cooldownStore,
            now: () => nowRef.ms,
            switchProvider: async (req) => { switches.push(req); },
          },
        ),
      ).rejects.toThrow("自费 credits");

      // Busy target agent refused for strict switch into expiring_free credits slot (C4 anti-queue expiry window).
      agentState.status = "running";
      agentState.activeTurn = { turnId: "t-live" };
      await expect(
        executeAuthorizedLocalSwitch(
          { agentId: "ag-1", provider: "codex", model: "gpt-6.3-astra", modeId: "full-access", prompt: "continue" },
          paseo,
          {
            getConfig: () =>
              baseCfg({
                paused: false,
                billingMode: "auto",
                allowCreditsBurn: true,
                creditsKind: "expiring_free",
                creditsExpiresAt: "2026-12-31T23:59:59Z",
                creditsAccountKey: acctA,
                note: "",
              }),
            usageCache,
            cooldownStore,
            now: () => nowRef.ms,
            switchProvider: async (req) => { switches.push(req); },
          },
        ),
      ).rejects.toThrow("排队");

      // Idle agent switching to fresh authorized expiring_free credits succeeds.
      agentState.status = "idle";
      agentState.activeTurn = null;
      const res = await executeAuthorizedLocalSwitch(
        { agentId: "ag-1", provider: "codex", model: "gpt-6.3-astra", modeId: "full-access", prompt: "continue" },
        paseo,
        {
          getConfig: () =>
            baseCfg({
              paused: false,
              billingMode: "auto",
              allowCreditsBurn: true,
              creditsKind: "expiring_free",
              creditsExpiresAt: "2026-12-31T23:59:59Z",
              creditsAccountKey: acctA,
              note: "",
            }),
          usageCache,
          cooldownStore,
          now: () => nowRef.ms,
          switchProvider: async (req) => { switches.push(req); },
        },
      );
      expect(res.ok).toBe(true);
      expect(res.strictCreditsGuardVersion).toBe(4);
      expect(switches).toHaveLength(1);

      // Finding #6: null source fails closed even with explicit modeId; pre-commit busy transition
      // aborts non-delegated strict switch.
      const nullPaseo = {
        ...paseo,
        agents: { ref: () => ({ refresh: async () => null, setMetadata: async () => {} }) },
      } as never;
      await expect(
        executeAuthorizedLocalSwitch(
          { agentId: "ag-null", provider: "codex", model: "gpt-6.3-astra", modeId: "full-access", prompt: "continue" },
          nullPaseo,
          { getConfig: () => baseCfg({ paused: false, billingMode: "auto", allowCreditsBurn: false, note: "" }), usageCache, cooldownStore, now: () => nowRef.ms, switchProvider: async () => { switches.push("bad"); } },
        ),
      ).rejects.toThrow("无法读取源会话");

      let reads = 0;
      const racingPaseo = {
        ...paseo,
        agents: {
          ref: () => ({
            refresh: async () => {
              reads += 1;
              return {
                agent: {
                  ...agentState,
                  status: reads >= 2 ? "running" : "idle",
                  activeTurn: reads >= 2 ? { turnId: "t-race" } : null,
                },
              };
            },
            setMetadata: async () => {},
          }),
        },
      } as never;
      await expect(
        executeAuthorizedLocalSwitch(
          { agentId: "ag-race", provider: "codex", model: "gpt-6.3-astra", modeId: "full-access", prompt: "continue" },
          racingPaseo,
          {
            getConfig: () =>
              baseCfg({
                paused: false,
                billingMode: "auto",
                allowCreditsBurn: true,
                creditsKind: "expiring_free",
                creditsExpiresAt: "2026-12-31T23:59:59Z",
                creditsAccountKey: acctA,
                note: "",
              }),
            usageCache,
            cooldownStore,
            now: () => nowRef.ms,
            switchProvider: async () => { switches.push("bad-race"); },
          },
        ),
      ).rejects.toThrow("运行中");
      expect(reads).toBeGreaterThanOrEqual(2);

      const switchTool = createSwitchAgentProviderTool({
        getConfig: () => baseCfg({ paused: false, billingMode: "auto", allowCreditsBurn: false, note: "" }),
        usageCache,
        cooldownStore,
        now: () => nowRef.ms,
        fetchRemoteHostHealth: async () => ({
          serverId: "srv-old-peer",
          strictCreditsGuardVersion: 3,
          label: "Old Peer",
          isSelf: false,
          online: true,
          sampledAt: new Date(nowRef.ms).toISOString(),
          state: "ready",
          reason: "idle",
          hostRole: "compute",
          preferredForHeavy: false,
          hostNote: "",
          cpuCores: 8,
          loadAvg1m: 0.2,
          cpuBusyPct: 5,
          totalMemoryGiB: 16,
          availableMemoryGiB: 10,
          freeDiskGiB: 100,
          runningAgents: 0,
          maxRunningAgents: 2,
          busyProcessMatches: [],
          availableProviders: ["codex"],
          availableFamilies: ["codex"],
          disabledFamilies: [],
          providerFamilies: { codex: "codex" },
          eligibleForOffload: true,
          telemetrySource: "smart_router_rpc",
        }),
        executeRemoteSwitch: async () => {
          switches.push("bad-old-peer");
          return { ok: true, text: "bad" };
        },
      });
      await expect(
        switchTool.execute(
          {
            serverId: "srv-old-peer",
            agentId: "ag-1",
            provider: "codex",
            model: "gpt-6.3-astra",
            modeId: "full-access",
            prompt: "continue",
          },
          {
            paseo: {
              hosts: {
                list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }),
                client: async () => ({
                  agents: { ref: () => ({ refresh: async () => ({ agent: { ...agentState } }) }) },
                  dispose: async () => {},
                }),
              },
            } as never,
          } as never,
        ),
      ).rejects.toThrow("credits v4");
      expect(switches).toHaveLength(1);

      // Verified non-strict switch to a v3 peer remains compatible while strict sessions reject v3.
      const nonStrictTool = createSwitchAgentProviderTool({
        getConfig: () => baseCfg({ paused: false, billingMode: "auto", allowCreditsBurn: false, note: "" }),
        usageCache,
        cooldownStore,
        now: () => nowRef.ms,
        fetchRemoteHostHealth: async () => ({
          serverId: "srv-v3-peer",
          strictCreditsGuardVersion: 3,
          label: "v3 Peer",
          isSelf: false,
          online: true,
          sampledAt: new Date(nowRef.ms).toISOString(),
          state: "ready",
          reason: "idle",
          hostRole: "compute",
          preferredForHeavy: false,
          hostNote: "",
          cpuCores: 8,
          loadAvg1m: 0.2,
          cpuBusyPct: 5,
          totalMemoryGiB: 16,
          availableMemoryGiB: 10,
          freeDiskGiB: 100,
          runningAgents: 0,
          maxRunningAgents: 2,
          busyProcessMatches: [],
          availableProviders: ["codex"],
          availableFamilies: ["codex"],
          disabledFamilies: [],
          providerFamilies: { codex: "codex" },
          eligibleForOffload: true,
          telemetrySource: "smart_router_rpc",
        }),
        executeRemoteSwitch: async () => {
          switches.push("non-strict-v3-ok");
          return { ok: true, text: "switched on srv-v3-peer" };
        },
      });
      const nonStrictRes = await nonStrictTool.execute(
        {
          serverId: "srv-v3-peer",
          agentId: "ag-normal",
          provider: "codex",
          model: "gpt-6.3-astra",
          modeId: "full-access",
          prompt: "continue",
        },
        {
          paseo: {
            hosts: {
              list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }),
              client: async () => ({
                agents: {
                  ref: () => ({
                    refresh: async () => ({
                      agent: { ...agentState, id: "ag-normal", labels: {}, metadata: {} },
                    }),
                  }),
                },
                dispose: async () => {},
              }),
            },
          } as never,
        } as never,
      );
      expect(nonStrictRes.structuredContent.ok).toBe(true);
      expect(switches).toHaveLength(2);

      usageCache.dispose();
      cooldownStore.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("C3 & M2 & Findings #1/#11: persisted account-switch revocation survives login/restart, and JSON export/import preserves local credits auth while ignoring imported auth", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-c3-m2-"));
    try {
      const statePath = join(dir, "router-state.json");
      let activeAcct = "acct-alpha";
      const probeMock = async (): Promise<NormalizedUsageReport[]> => [
        {
          ...makeCodexCreditsReport({ sourceId: "codex", observedAtMs: NOW - 5_000, creditsRemaining: 400 }),
          accountLabel: `${activeAcct}@example.com`,
          _accountId: activeAcct,
        } as NormalizedUsageReport,
      ];
      const fakePaseo = {
        hosts: { list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }) },
        providers: { snapshot: async () => ({ entries: [{ provider: "codex", label: "Codex", available: true, models: [] }] }) },
      } as never;

      const cache1 = new SmartRouterUsageCache({
        statePath,
        now: () => NOW,
        probeUsage: probeMock,
        readProviderMeta: async () => [
          { id: "codex", label: "Codex", extendsProvider: null, baseFamily: "codex", enabled: true, isCustomProfile: false, billingMode: "subscription", hasApiKeyEnv: false, baseUrlHost: null, isolatedHomePath: null, authStatus: "authenticated", accountLabel: null },
        ],
        readDisabledProviders: async () => new Set<string>(),
      });
      await cache1.refreshUsage(fakePaseo, { forceRefresh: true });
      // Simulate login callback sequence: clear in-memory caches BEFORE refreshing with switched account B!
      cache1.invalidateHostProviders("codex");
      cache1.forgetAccountState("codex");
      activeAcct = "acct-beta";
      await cache1.refreshUsage(fakePaseo, { forceRefresh: true });
      expect(cache1.peekRevokedCreditsBurnProviders().has("codex")).toBe(true);
      cache1.dispose();

      // Brand-new instance after restart still sees persisted revocation.
      const cache2 = new SmartRouterUsageCache({ statePath, now: () => NOW });
      const revoked = await cache2.getRevokedCreditsBurnProviders();
      expect(revoked.has("codex")).toBe(true);
      cache2.dispose();

      // Export strips allowCreditsBurn, creditsKind, creditsExpiresAt, creditsAccountKey.
      const localCfg = parseSmartRouterConfig({
        providerControls: {
          codex: {
            paused: false,
            billingMode: "auto",
            allowCreditsBurn: true,
            creditsKind: "expiring_free",
            creditsExpiresAt: "2026-12-31T23:59:59Z",
            creditsAccountKey: "acct:1111222233334444",
            note: "promo",
          },
          "codex-local-only": {
            paused: false,
            billingMode: "auto",
            allowCreditsBurn: true,
            creditsKind: "expiring_free",
            creditsExpiresAt: "2026-12-31T23:59:59Z",
            creditsAccountKey: "acct:localonly",
            note: "local",
          },
        },
        recovery: {
          quotaRebound: {
            managerWakeEnabled: true,
            managerTargets: [{ botMatch: "Manager" }],
            expiringPump: { enabled: false, baseCooldownMinutes: 120 },
          },
        },
      });
      const exportedJson = exportConfigJson(localCfg);
      const exported = JSON.parse(exportedJson) as SmartRouterConfig;
      expect(exported.providerControls.codex?.allowCreditsBurn).toBe(false);
      expect(exported.providerControls.codex?.creditsKind).toBeUndefined();
      expect(exported.providerControls.codex?.creditsExpiresAt).toBeUndefined();
      expect(exported.providerControls.codex?.creditsAccountKey).toBeUndefined();

      // Finding #11: round-trip import preserves local credits auth (including local-only slots)
      // while ignoring imported credits auth from another host!
      const roundTrip = parseConfigImport(exportedJson, localCfg);
      expect(roundTrip.ok).toBe(true);
      if (roundTrip.ok) {
        expect(roundTrip.config.providerControls.codex?.allowCreditsBurn).toBe(true);
        expect(roundTrip.config.providerControls.codex?.creditsKind).toBe("expiring_free");
        expect(roundTrip.config.providerControls.codex?.creditsAccountKey).toBe("acct:1111222233334444");
        expect(roundTrip.config.providerControls["codex-local-only"]?.allowCreditsBurn).toBe(true);
      }

      const freshHostCfg = parseSmartRouterConfig({});
      const foreignImport = parseConfigImport(
        JSON.stringify({
          providerControls: {
            codex: {
              allowCreditsBurn: true,
              creditsKind: "expiring_free",
              creditsExpiresAt: "2026-12-31T23:59:59Z",
              creditsAccountKey: "acct:9999888877776666",
            },
          },
          recovery: {
            enabled: true,
            routeFailoverMinWaitMinutes: 45,
            quotaRebound: { enabled: true, minDropPp: 30 },
          },
        }),
        freshHostCfg,
      );
      expect(foreignImport.ok).toBe(true);
      if (foreignImport.ok) {
        expect(foreignImport.config.providerControls.codex?.allowCreditsBurn).toBe(false);
        expect(foreignImport.config.providerControls.codex?.creditsKind).toBeUndefined();
        expect(foreignImport.config.providerControls.codex?.creditsExpiresAt).toBeUndefined();
        expect(foreignImport.config.providerControls.codex?.creditsAccountKey).toBeUndefined();
      }

      // Importing legacy recovery JSON (lacking expiringPump) preserves local expiringPump.enabled=false (M2)
      // AND local host credits auth (including local-only slots).
      const legacyImport = parseConfigImport(
        JSON.stringify({
          providerControls: {
            codex: {
              allowCreditsBurn: true,
              creditsKind: "paid",
              creditsAccountKey: "acct:foreign",
            },
          },
          recovery: {
            enabled: true,
            routeFailoverMinWaitMinutes: 45,
            quotaRebound: { enabled: true, minDropPp: 30 },
          },
        }),
        localCfg,
      );
      expect(legacyImport.ok).toBe(true);
      if (legacyImport.ok) {
        expect(legacyImport.config.providerControls.codex?.allowCreditsBurn).toBe(true);
        expect(legacyImport.config.providerControls.codex?.creditsKind).toBe("expiring_free");
        expect(legacyImport.config.providerControls.codex?.creditsAccountKey).toBe("acct:1111222233334444");
        expect(legacyImport.config.providerControls["codex-local-only"]?.creditsAccountKey).toBe("acct:localonly");
        expect(legacyImport.config.recovery.quotaRebound.expiringPump.enabled).toBe(false);
        expect(legacyImport.config.recovery.quotaRebound.expiringPump.baseCooldownMinutes).toBe(120);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("B03 server re-authorization: account switch exposes revoked in preview, unrelated edits keep revocation, and explicit rebind for live account B clears revocation and admits open", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-b03-reauth-"));
    const prevHome = process.env.PASEO_HOME;
    try {
      process.env.PASEO_HOME = dir;
      await writeFile(join(dir, "config.json"), JSON.stringify({ agents: { providers: {} } }), "utf8");
      const acctA = hashAnonymousAccountId("acct", "acct-alpha");
      const acctB = hashAnonymousAccountId("acct", "acct-beta");
      const liveNow = Date.now();
      const liveExpiryIso = new Date(liveNow + 48 * HOUR).toISOString();
      let activeAcct = "acct-alpha";
      let currentSettings = parseSmartRouterConfig({
        policy: { codexFast: { enabled: false } },
        providerControls: {
          codex: {
            paused: false,
            billingMode: "auto",
            allowCreditsBurn: true,
            creditsKind: "expiring_free",
            creditsExpiresAt: liveExpiryIso,
            creditsAccountKey: acctA,
            note: "",
          },
        },
      });
      let settingsListener: ((state: { status: string; values?: SmartRouterConfig }) => void) | null = null;
      const rpcHandlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
      const fakeServer = {
        registerSettings: () => ({
          read: async () => ({ status: "ready", values: currentSettings }),
          subscribe: (cb: (state: { status: string; values?: SmartRouterConfig }) => void) => {
            settingsListener = cb;
            return () => {};
          },
        }),
        registerProvider: () => {},
        registerUsageSource: () => {},
        registerTool: () => {},
        subscribe: () => () => {},
        handle: (def: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          rpcHandlers.set(def.name, handler);
        },
        addHook: (name: string, handler: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
          hooks.set(name, handler);
          return () => {};
        },
      };
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            entries: [
              { provider: "codex", label: "Codex", available: true, models: [{ id: "gpt-6.3-astra" }], modes: [] },
            ],
          }),
          refresh: async () => {},
          listUsage: async () => ({ providers: [] }),
        },
        hosts: { list: async () => ({ self: { serverId: "srv-local", label: "Local" }, hosts: [] }) },
        agents: { list: async () => ({ entries: [] }) },
      };

      const dispose = createSmartRouterServer(fakeServer as never, {
        usageCacheDeps: {
          statePath: join(dir, "router-state.json"),
          now: () => liveNow,
          probeUsage: async () => [
            {
              ...makeCodexCreditsReport({
                sourceId: "codex",
                observedAtMs: liveNow - 5_000,
                weeklyUsedPct: 100,
                fiveHourUsedPct: 0,
                creditsRemaining: 5000,
              }),
              _accountId: activeAcct,
            },
          ],
          readProviderMetaResult: async () => ({
            readError: false,
            meta: [
              {
                id: "codex",
                label: "Codex",
                extendsProvider: null,
                baseFamily: "codex",
                enabled: true,
                isCustomProfile: false,
                billingMode: "subscription",
                hasApiKeyEnv: false,
                baseUrlHost: null,
                isolatedHomePath: null,
                authStatus: "authenticated",
                accountLabel: null,
              },
            ],
          }),
          readDisabledProviders: async () => new Set<string>(),
        },
        discoverRetainedDirs: async () => [],
      });

      try {
        const previewRpc = rpcHandlers.get("smart-router.preview")!;
        const openBefore = hooks.get("agent.open.before")!;

        // 1) Initial Account A authorized -> preview reports not revoked & strict open passes.
        const previewA = (await previewRpc({ refreshUsage: true }, { paseo: fakePaseo })) as {
          providerProfiles: Array<{ id: string; accountKey?: string | null; creditsAuthRevoked?: boolean }>;
        };
        const codexA = previewA.providerProfiles.find((p) => p.id === "codex");
        expect(codexA?.accountKey).toBe(acctA);
        expect(codexA?.creditsAuthRevoked).toBe(false);
        await openBefore(
          {
            request: {
              provider: "codex",
              purpose: "interactive",
              labels: { [SMART_ROUTER_NO_CREDITS_BURN_LABEL_KEY]: "true" },
              metadata: {},
              env: {},
              tools: [],
            },
          },
          { paseo: fakePaseo },
        );

        // 2) Switch to Account B -> preview exposes creditsAuthRevoked=true & strict open rejects.
        activeAcct = "acct-beta";
        const previewBRevoked = (await previewRpc({ refreshUsage: true }, { paseo: fakePaseo })) as {
          providerProfiles: Array<{ id: string; accountKey?: string | null; creditsAuthRevoked?: boolean }>;
        };
        const codexBRevoked = previewBRevoked.providerProfiles.find((p) => p.id === "codex");
        expect(codexBRevoked?.accountKey).toBe(acctB);
        expect(codexBRevoked?.creditsAuthRevoked).toBe(true);
        await expect(
          openBefore(
            {
              request: {
                provider: "codex",
                purpose: "interactive",
                labels: { [SMART_ROUTER_NO_CREDITS_BURN_LABEL_KEY]: "true" },
                metadata: {},
                env: {},
              },
            },
            { paseo: fakePaseo },
          ),
        ).rejects.toThrow("严格");

        // 3) Unrelated settings edit does NOT clear revocation.
        currentSettings = parseSmartRouterConfig({
          ...currentSettings,
          policy: { ...currentSettings.policy, weeklyCutoffPct: 97 },
        });
        settingsListener?.({ status: "ready", values: currentSettings });
        const previewStillRevoked = (await previewRpc({}, { paseo: fakePaseo })) as {
          providerProfiles: Array<{ id: string; creditsAuthRevoked?: boolean }>;
        };
        expect(previewStillRevoked.providerProfiles.find((p) => p.id === "codex")?.creditsAuthRevoked).toBe(true);

        // 4) Explicit rebind to live Account B clears revocation -> preview & strict open BOTH succeed.
        currentSettings = parseSmartRouterConfig({
          ...currentSettings,
          providerControls: {
            codex: {
              paused: false,
              billingMode: "auto",
              allowCreditsBurn: true,
              creditsKind: "expiring_free",
              creditsExpiresAt: liveExpiryIso,
              creditsAccountKey: acctB,
              note: "",
            },
          },
        });
        settingsListener?.({ status: "ready", values: currentSettings });
        const previewRebound = (await previewRpc({}, { paseo: fakePaseo })) as {
          providerProfiles: Array<{ id: string; accountKey?: string | null; creditsAuthRevoked?: boolean }>;
        };
        const codexRebound = previewRebound.providerProfiles.find((p) => p.id === "codex");
        expect(codexRebound?.accountKey).toBe(acctB);
        expect(codexRebound?.creditsAuthRevoked).toBe(false);
        await openBefore(
          {
            request: {
              provider: "codex",
              purpose: "interactive",
              labels: { [SMART_ROUTER_NO_CREDITS_BURN_LABEL_KEY]: "true" },
              metadata: {},
              env: {},
              tools: [],
            },
          },
          { paseo: fakePaseo },
        );
      } finally {
        dispose?.();
      }
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("SR-2d: post-hydration credits re-authorization verifies live disk auth before clearing revocation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-reauth-disk-"));
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = dir;
    try {
      const codexDir = join(dir, ".codex");
      await mkdir(codexDir, { recursive: true, mode: 0o700 });
      await writeFile(join(codexDir, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-alpha" } }));
      let liveAcct = "acct-alpha";
      const acctA = hashAnonymousAccountId("acct", "acct-alpha");
      const acctB = hashAnonymousAccountId("acct", "acct-beta");
      const liveExpiryIso = new Date(NOW + 48 * HOUR).toISOString();
      let currentSettings = parseSmartRouterConfig({
        providerControls: {
          codex: {
            paused: false,
            billingMode: "auto",
            allowCreditsBurn: true,
            creditsKind: "expiring_free",
            creditsExpiresAt: liveExpiryIso,
            creditsAccountKey: acctA,
            note: "",
          },
        },
      });
      let settingsListener: ((state: { status: string; values?: SmartRouterConfig }) => void) | null = null;
      const rpcHandlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      const fakeServer = {
        registerSettings: () => ({
          read: async () => ({ status: "ready", values: currentSettings }),
          subscribe: (cb: (state: { status: string; values?: SmartRouterConfig }) => void) => {
            settingsListener = cb;
            return () => {};
          },
        }),
        registerProvider: () => {},
        registerUsageSource: () => {},
        registerTool: () => {},
        subscribe: () => () => {},
        handle: (def: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          rpcHandlers.set(def.name, handler);
        },
        addHook: () => () => {},
      };
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            entries: [{ provider: "codex", label: "Codex", available: true, models: [{ id: "gpt-6.3-astra" }], modes: [] }],
          }),
          refresh: async () => {},
          listUsage: async () => ({ providers: [] }),
        },
        hosts: { list: async () => ({ self: { serverId: "srv-local", label: "Local" }, hosts: [] }) },
        agents: { list: async () => ({ entries: [] }) },
      };
      const dispose = createSmartRouterServer(fakeServer as never, {
        usageCacheDeps: {
          statePath: join(dir, "router-state.json"),
          homeOverride: dir,
          now: () => NOW,
          probeUsage: async () => [
            {
              ...makeCodexCreditsReport({
                sourceId: "codex",
                observedAtMs: NOW - 5_000,
                weeklyUsedPct: 100,
                fiveHourUsedPct: 0,
                creditsRemaining: 5000,
              }),
              _accountId: liveAcct,
            },
          ],
          readProviderMetaResult: async () => ({
            readError: false,
            meta: [{
              id: "codex", label: "Codex", extendsProvider: null, baseFamily: "codex", enabled: true,
              isCustomProfile: false, billingMode: "subscription", hasApiKeyEnv: false,
              baseUrlHost: null, isolatedHomePath: null, authStatus: "authenticated", accountLabel: null,
            }],
          }),
          readDisabledProviders: async () => new Set<string>(),
        },
        discoverRetainedDirs: async () => [],
      });
      try {
        const previewRpc = rpcHandlers.get("smart-router.preview")!;
        // Warm cache with Account A.
        await previewRpc({ refreshUsage: true }, { paseo: fakePaseo });

        // Swap ~/.codex/auth.json to Account B mid-TTL while cache still holds Account A.
        liveAcct = "acct-beta";
        await writeFile(join(codexDir, "auth.json"), JSON.stringify({ tokens: { account_id: "acct-beta" } }));

        // 1) A settings update still bound to stale Account A MUST detect the disk switch and stay revoked.
        currentSettings = parseSmartRouterConfig({
          providerControls: {
            codex: {
              paused: false,
              billingMode: "auto",
              allowCreditsBurn: true,
              creditsKind: "expiring_free",
              creditsExpiresAt: new Date(NOW + 60 * HOUR).toISOString(),
              creditsAccountKey: acctA,
              note: "",
            },
          },
        });
        settingsListener?.({ status: "ready", values: currentSettings });
        const previewStaleA = (await previewRpc({}, { paseo: fakePaseo })) as {
          providerProfiles: Array<{ id: string; accountKey?: string | null; creditsAuthRevoked?: boolean }>;
        };
        expect(previewStaleA.providerProfiles.find((p) => p.id === "codex")?.creditsAuthRevoked).toBe(true);

        // 2) Explicit re-authorization bound to live Account B verifies disk and clears revocation.
        currentSettings = parseSmartRouterConfig({
          providerControls: {
            codex: {
              paused: false,
              billingMode: "auto",
              allowCreditsBurn: true,
              creditsKind: "expiring_free",
              creditsExpiresAt: new Date(NOW + 72 * HOUR).toISOString(),
              creditsAccountKey: acctB,
              note: "",
            },
          },
        });
        settingsListener?.({ status: "ready", values: currentSettings });
        const previewB = (await previewRpc({}, { paseo: fakePaseo })) as {
          providerProfiles: Array<{ id: string; accountKey?: string | null; creditsAuthRevoked?: boolean }>;
        };
        const codexB = previewB.providerProfiles.find((p) => p.id === "codex");
        expect(codexB?.accountKey).toBe(acctB);
        expect(codexB?.creditsAuthRevoked).toBe(false);
      } finally {
        dispose?.();
      }
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("per-pool expiring pump", () => {
  async function withPools(
    run: (ctx: {
      env: ReturnType<typeof makePumpHarness>;
      cfg: SmartRouterConfig;
      nowRef: { ms: number };
      tick: (minute: number, providers: string[], failed?: boolean) => Promise<void>;
      restart: () => void;
      statePath: string;
      state: () => Promise<ReturnType<typeof persistedExpiringPumpStateSchema.parse>>;
    }) => Promise<void>,
    options: Partial<Parameters<typeof makePumpHarness>[0]> & { gift?: boolean; ignition?: boolean } = {},
  ) {
    const dir = await mkdtemp(join(tmpdir(), "pump-pools-"));
    const nowRef = { ms: NOW };
    const cfg = parseSmartRouterConfig({
      policy: { expiringWindowHours: 48 },
      cluster: { enabled: true, maxRunningAgents: 2 },
      providerControls: options.gift ? {
        codex: { allowCreditsBurn: true, creditsKind: "expiring_free", creditsAccountKey: "acct:codex",
          creditsExpiresAt: new Date(NOW + 36 * HOUR).toISOString() },
      } : {},
      recovery: { enabled: true, quotaRebound: {
        enabled: true, managerWakeEnabled: true,
        managerTargets: [{ botMatch: "Manager", agentId: "bot-manager-1" }],
        expiringPump: { enabled: true, minIdleMinutes: 10 },
      } },
    });
    const env = makePumpHarness({ ...options, dir, nowRef, configRef: { cfg } });
    let coordinator = env.coordinator;
    let seq = 0;
    const tick = async (minute: number, providers: string[], failed = false) => {
      nowRef.ms = NOW + minute * MIN;
      seq++;
      if (!failed) {
        env.seedBotHealthy(nowRef.ms, seq);
        for (const provider of providers) {
          const agy = provider === "antigravity";
          const gift = options.gift && provider === "codex";
          const pool = agy ? { modelPool: "gemini" as const } : {};
          env.seedEvidence(makeObs({
            provider, accountKey: agy ? "agy:bot-exec-slot" : `acct:${provider}`,
            probeId: `${provider}-${seq}`, refreshSeq: seq, observedAtMs: nowRef.ms,
            ...(gift ? { hasPaidCredits: true, creditsState: "positive", creditsRemaining: 500,
              creditsObservedAtMs: nowRef.ms } : {}),
            windows: [
              { windowId: agy ? "gemini-weekly" : "weekly", label: "Weekly", windowKind: "weekly",
                ...pool, usedPct: gift ? 100 : 52, remainingPct: gift ? 0 : 48, resetsAtMs: NOW + 12 * HOUR, durationSeconds: 604800 },
              { windowId: agy ? "gemini-5h" : "five_hour", label: "Session", windowKind: "session",
                ...pool, usedPct: 20, remainingPct: 80, resetsAtMs: nowRef.ms + 4 * HOUR, durationSeconds: 18000 },
            ],
          }));
        }
        if (options.ignition) {
          const bot = env.evidenceOverlay.get("antigravity")!;
          env.seedEvidence({ ...bot, windows: [...bot.windows, {
            windowId: "3p-weekly", label: "Partner", windowKind: "weekly", modelPool: "3p",
            usedPct: 0, remainingPct: 100, resetsAtMs: null, durationSeconds: 604800, fiveHourDisabled: true,
          }] });
        }
      }
      coordinator.onRefreshCycle({
        source: failed ? "antigravity" : "base", refreshSeq: seq, nowMs: nowRef.ms, failed,
        refreshedProviders: new Set(providers), samples: failed ? [] : env.usageCache.peekAllLatestEvidence(),
      }, env.paseo);
      await coordinator.flushForTest();
    };
    try {
      await run({
        env, cfg, nowRef, tick, statePath: join(dir, "expiring-pump-state.json"),
        restart() { coordinator.dispose(); coordinator = env.createCoordinator(); },
        state: async () => persistedExpiringPumpStateSchema.parse(
          JSON.parse(await readFile(join(dir, "expiring-pump-state.json"), "utf8")),
        ),
      });
    } finally {
      coordinator.dispose();
      env.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  }

  test("active local/peer pool workers and passive Manager subscriptions/backgroundWork leave expiring pools eligible while unattributed work keeps 6h backoff", async () => {
    await withPools(async ({ env, tick, state }) => {
      const pools = ["antigravity", "claude", "codex"];
      const owner = env.localAgents.get("bot-manager-1")!;
      owner.waitingOn = 1;
      owner.localWaitingOn = 1;
      owner.backgroundWork = { count: 1 };
      const busy = { id: "busy", provider: "codex", status: "running", createdAt: new Date(NOW - 5 * MIN).toISOString() };
      env.localAgents.set(busy.id, busy);
      env.localAgents.set("partner", { id: "partner", provider: "antigravity",
        runtimeInfo: { model: "claude-opus" }, model: "gemini", status: "running",
        createdAt: new Date(NOW - 5 * MIN).toISOString() });
      await tick(0, pools);
      expect(env.sentMessages).toHaveLength(0);
      await tick(6, pools);
      expect(env.sentMessages).toHaveLength(1);
      const prompt = env.sentMessages[0]!.text;
      expect(prompt).toContain("gemini-weekly");
      expect(prompt).toContain("`claude`");
      expect(prompt).toContain("`codex`");
      env.localAgents.set("busy", { ...busy, updatedAt: new Date(NOW + 7 * MIN).toISOString() });
      env.localAgents.set("another", { ...busy, id: "another", createdAt: new Date(NOW + 7 * MIN).toISOString() });
      env.localAgents.set("draft", { id: "draft", provider: "claude", status: "idle",
        parentAgentId: "bot-manager-1",
        createdAt: new Date(NOW + 7 * MIN).toISOString(), updatedAt: new Date(NOW + 8 * MIN).toISOString() });
      await tick(8, pools);
      await tick(27, pools);
      expect((await state()).targets["pa:bot-manager-1"]?.lastWakeStatus).toBe("no_new_work");
    }, {
      localHealthState: "ready", localCpuBusyPct: 16, localMemoryGiB: 8, localRunning: 2,
      peerHosts: [{ serverId: "peer", label: "Peer", runningAgents: 1, disabledFamilies: ["claude"],
        agents: [{ id: "busy", provider: "codex-alt", status: "running", createdAt: new Date(NOW - 5 * MIN).toISOString() }] }],
    });
  });

  test("peer occupancy blocks only rolling_timer_unactivated 3p ignition (including busy transition after claim), never subscription_expiring", async () => {
    const peer = { id: "remote", provider: "antigravity", model: "gemini-4-neon", status: "running",
      createdAt: new Date(NOW - 5 * MIN).toISOString() };
    let refreshes = 0;
    await withPools(async ({ env, tick }) => {
      const pools = ["antigravity", "claude"];
      await tick(0, pools);
      await tick(3, pools);
      // Peer flipped to 3p (`claude-opus`) after claim -> drops 3p-weekly ignition while still delivering
      // subscription_expiring (`gemini-weekly` + `claude`) despite peer running antigravity!
      expect(env.sentMessages).toHaveLength(1);
      expect(env.sentMessages[0]!.text).toContain("`claude`");
      expect(env.sentMessages[0]!.text).toContain("gemini-weekly");
      expect(env.sentMessages[0]!.text).not.toContain("3p-weekly");
      // Once peer leaves 3p, 3p-weekly ignites on next cycle while gemini-weekly/claude stay in cooldown.
      peer.model = "gemini-4-neon";
      await tick(6, pools);
      expect(env.sentMessages).toHaveLength(2);
      expect(env.sentMessages[1]!.text).toContain("3p-weekly");
    }, {
      ignition: true,
      peerHosts: [{ serverId: "peer", label: "Peer", runningAgents: 1, agents: [peer] }],
      onBotRefresh: async () => { if (++refreshes === 2) peer.model = "claude-opus"; },
    });
  });

  function configureManagers(env: ReturnType<typeof makePumpHarness>, cfg: SmartRouterConfig) {
    const resident = env.localAgents.get("bot-manager-1")!;
    env.localAgents.delete("bot-manager-1");
    cfg.recovery.quotaRebound.managerTargets = ["flow", "amio"].map(name => {
      const id = `bot-${name}`;
      const markers = { "personal-assistants.bot-id": name };
      env.localAgents.set(id, { ...resident, id, title: name, labels: markers, metadata: markers });
      return { agentId: id, botMatch: name, requireLocalHost: true };
    });
  }

  test("parallel Managers settle the same subscription and gift independently across restart", async () => {
    let arrivals = 0;
    let release!: () => void;
    const bothStarted = new Promise<void>(resolve => { release = resolve; });
    let overlapped = false;
    await withPools(async ({ env, cfg, tick, state, restart }) => {
      configureManagers(env, cfg);
      const pools = ["claude", "codex"];
      await tick(0, pools);
      await tick(11, pools);
      expect(env.sentMessages.map(m => m.agentId).sort()).toEqual(["bot-amio", "bot-flow"]);
      expect(overlapped).toBe(true);
      const initial = await state();
      expect(Object.keys(initial.deliveries)).toHaveLength(2);
      expect(new Set(env.sentMessages.map(m => m.messageId)).size).toBe(2);
      for (const msg of env.sentMessages) {
        expect(msg.text).toContain("纯订阅临期池");
        expect(msg.text).toContain("已授权临期免费赠额");
        const target = initial.targets[`pa:${msg.agentId}`]!;
        expect(initial.deliveries[target.lastWakeDeliveryKey!]).toMatchObject({
          targetKey: `pa:${msg.agentId}`, status: "confirmed", messageId: msg.messageId,
        });
        expect(target.cooldownUntilMs).toBe(NOW + 371 * MIN);
      }
      restart();
      const flow = env.sentMessages.find(m => m.agentId === "bot-flow")!;
      const labels = JSON.parse(flow.text.match(/labels: (\{[^}]+\})/)![1]!);
      expect(labels["smart-router.no-credits-burn"]).toBe("true");
      const work = { status: "running", createdAt: new Date(NOW + 12 * MIN).toISOString() };
      env.localAgents.set("child", { ...work, id: "child", provider: "claude", parentAgentId: flow.agentId });
      env.peerAgentMaps.get("peer")!.set("task", { ...work, id: "task", provider: "codex", labels });
      env.localAgents.set("unrelated", { ...work, id: "unrelated", provider: "codex" });
      await tick(14, pools);
      env.localAgents.delete("child");
      env.localAgents.delete("unrelated");
      env.peerAgentMaps.get("peer")!.clear();
      await tick(32, pools);
      const settled = await state();
      expect(settled.targets["pa:bot-flow"]).toMatchObject({
        lastWakeStatus: "productive", cooldownUntilMs: NOW + 101 * MIN, consecutiveNoWorkWakes: 0,
      });
      expect(settled.targets["pa:bot-amio"]).toMatchObject({
        lastWakeStatus: "no_new_work", cooldownUntilMs: NOW + 371 * MIN, consecutiveNoWorkWakes: 1,
      });
      restart();
      for (const minute of [90, 100]) await tick(minute, pools);
      expect(env.sentMessages).toHaveLength(2);
      await tick(101, pools);
      expect(env.sentMessages.slice(2).map(m => m.agentId)).toEqual(["bot-flow"]);
      for (const minute of [122, 360, 370]) await tick(minute, pools);
      expect(env.sentMessages).toHaveLength(3);
      await tick(371, pools);
      expect(env.sentMessages.slice(3).map(m => m.agentId)).toEqual(["bot-amio"]);
    }, {
      gift: true, peerHosts: [{ serverId: "peer", label: "Peer" }],
      onSend: async () => {
        if (++arrivals === 2) release();
        if (arrivals !== 1) return;
        const timeout = setTimeout(release, 1000);
        await bothStarted;
        clearTimeout(timeout);
        overlapped = arrivals === 2;
      },
    });
  });

  test.each([
    ["delegated", "intermediate", false, "productive"],
    ["peer without parent server", "bot-flow", true, "productive"],
    ["quoted", undefined, true, "productive"],
    ["conflicting parent", "bot-amio", false, "no_new_work"],
    ["conflicting labels", undefined, true, "no_new_work"],
  ] as const)("delivery attribution with %s", async (route, parentAgentId, remote, expected) => {
    await withPools(async ({ env, cfg, tick, state }) => {
      configureManagers(env, cfg);
      await tick(0, ["claude"]);
      await tick(11, ["claude"]);
      const id = (manager: string) => env.sentMessages.find(m => m.agentId === manager)!.messageId!;
      const label = "smart-router.pump-message-id";
      const labels: Record<string, string> = route === "quoted"
        ? { [JSON.stringify(label)]: JSON.stringify(id("bot-flow")) }
        : { [label]: id("bot-flow") };
      if (route === "conflicting labels") labels[JSON.stringify(label)] = id("bot-amio");
      const agents = remote ? env.peerAgentMaps.get("peer")! : env.localAgents;
      agents.set("worker", {
        id: "worker", status: "running", provider: "claude", parentAgentId, labels,
        createdAt: new Date(NOW + 12 * MIN).toISOString(),
      });
      await tick(32, ["claude"]);
      const { targets } = await state();
      expect(targets["pa:bot-flow"]!.lastWakeStatus).toBe(expected);
      expect(targets["pa:bot-amio"]!.lastWakeStatus).toBe("no_new_work");
    }, { peerHosts: [{ serverId: "peer", label: "Peer" }] });
  });

  test("only the executing Manager can finish dispatch during bounded grace across restart", async () => {
    for (const minute of [34, 62]) {
      await withPools(async ({ env, cfg, tick, state, restart }) => {
        configureManagers(env, cfg);
        await tick(0, ["claude"]);
        await tick(11, ["claude"]);
        const flow = env.localAgents.get("bot-flow")!;
        flow.status = "running";
        await tick(32, ["claude"]);
        const pending = (await state()).targets;
        expect(pending["pa:bot-flow"]!.lastWakeStatus).toBe("awaiting_outcome");
        expect(pending["pa:bot-amio"]!.lastWakeStatus).toBe("no_new_work");
        restart();
        flow.status = "idle";
        env.localAgents.set("late", { id: "late", status: "running", provider: "claude",
          createdAt: new Date(NOW + minute * MIN).toISOString(), parentAgentId: "bot-flow" });
        await tick(minute + 1, ["claude"]);
        const { targets } = await state();
        expect(targets["pa:bot-flow"]).toMatchObject({
          lastWakeStatus: minute < 61 ? "productive" : "no_new_work",
          cooldownUntilMs: NOW + (minute < 61 ? 101 : 371) * MIN,
        });
        expect(targets["pa:bot-amio"]!.cooldownUntilMs).toBe(NOW + 371 * MIN);
      });
    }
  });

  test("mixed delivery shares only ignition and isolates per-pool work even after a restart", async () => {
    await withPools(async ({ env, cfg, tick, state, restart }) => {
      configureManagers(env, cfg);
      const pools = ["claude", "codex", "antigravity"];
      await tick(0, pools);
      await tick(11, pools);
      expect(env.sentMessages).toHaveLength(2);
      expect(env.sentMessages.filter(m => m.text.includes("3p-weekly"))).toHaveLength(1);
      // The first recipient can start a turn on the offered pool as soon as send is called.
      for (const msg of env.sentMessages) {
        expect(msg.text).toContain("gemini-weekly");
        env.localAgents.get(msg.agentId)!.status = "idle";
      }
      restart();
      env.localAgents.set("child", { id: "child", provider: "claude", status: "running",
        labels: { "paseo.parent-agent-id": "bot-amio", "paseo.parent-server-id": "srv-local" },
        createdAt: new Date(NOW + 12 * MIN).toISOString() });
      await tick(14, pools);
      env.localAgents.delete("child");
      await tick(34, pools);
      restart();
      await tick(95, pools);
      await tick(106, pools);
      expect(env.sentMessages.slice(2).map(m => m.agentId)).toEqual(["bot-amio"]);
      expect(env.sentMessages[2]!.text).toContain("`claude`");
      expect(env.sentMessages[2]!.text).not.toContain("`codex`");
      expect(env.sentMessages[2]!.text).not.toContain("3p-weekly");
      const disk = await state();
      for (const entry of Object.values(disk.deliveries)) {
        expect(disk.targets[entry.targetKey]!.cooldownUntilMs).toBeGreaterThanOrEqual(entry.claimedAtMs);
      }
    }, { ignition: true, onSend: async (_, agent) => { agent.status = "running"; } });
  });

  test("an uncertain send keeps ignition reserved without blocking a peer's normal wake", async () => {
    await withPools(async ({ env, cfg, tick, restart, state }) => {
      configureManagers(env, cfg);
      const pools = ["codex", "antigravity"];
      await tick(0, pools);
      await tick(11, pools);
      expect(env.sentMessages.map(m => m.agentId)).toEqual(["bot-amio"]);
      expect(env.sentMessages[0]!.text).toContain("`codex`");
      expect(env.sentMessages[0]!.text).not.toContain("3p-weekly");
      const disk = await state();
      expect(disk.deliveries[disk.targets["pa:bot-flow"]!.lastWakeDeliveryKey!]!.status).toBe("uncertain");
      restart();
      cfg.recovery.quotaRebound.managerTargets.shift();
      env.localAgents.set("other", { id: "other", provider: "codex", status: "running",
        createdAt: new Date(NOW + 12 * MIN).toISOString() });
      await tick(14, pools);
      env.localAgents.delete("other");
      await tick(32, pools);
      expect((await state()).targets["pa:bot-amio"]!.lastWakeStatus).toBe("no_new_work");
      await tick(95, pools);
      await tick(106, pools);
      expect(env.sentMessages).toHaveLength(1);
    }, {
      ignition: true,
      onSend: async id => { if (id === "bot-flow") throw new Error("unknown transport outcome"); },
    });
  });

  test("legacy v1 target summaries keep local cooldowns and reserve only ignition across Managers", async () => {
    await withPools(async ({ env, cfg, tick, state, restart, statePath }) => {
      configureManagers(env, cfg);
      const pools = ["claude", "codex", "antigravity"];
      const other = cfg.recovery.quotaRebound.managerTargets.pop()!;
      await tick(0, pools);
      await tick(11, pools);
      const legacy = await state();
      expect(legacy.targets["pa:bot-flow"]!.lastCandidateSummary).toContain("unactivated:");
      for (const rec of Object.values(legacy.deliveries)) {
        delete rec.pools;
        delete rec.observeDeadlineMs;
      }
      await writeFile(statePath, JSON.stringify(legacy));
      restart();
      cfg.recovery.quotaRebound.managerTargets.push(other);
      await tick(14, pools);
      await tick(25, pools);
      expect(env.sentMessages.map(m => m.agentId)).toEqual(["bot-flow", "bot-amio"]);
      const msg = env.sentMessages[1]!;
      expect(msg.text).toContain("纯订阅临期池");
      expect(msg.text).toContain("已授权临期免费赠额");
      expect(msg.text).not.toContain("3p-weekly");
      expect((await state()).targets["pa:bot-flow"]!.cooldownUntilMs).toBe(NOW + 371 * MIN);
    }, { gift: true, ignition: true });
  });

  test("waiting recovery and unreachable peers suppress only rolling_timer_unactivated 3p ignition, leaving subscription_expiring eligible", async () => {
    for (const variant of ["pending_3p_recovery", "peer_unreachable"] as const) {
      await withPools(async ({ env, tick }) => {
        const pools = ["antigravity", "claude", "codex"];
        await tick(0, pools);
        await tick(3, pools);
        expect(env.sentMessages).toHaveLength(1);
        const prompt = env.sentMessages[0]!.text;
        expect(prompt).toContain("`claude`");
        expect(prompt).toContain("`codex`");
        expect(prompt).toContain("gemini-weekly");
        expect(prompt).not.toContain("3p-weekly");
      }, {
        ignition: true,
        pendingRecoveryWork: variant === "pending_3p_recovery"
          ? (matches) => matches({ provider: "antigravity", model: "claude-opus-5-5" })
          : undefined,
        peerHosts: [{ serverId: "peer", label: "Peer", disabledFamilies: ["claude"],
          unreachable: variant === "peer_unreachable",
          agents: [{ id: "other-slot", provider: "codex-alt", status: "idle", waitingOn: 1 }] },
          { serverId: "second", label: "Second" }],
      });
    }
  });

  test("known unrelated providers do not block 3p ignition while an unknown provider slot fails closed for 3p only", async () => {
    await withPools(async ({ env, tick }) => {
      const worker = { id: "work", provider: "unresolved", model: "anthropic/claude-opus", status: "running",
        createdAt: new Date(NOW - 5 * MIN).toISOString() };
      env.localAgents.set(worker.id, worker);
      await tick(0, ["antigravity"]);
      await tick(3, ["antigravity"]);
      // Unknown provider fails closed for 3p ignition while subscription_expiring (gemini-weekly) still pumps!
      expect(env.sentMessages).toHaveLength(1);
      expect(env.sentMessages[0]!.text).toContain("gemini-weekly");
      expect(env.sentMessages[0]!.text).not.toContain("3p-weekly");
      // Known non-3p providers (`opencode` locally, `copilot` on peer) allow 3p ignition!
      worker.provider = "opencode";
      await tick(6, ["antigravity"]);
      expect(env.sentMessages).toHaveLength(2);
      expect(env.sentMessages[1]!.text).toContain("3p-weekly");
    }, {
      ignition: true,
      peerHosts: [{ serverId: "peer", label: "Peer", providerFamilies: { copilot: "other" },
        agents: [{ id: "peer-work", provider: "copilot", status: "running", createdAt: new Date(NOW - 5 * MIN).toISOString() }] }],
    });
  });

  test("a failed own refresh cannot confirm a 2nd cycle while an unrelated provider failure or active worker does not block confirmation", async () => {
    for (const variant of ["healthy_with_busy_worker", "failed_own_refresh", "failed_other_refresh"] as const) {
      await withPools(async ({ env, tick }) => {
        await tick(0, ["antigravity"]);
        if (variant === "healthy_with_busy_worker") {
          env.localAgents.set("busy", {
            id: "busy", provider: "antigravity", model: "gemini-4-neon", status: "running",
            createdAt: new Date(NOW - 2 * MIN).toISOString(),
          });
        }
        if (variant === "failed_own_refresh") {
          await tick(3, ["antigravity"], true);
          expect(env.sentMessages).toHaveLength(0);
          return;
        }
        if (variant === "failed_other_refresh") {
          await tick(3, ["codex"], true);
          expect(env.sentMessages).toHaveLength(0);
        }
        await tick(6, ["antigravity"]);
        expect(env.sentMessages).toHaveLength(1);
        expect(env.sentMessages[0]!.text).toContain("gemini-weekly");
      });
    }
  });

  test("high task counts never bypass CPU, RAM, disk or process backpressure", async () => {
    for (const guard of [
      { localCpuBusyPct: 99 }, { localMemoryGiB: 0 }, { localFreeDiskGiB: null },
      { localHealthState: "busy_process" as const }, { localHealthState: "degraded" as const },
      { localHealthState: "resource_pressure" as const },
    ]) {
      await withPools(async ({ env, tick }) => {
        await tick(0, ["claude"]);
        await tick(11, ["claude"]);
        expect(env.sentMessages).toHaveLength(0);
      }, { localCpuBusyPct: 15, localMemoryGiB: 10, localRunning: 2, ...guard });
    }
  });

  test("a failed refresh in another source does not erase a healthy pool's idle interval", async () => {
    await withPools(async ({ env, tick }) => {
      await tick(0, ["claude"]);
      await tick(3, ["antigravity"], true);
      await tick(11, ["claude"]);
      expect(env.sentMessages).toHaveLength(1);
    });
  });

  test("decouples resident Manager control-plane waits/turns and active pool workers from expiring-surplus pumping while preserving attribution and 3p ignition guard", async () => {
    // 1) Resident Manager holds waitingOn/localWaitingOn/backgroundWork while idle,
    // AND active workers are ALREADY running on antigravity/gemini (local + peer) and claude (local),
    // AND deprecated minIdleMinutes is configured to 10. Both Managers must wake on 2nd cycle (t=3m)!
    await withPools(async ({ env, cfg, tick, state }) => {
      configureManagers(env, cfg);
      const amio = env.localAgents.get("bot-amio")!;
      amio.waitingOn = 1;
      amio.localWaitingOn = 1;
      amio.backgroundWork = { count: 1 };
      const preExistingAgy = {
        id: "existing-agy-worker",
        provider: "antigravity",
        model: "gemini-4-neon",
        status: "running",
        activeTurn: { turnId: "t-old-1", startedAt: new Date(NOW - 10 * MIN).toISOString() },
        parentAgentId: "bot-flow",
        createdAt: new Date(NOW - 30 * MIN).toISOString(),
        archivedAt: null,
        internal: false,
      };
      env.localAgents.set(preExistingAgy.id, preExistingAgy);
      env.localAgents.set("existing-claude-worker", {
        id: "existing-claude-worker",
        provider: "claude",
        model: "claude-opus-5-6",
        status: "running",
        activeTurn: { turnId: "t-old-c1", startedAt: new Date(NOW - 5 * MIN).toISOString() },
        parentAgentId: "bot-amio",
        createdAt: new Date(NOW - 20 * MIN).toISOString(),
        archivedAt: null,
        internal: false,
      });

      const pools = ["antigravity", "claude"];
      await tick(0, pools);
      expect(env.sentMessages).toHaveLength(0);
      // 2nd distinct cycle at t=3m (< deprecated minIdleMinutes=10) fires immediately!
      await tick(3, pools);
      expect(env.sentMessages.map((m) => m.agentId).sort()).toEqual(["bot-amio", "bot-flow"]);
      for (const msg of env.sentMessages) {
        expect(msg.text).toContain("gemini-weekly");
        expect(msg.text).toContain("`claude`");
      }

      // Pre-existing worker starts a brand-new follow-up turn AFTER wake (startedAt > wake),
      // and spawns a nested child worker -> MUST NOT falsely shorten 6h backoff for Flow or AMIO!
      env.localAgents.set(preExistingAgy.id, {
        ...preExistingAgy,
        activeTurn: { turnId: "t-old-2", startedAt: new Date(NOW + 5 * MIN).toISOString() },
      });
      env.localAgents.set("nested-subagent", {
        id: "nested-subagent",
        provider: "antigravity",
        model: "gemini-4-neon",
        status: "running",
        parentAgentId: preExistingAgy.id,
        createdAt: new Date(NOW + 6 * MIN).toISOString(),
        archivedAt: null,
        internal: false,
      });
      await tick(25, pools);
      const settled = await state();
      expect(settled.targets["pa:bot-flow"]).toMatchObject({
        lastWakeStatus: "no_new_work",
        cooldownUntilMs: NOW + 3 * MIN + 360 * MIN,
      });
      expect(settled.targets["pa:bot-amio"]).toMatchObject({
        lastWakeStatus: "no_new_work",
        cooldownUntilMs: NOW + 3 * MIN + 360 * MIN,
      });
    }, {
      peerHosts: [{
        serverId: "peer",
        label: "Peer",
        runningAgents: 1,
        agents: [{
          id: "peer-agy-worker",
          provider: "antigravity",
          model: "gemini-4-neon",
          status: "running",
          createdAt: new Date(NOW - 15 * MIN).toISOString(),
        }],
      }],
    });

    // 2) Active resident Bot turn on antigravity/gemini skips THAT busy Bot,
    // while NOT blocking sibling idle Bot from receiving antigravity:gemini-weekly!
    await withPools(async ({ env, cfg, tick }) => {
      configureManagers(env, cfg);
      const amio = env.localAgents.get("bot-amio")!;
      amio.status = "running";
      amio.activeTurn = { turnId: "amio-live-turn" };
      await tick(0, ["antigravity"]);
      await tick(3, ["antigravity"]);
      expect(env.sentMessages.map((m) => m.agentId)).toEqual(["bot-flow"]);
      expect(env.sentMessages[0]!.text).toContain("gemini-weekly");
    });

    // 3) Overlapping multi-pool deliveries on the same Manager keep independent baselines across !latest!
    await withPools(async ({ env, cfg, tick, state }) => {
      const oldClaude = {
        id: "old-claude-worker",
        provider: "claude",
        model: "claude-opus-5-6",
        status: "running",
        parentAgentId: "bot-manager-1",
        createdAt: new Date(NOW - 15 * MIN).toISOString(),
        archivedAt: null,
        internal: false,
      };
      env.localAgents.set(oldClaude.id, oldClaude);
      await tick(0, ["claude"]);
      await tick(3, ["claude"]);
      expect(env.sentMessages).toHaveLength(1);
      // Before claude settles, antigravity becomes confirmed and wakes the same Manager (overwriting target.lastWakeDeliveryKey).
      await tick(5, ["antigravity"]);
      await tick(8, ["antigravity"]);
      expect(env.sentMessages).toHaveLength(2);
      // Old claude worker starts a follow-up turn after wake 1 -> must NOT shorten claude's 6h cooldown!
      env.localAgents.set(oldClaude.id, {
        ...oldClaude,
        activeTurn: { turnId: "t-followup", startedAt: new Date(NOW + 10 * MIN).toISOString() },
      });
      await tick(30, ["claude", "antigravity"]);
      const disk = await state();
      const claudeDelivery = Object.values(disk.deliveries).find((d) =>
        d.pools?.some((p) => p.provider === "claude"),
      );
      expect(claudeDelivery?.pools?.find((p) => p.provider === "claude")).toMatchObject({
        productive: false,
        cooldownUntilMs: NOW + 3 * MIN + 360 * MIN,
      });
    });

    // 4) Pre-send Manager turning running right before send cancels delivery and releases claim cleanly.
    await withPools(async ({ env, tick, state }) => {
      let refreshes = 0;
      const origRef = env.paseo.agents.ref;
      env.paseo.agents.ref = (id: string) => {
        const handle = origRef(id);
        return {
          ...handle,
          refresh: async () => {
            if (id === "bot-manager-1" && ++refreshes >= 2) {
              const bot = env.localAgents.get("bot-manager-1")!;
              bot.status = "running";
              bot.activeTurn = { turnId: "user-interleaved-turn" };
            }
            return handle.refresh();
          },
        };
      };
      await tick(0, ["antigravity"]);
      await tick(3, ["antigravity"]);
      expect(env.sentMessages).toHaveLength(0);
      const disk = await state();
      expect(Object.keys(disk.deliveries)).toEqual([]);
      expect(disk.targets["pa:bot-manager-1"]).toBeUndefined();
    });

    // 4b) Executing resident Manager on 3p OR remote peer pending 3p recovery suppresses 3p ignition
    // while leaving subscription_expiring (`gemini-weekly`) eligible.
    for (const variant of ["resident_3p_executing", "peer_3p_pending_recovery"] as const) {
      await withPools(async ({ env, cfg, tick }) => {
        configureManagers(env, cfg);
        if (variant === "resident_3p_executing") {
          const botAmio = env.localAgents.get("bot-amio")!;
          botAmio.provider = "antigravity";
          botAmio.model = "claude-opus-5-5";
          botAmio.status = "running";
          botAmio.activeTurn = { turnId: "live-3p-turn" };
        }
        await tick(0, ["antigravity"]);
        await tick(3, ["antigravity"]);
        expect(env.sentMessages.length).toBeGreaterThanOrEqual(1);
        for (const msg of env.sentMessages) {
          expect(msg.text).toContain("gemini-weekly");
          expect(msg.text).not.toContain("3p-weekly");
        }
      }, {
        ignition: true,
        peerHosts: variant === "peer_3p_pending_recovery"
          ? [{
              serverId: "peer",
              label: "Peer",
              agents: [{
                id: "peer-3p-waiting",
                provider: "antigravity",
                model: "claude-opus-5-5",
                status: "idle",
                createdAt: new Date(NOW - 20 * MIN).toISOString(),
                metadata: {
                  "smart-router.autoResume": {
                    jobId: "job-peer-3p",
                    mode: "wait",
                    provider: "antigravity",
                    model: "claude-opus-5-5",
                    windowId: "3p-5h",
                    windowLabel: "3p 5h",
                    reasonMessage: "5h limit",
                    stoppedAt: new Date(NOW - 10 * MIN).toISOString(),
                    dueAt: new Date(NOW + 10 * MIN).toISOString(),
                    resetAt: new Date(NOW + 10 * MIN).toISOString(),
                    baseline: new Date(NOW - 15 * MIN).toISOString(),
                    attempts: 0,
                    maxAttempts: 3,
                    verifyChecks: 0,
                    lastSentAt: null,
                    status: "waiting",
                    statusNote: null,
                  },
                },
              }],
            }]
          : [],
      });
    }

    // 4c) Worker created after claim but BEFORE send, OR spawned by a sibling chat of the same
    // paseo-bots Bot, must NOT shorten 6h no-work backoff.
    await withPools(async ({ env, cfg, nowRef, tick, state }) => {
      const resident = env.localAgents.get("bot-manager-1")!;
      env.localAgents.delete("bot-manager-1");
      const botMeta = { "paseo-bots.bot": "ops" };
      env.localAgents.set("bot-ops-a", { ...resident, id: "bot-ops-a", title: "Ops A", labels: botMeta, metadata: botMeta });
      env.localAgents.set("bot-ops-b", { ...resident, id: "bot-ops-b", title: "Ops B", labels: botMeta, metadata: botMeta });
      cfg.recovery.quotaRebound.managerTargets = [{ botMatch: "Ops A", agentId: "bot-ops-a", requireLocalHost: true }];
      await tick(0, ["claude"]);
      await tick(3, ["claude"]);
      expect(env.sentMessages.map((m) => m.agentId)).toEqual(["bot-ops-a"]);
      // Sibling chat B of the same Bot spawns a worker -> must NOT attribute to chat A!
      env.localAgents.set("sibling-chat-worker", {
        id: "sibling-chat-worker",
        provider: "claude",
        model: "claude-opus-5-6",
        status: "running",
        parentAgentId: "bot-ops-b",
        createdAt: new Date(nowRef.ms + MIN).toISOString(),
        archivedAt: null,
        internal: false,
      });
      await tick(25, ["claude"]);
      const disk = await state();
      expect(disk.targets["bot/paseo-bots:ops"]).toMatchObject({
        lastWakeStatus: "no_new_work",
        cooldownUntilMs: NOW + 3 * MIN + 360 * MIN,
      });
    });

    await withPools(async ({ env, nowRef, tick, state, statePath }) => {
      // Advance clock right before send (after preSend baseline listing) and insert a worker born
      // AFTER claimedAtMs (+100ms) but BEFORE sentAtMs (+200ms): attribution must use sentAtMs!
      let injected = false;
      const origCheck = env.coordinator as unknown as { isQualityBrakeTripped: (...a: unknown[]) => Promise<boolean> };
      const realBrake = origCheck.isQualityBrakeTripped.bind(env.coordinator);
      origCheck.isQualityBrakeTripped = async (...args: unknown[]) => {
        const res = await realBrake(...args);
        if (!injected && nowRef.ms === NOW + 3 * MIN && env.sentMessages.length === 0) {
          const diskExists = await readFile(statePath, "utf8").catch(() => "");
          if (diskExists.includes('"status": "claimed"')) {
            injected = true;
            const birthBeforeSendMs = nowRef.ms + 100;
            nowRef.ms += 200;
            env.localAgents.set("born-before-send", {
              id: "born-before-send",
              provider: "claude",
              model: "claude-opus-5-6",
              status: "running",
              parentAgentId: "bot-manager-1",
              createdAt: new Date(birthBeforeSendMs).toISOString(),
              archivedAt: null,
              internal: false,
            });
          }
        }
        return res;
      };
      await tick(0, ["claude"]);
      await tick(3, ["claude"]);
      expect(injected).toBe(true);
      expect(env.sentMessages).toHaveLength(1);
      await tick(25, ["claude"]);
      const disk = await state();
      expect(disk.targets["pa:bot-manager-1"]).toMatchObject({
        lastWakeStatus: "no_new_work",
        cooldownUntilMs: NOW + 3 * MIN + 360 * MIN,
      });
    });

    // 5) Heartbeat-only peer 3p worker (runningCount: 0) does NOT block 3p ignition,
    // and exhausted_session without 3p-weekly does NOT falsely settle 3p timerStarted.
    await withPools(async ({ env, nowRef, tick, state }) => {
      await tick(0, ["antigravity"]);
      await tick(3, ["antigravity"]);
      expect(env.sentMessages).toHaveLength(1);
      expect(env.sentMessages[0]!.text).toContain("3p-weekly");
      // Emit a sample with only exhausted 3p-5h and missing 3p-weekly -> must NOT settle productive.
      nowRef.ms = NOW + 10 * MIN;
      env.seedEvidence(makeObs({
        provider: "antigravity",
        accountKey: "agy:bot-exec-slot",
        probeId: "agy-no-weekly",
        refreshSeq: 99,
        observedAtMs: nowRef.ms,
        windows: [
          { windowId: "gemini-weekly", label: "Gemini", windowKind: "weekly", modelPool: "gemini", usedPct: 20, remainingPct: 80, resetsAtMs: NOW + 120 * HOUR, durationSeconds: 604800 },
          { windowId: "gemini-5h", label: "Gemini 5h", windowKind: "session", modelPool: "gemini", usedPct: 10, remainingPct: 90, resetsAtMs: NOW + 3 * HOUR, durationSeconds: 18000 },
          { windowId: "3p-5h", label: "3p 5h", windowKind: "session", modelPool: "3p", usedPct: 100, remainingPct: 0, resetsAtMs: NOW + 2 * HOUR, durationSeconds: 18000 },
        ],
      }));
      env.coordinator.onRefreshCycle({
        source: "antigravity",
        refreshSeq: 99,
        nowMs: nowRef.ms,
        failed: false,
        refreshedProviders: new Set(["antigravity"]),
        samples: env.usageCache.peekAllLatestEvidence(),
      }, env.paseo);
      await env.coordinator.flushForTest();
      expect((await state()).targets["pa:bot-manager-1"]?.lastWakeStatus).toBe("awaiting_outcome");
      nowRef.ms = NOW + 25 * MIN;
      env.coordinator.onRefreshCycle({
        source: "antigravity",
        refreshSeq: 100,
        nowMs: nowRef.ms,
        failed: false,
        refreshedProviders: new Set(["antigravity"]),
        samples: env.usageCache.peekAllLatestEvidence(),
      }, env.paseo);
      await env.coordinator.flushForTest();
      const disk = await state();
      expect(disk.targets["pa:bot-manager-1"]?.lastWakeStatus).toBe("no_new_work");
    }, {
      ignition: true,
      peerHosts: [{
        serverId: "peer",
        label: "Peer",
        agents: [{
          id: "peer-3p-heartbeat-only",
          provider: "antigravity",
          model: "claude-opus-5-5",
          status: "idle",
          backgroundWork: { count: 1, runningCount: 0, heartbeatCount: 1 },
          createdAt: new Date(NOW - 10 * MIN).toISOString(),
        }],
      }],
    });

    // 6) Concurrent observeSamples() setting pendingRebound finishes BEFORE same-cycle onRefreshCycle() pump runs.
    await withPools(async ({ env, nowRef, state }) => {
      // Seed confirmed high-water baseline (90% used), then trigger a held async observeSamples (drop to 10% -> pendingRebound)
      // concurrently with onRefreshCycle; expiringPump must await observeSamples and see pendingRebound (zero confirmation recorded).
      const fixedReset = NOW + 12 * HOUR;
      const mkClaude = (seq: number, usedPct: number, obsMs: number) => makeObs({
        provider: "claude",
        accountKey: "acct:claude-race",
        probeId: `race-${seq}`,
        refreshSeq: seq,
        observedAtMs: obsMs,
        windows: [
          { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct, remainingPct: 100 - usedPct, resetsAtMs: fixedReset, durationSeconds: 604800 },
          { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 10, remainingPct: 90, resetsAtMs: obsMs + 3 * HOUR, durationSeconds: 18000 },
        ],
      });
      env.seedBotHealthy(NOW, 1);
      await env.coordinator.observeSamples([mkClaude(1, 90, NOW)], env.paseo, NOW);
      nowRef.ms = NOW + MIN;
      await env.coordinator.observeSamples([mkClaude(2, 91, nowRef.ms)], env.paseo, nowRef.ms);
      nowRef.ms = NOW + 2 * MIN;
      const dropSample = mkClaude(3, 10, nowRef.ms);
      env.seedEvidence(dropSample);
      const origThaw = env.cooldownStore.observeSamplesForThaw.bind(env.cooldownStore);
      let releaseThaw!: () => void;
      const thawGate = new Promise<void>((resolveFn) => {
        releaseThaw = resolveFn;
      });
      let thawStarted!: () => void;
      const thawEntered = new Promise<void>((resolveFn) => {
        thawStarted = resolveFn;
      });
      env.cooldownStore.observeSamplesForThaw = async (...args) => {
        thawStarted();
        await thawGate;
        return origThaw(...args);
      };
      const obsPromise = env.coordinator.observeSamples([dropSample], env.paseo, nowRef.ms);
      await thawEntered;
      env.coordinator.onRefreshCycle({
        source: "base",
        refreshSeq: 3,
        nowMs: nowRef.ms,
        failed: false,
        refreshedProviders: new Set(["claude"]),
        samples: [dropSample],
      }, env.paseo);
      // Let onRefreshCycle's microtask enter drainPending while observeSamples is still held.
      await Promise.resolve();
      await Promise.resolve();
      releaseThaw();
      await obsPromise;
      await env.coordinator.flushForTest();
      expect(env.sentMessages).toHaveLength(0);
      await expect(state()).rejects.toThrow();
    });
  });
});

describe("Expiring Surplus Pump: 2-cycle confirmation, control-plane decoupling, adaptive 6h backoff & non-conflict (H1–H7, M1, M3)", () => {
  test("H2 & H4 & M3: pure helpers enforce 2-cycle confirmation, Manager vs worker busy predicates, and strict Antigravity --settings", async () => {
    // 1) Worker busy predicate catches waitingOn, localWaitingOn, nextTurnPending, running backgroundWork, pendingPermissions,
    // while heartbeat-only backgroundWork (`runningCount: 0`) is NOT busy.
    expect(isAgentBusyForIdlePump({ status: "idle", waitingOn: 2 })).toBe(true);
    expect(isAgentBusyForIdlePump({ status: "idle", localWaitingOn: 1 })).toBe(true);
    expect(isAgentBusyForIdlePump({ status: "idle", nextTurnPending: true })).toBe(true);
    expect(isAgentBusyForIdlePump({ status: "idle", backgroundWork: { count: 1 } })).toBe(true);
    expect(isAgentBusyForIdlePump({ status: "idle", backgroundWork: { count: 2, runningCount: 1 } })).toBe(true);
    expect(isAgentBusyForIdlePump({ status: "idle", backgroundWork: { count: 1, runningCount: 0 } })).toBe(false);
    expect(isAgentBusyForIdlePump({ status: "idle", pendingPermissions: [{ id: "p1" }] })).toBe(true);
    expect(isAgentBusyForIdlePump({ status: "idle", waitingOn: 0, backgroundWork: { count: 0 }, pendingPermissions: [] })).toBe(false);
    expect(isAgentBusyForIdlePump({ status: "closed", waitingOn: 2 })).toBe(false);

    // 1b) Resident Manager turn predicate checks ONLY active/queued turn & pending permissions, ignoring waitingOn & backgroundWork.
    expect(isManagerTurnExecuting({ status: "running" })).toBe(true);
    expect(isManagerTurnExecuting({ status: "initializing" })).toBe(true);
    expect(isManagerTurnExecuting({ status: "idle", activeTurn: { turnId: "t1" } })).toBe(true);
    expect(isManagerTurnExecuting({ status: "idle", nextTurnPending: true })).toBe(true);
    expect(isManagerTurnExecuting({ status: "idle", pendingPermissions: [{ id: "p1" }] })).toBe(true);
    expect(isManagerTurnExecuting({ status: "idle", waitingOn: 2, localWaitingOn: 1, backgroundWork: { count: 1, runningCount: 1 } })).toBe(false);
    expect(isManagerTurnExecuting({ status: "running", archivedAt: "2026-12-25T00:00:00Z" })).toBe(false);

    // 2) Same refreshSeq cannot double-confirm even with two distinct probeIds (H2).
    const cfg = parseSmartRouterConfig({ policy: { expiringWindowHours: 48 } });
    const cand1 = evaluateExpiringPumpCandidates({
      samples: [
        makeObs({
          provider: "claude",
          accountKey: "acct:sub-1",
          probeId: "p-cli",
          refreshSeq: 10,
          observedAtMs: NOW - 30_000,
          windows: [
            { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 84, remainingPct: 16, resetsAtMs: NOW + 24 * HOUR, durationSeconds: 604800 },
            { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 20, remainingPct: 80, resetsAtMs: NOW + 3 * HOUR, durationSeconds: 18000 },
          ],
        }),
      ],
      reports: [
        {
          sourceId: "claude",
          status: "available",
          planLabel: "Pro",
          authStatus: "authenticated",
          observedAt: new Date(NOW - 30_000).toISOString(),
          windows: [
            { id: "weekly", label: "Weekly", usedPct: 84, remainingPct: 16, resetsAt: new Date(NOW + 24 * HOUR).toISOString(), durationSeconds: 604800 },
            { id: "five_hour", label: "5h", usedPct: 20, remainingPct: 80, resetsAt: new Date(NOW + 3 * HOUR).toISOString(), durationSeconds: 18000 },
          ],
          balances: [],
        },
      ],
      policy: cfg.policy,
      pumpPolicy: cfg.recovery.quotaRebound.expiringPump,
      nowMs: NOW,
    });
    expect(cand1).toHaveLength(1);
    // Finding #9: hidden/missing live report (e.g. during Antigravity verification) never pumps from stale evidence alone.
    expect(
      evaluateExpiringPumpCandidates({
        samples: [
          makeObs({
            provider: "claude",
            accountKey: "acct:sub-1",
            probeId: "p-cli",
            refreshSeq: 10,
            observedAtMs: NOW - 30_000,
            windows: [
              { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 84, remainingPct: 16, resetsAtMs: NOW + 24 * HOUR, durationSeconds: 604800 },
              { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 20, remainingPct: 80, resetsAtMs: NOW + 3 * HOUR, durationSeconds: 18000 },
            ],
          }),
        ],
        reports: [],
        policy: cfg.policy,
        pumpPolicy: cfg.recovery.quotaRebound.expiringPump,
        nowMs: NOW,
      }),
    ).toHaveLength(0);
    const step1 = stepExpiringPumpConfirmations({ existing: new Map(), candidates: cand1, nowMs: NOW });
    expect(step1.confirmed).toHaveLength(0);

    // Second observation with SAME refreshSeq=10 must NOT confirm.
    const candSameSeq = [{ ...cand1[0]!, probeId: "p-direct", observedAtMs: NOW - 10_000, refreshSeq: 10 }];
    const stepSameSeq = stepExpiringPumpConfirmations({ existing: step1.next, candidates: candSameSeq, nowMs: NOW });
    expect(stepSameSeq.confirmed).toHaveLength(0);

    // Next distinct refreshSeq=11 with strictly newer timestamp DOES confirm.
    const candNextSeq = [{ ...cand1[0]!, probeId: "p-cli-2", observedAtMs: NOW + 3 * MIN, refreshSeq: 11 }];
    const step2 = stepExpiringPumpConfirmations({ existing: stepSameSeq.next, candidates: candNextSeq, nowMs: NOW + 3 * MIN });
    expect(step2.confirmed).toHaveLength(1);

    // 3) Strict Antigravity --settings rejects duplicate or ambiguous --settings flags (M3).
    const dir = await mkdtemp(join(tmpdir(), "sr-m3-agy-"));
    try {
      await writeFile(
        join(dir, "config.json"),
        JSON.stringify({
          agents: {
            providers: {
              antigravity: {
                enabled: true,
                command: ["agy", "--settings", '{"useG1Credits":false}', "--settings", '{"useG1Credits":true}', "acp"],
              },
            },
          },
        }),
      );
      expect(await hasAntigravityNoCreditsLaunch("antigravity", dir)).toBe(false);

      await writeFile(
        join(dir, "config.json"),
        JSON.stringify({
          agents: {
            providers: {
              antigravity: {
                enabled: true,
                command: ["agy", '--settings={"useG1Credits":false}', "acp"],
              },
            },
          },
        }),
      );
      expect(await hasAntigravityNoCreditsLaunch("antigravity", dir)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("expiring subscription + authorized expiring_free credits consolidate into 1 idle wake, while paid/expired/stale/busy suppress and no-new-work persists 6h backoff across restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-pump-e2e-"));
    try {
      const nowRef = { ms: NOW };
      const codexAcct = "acct:freebonus12345678";
      const paidAcct = "acct:paidextra87654321";
      const baseConfig = (): SmartRouterConfig =>
        parseSmartRouterConfig({
          policy: { expiringWindowHours: 48, expiringMinRemainingPct: 2 },
          providerControls: {
            codex: {
              paused: false,
              billingMode: "auto",
              allowCreditsBurn: true,
              creditsKind: "expiring_free",
              creditsExpiresAt: "2026-12-31T23:59:59Z",
              creditsAccountKey: codexAcct,
              note: "",
            },
            "codex-paid": {
              paused: false,
              billingMode: "auto",
              allowCreditsBurn: true,
              creditsKind: "paid",
              note: "",
            },
          },
          recovery: {
            enabled: true,
            quotaRebound: {
              enabled: true,
              managerWakeEnabled: true,
              managerTargets: [{ botMatch: "Manager", agentId: "bot-manager-1" }],
              expiringPump: {
                enabled: true,
                minSubscriptionRemainingPct: 15,
                creditsExpiringWindowHours: 168,
                minCreditsRemaining: 100,
                baseCooldownMinutes: 90,
                idleBackoffMinutes: 360,
                minIdleMinutes: 10,
                activityObserveMinutes: 20,
              },
            },
          },
        });
      const configRef = { cfg: baseConfig() };
      const env = makePumpHarness({ dir, nowRef, configRef });

      const fixedClaudeReset = NOW + 36 * HOUR;
      const fixedCodexReset = NOW + 40 * HOUR;
      const emitTick = async (seq: number, opts?: { subRemPct?: number; creditsRem?: number; creditsStale?: boolean }) => {
        const subRem = opts?.subRemPct ?? 80;
        const credRem = opts?.creditsRem ?? 7500;
        const credObs = opts?.creditsStale ? nowRef.ms - 120_000 : nowRef.ms - 10_000;
        env.seedBotHealthy(nowRef.ms - 5_000, seq);
        env.seedEvidence(
          makeObs({
            provider: "claude",
            accountKey: "acct:claude-sub-1",
            probeId: `p-claude-${seq}`,
            refreshSeq: seq,
            observedAtMs: nowRef.ms - 10_000,
            windows: [
              // Include realistic 2-second jitter across reset timestamp to verify boundary resilience.
              { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 100 - subRem, remainingPct: subRem, resetsAtMs: fixedClaudeReset + seq * 2_000, durationSeconds: 604800 },
              { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 15, remainingPct: 85, resetsAtMs: nowRef.ms + 3 * HOUR, durationSeconds: 18000 },
            ],
          }),
        );
        env.seedEvidence(
          makeObs({
            provider: "codex",
            accountKey: codexAcct,
            probeId: `p-codex-${seq}`,
            refreshSeq: seq,
            observedAtMs: credObs,
            creditsState: credRem > 0 ? "positive" : "zero",
            creditsRemaining: credRem,
            creditsObservedAtMs: credObs,
            hasPaidCredits: credRem > 0,
            windows: [
              { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 100, remainingPct: 0, resetsAtMs: fixedCodexReset, durationSeconds: 604800 },
              { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 0, remainingPct: 100, resetsAtMs: nowRef.ms + 4 * HOUR, durationSeconds: 18000 },
            ],
          }),
          makeCodexCreditsReport({
            sourceId: "codex",
            observedAtMs: credObs,
            weeklyUsedPct: 100,
            fiveHourUsedPct: 0,
            creditsRemaining: credRem,
          }),
        );
        // Paid credits slot must NEVER appear in wakeup prompt!
        env.seedEvidence(
          makeObs({
            provider: "codex-paid",
            accountKey: paidAcct,
            probeId: `p-paid-${seq}`,
            refreshSeq: seq,
            observedAtMs: nowRef.ms - 10_000,
            creditsState: "positive",
            creditsRemaining: 9000,
            creditsObservedAtMs: nowRef.ms - 10_000,
            hasPaidCredits: true,
            windows: [
              { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 100, remainingPct: 0, resetsAtMs: fixedCodexReset, durationSeconds: 604800 },
              { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 0, remainingPct: 100, resetsAtMs: nowRef.ms + 4 * HOUR, durationSeconds: 18000 },
            ],
          }),
          makeCodexCreditsReport({
            sourceId: "codex-paid",
            observedAtMs: nowRef.ms - 10_000,
            weeklyUsedPct: 100,
            fiveHourUsedPct: 0,
            creditsRemaining: 9000,
          }),
        );
        env.coordinator.onRefreshCycle(
          {
            source: "base",
            refreshSeq: seq,
            nowMs: nowRef.ms,
            failed: false,
            refreshedProviders: new Set(["claude", "codex", "codex-paid"]),
            samples: env.usageCache.peekAllLatestEvidence(),
          },
          env.paseo,
        );
        await env.coordinator.flushForTest();
      };

      try {
        // Tick 1 at t=0: first idle poll & first candidate sighting -> 0 sends.
        await emitTick(1);
        expect(env.sentMessages).toHaveLength(0);

        const controls = configRef.cfg.providerControls;
        const probeBonus = (overrides: Partial<typeof controls.codex>) =>
          evaluateExpiringPumpCandidates({
            samples: env.usageCache.peekAllLatestEvidence(), reports: env.usageCache.peekReports(),
            policy: configRef.cfg.policy, pumpPolicy: configRef.cfg.recovery.quotaRebound.expiringPump,
            providerControls: { ...controls, codex: { ...controls.codex, ...overrides } },
            nowMs: nowRef.ms,
          }).filter((c) => c.kind === "expiring_free_credits");
        expect(probeBonus({})).toHaveLength(1);
        expect(probeBonus({ creditsExpiresAt: undefined })).toHaveLength(0);
        expect(probeBonus({ creditsAccountKey: undefined })).toHaveLength(0);

        // The intervening source sees a stale gift. It can neither send it nor erase idle time.
        nowRef.ms = NOW + 5 * MIN;
        env.seedBotHealthy(nowRef.ms, 2);
        env.coordinator.onRefreshCycle({
          source: "antigravity", refreshSeq: 2, nowMs: nowRef.ms, failed: false,
          refreshedProviders: new Set(["antigravity"]), samples: env.usageCache.peekAllLatestEvidence(),
        }, env.paseo);
        await env.coordinator.flushForTest();
        expect(env.sentMessages).toHaveLength(0);

        nowRef.ms = NOW + 11 * MIN;
        await emitTick(3);
        expect(env.sentMessages).toHaveLength(1);
        expect(env.sentMessages[0]!.messageId).toMatch(/^smart-router:expiring-pump:/);
        expect(env.sentMessages[0]!.text).toContain("`claude`");
        expect(env.sentMessages[0]!.text).toContain("`codex`");
        expect(env.sentMessages[0]!.text).not.toContain("codex-paid");

        // Follow the emitted dispatch instruction through the MCP key encoding and the late-label hook.
        const json = env.sentMessages[0]!.text.match(/labels: (\{[^}]+\})/)![1]!;
        const labels = Object.fromEntries(Object.entries<string>(JSON.parse(json)).map(
          ([key, value]) => [JSON.stringify(key), value],
        ));
        await expect(enforceStrictNoCreditsBurnAtOpen({
          purpose: "interactive", provider: "codex", labels, metadata: {}, env: { OPENAI_API_KEY: "fixture" },
        }, {
          paseo: env.paseo, usageCache: env.usageCache, getConfig: () => configRef.cfg,
        })).rejects.toThrow("noCreditsBurn");

        // Verify separate rollback-safe state file persisted BEFORE/AFTER send (M1, H7).
        const pumpDiskRaw = JSON.parse(await readFile(join(dir, "expiring-pump-state.json"), "utf8"));
        expect(pumpDiskRaw.targets["pa:bot-manager-1"]?.lastWakeStatus).toBe("awaiting_outcome");
        expect(pumpDiskRaw.targets["pa:bot-manager-1"]?.cooldownUntilMs).toBe(NOW + 11 * MIN + 360 * MIN);

        // Manager spawns ZERO new tasks -> after activityObserveMinutes (20m), transitions to no_new_work keeping 6h backoff!
        nowRef.ms = NOW + 35 * MIN;
        await emitTick(4);
        expect(env.sentMessages).toHaveLength(1);
        const afterNoWork = JSON.parse(await readFile(join(dir, "expiring-pump-state.json"), "utf8"));
        expect(afterNoWork.targets["pa:bot-manager-1"]?.lastWakeStatus).toBe("no_new_work");
        expect(afterNoWork.targets["pa:bot-manager-1"]?.consecutiveNoWorkWakes).toBe(1);

        // Simulate daemon restart mid-6h-backoff (at t=120m): ZERO wakeups across restart!
        env.coordinator.dispose();
        const restarted = env.createCoordinator();
        nowRef.ms = NOW + 120 * MIN;
        env.seedBotHealthy(nowRef.ms - 5_000, 4);
        restarted.onRefreshCycle(
          {
            source: "base",
            refreshSeq: 4,
            nowMs: nowRef.ms,
            failed: false,
            refreshedProviders: new Set(["claude", "codex"]),
            samples: env.usageCache.peekAllLatestEvidence(),
          },
          env.paseo,
        );
        await restarted.flushForTest();
        nowRef.ms = NOW + 131 * MIN;
        env.seedBotHealthy(nowRef.ms - 5_000, 5);
        restarted.onRefreshCycle(
          {
            source: "base",
            refreshSeq: 5,
            nowMs: nowRef.ms,
            failed: false,
            refreshedProviders: new Set(["claude", "codex"]),
            samples: env.usageCache.peekAllLatestEvidence(),
          },
          env.paseo,
        );
        await restarted.flushForTest();
        expect(env.sentMessages).toHaveLength(1);
        restarted.dispose();
      } finally {
        env.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("productive wake shortens 6h backoff to baseCooldown (90m), fires next wave past cooldown even while worker runs, and brake / short-window / attribution guards enforce cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-pump-prod-"));
    try {
      const nowRef = { ms: NOW };
      const brakePath = join(dir, "brake.json");
      await writeFile(brakePath, JSON.stringify({ paused: false, consecutiveDiscards: 0 }));

      const configRef = {
        cfg: parseSmartRouterConfig({
          policy: { expiringWindowHours: 48 },
          recovery: {
            enabled: true,
            quotaRebound: {
              enabled: true,
              managerWakeEnabled: true,
              qualityBrakePath: brakePath,
              managerTargets: [{ botMatch: "Manager", agentId: "bot-manager-1" }],
              expiringPump: {
                enabled: true,
                minSubscriptionRemainingPct: 15,
                baseCooldownMinutes: 90,
                idleBackoffMinutes: 360,
                minIdleMinutes: 10,
                activityObserveMinutes: 20,
              },
            },
          },
        }),
      };

      const env = makePumpHarness({ dir, nowRef, configRef });
      const fixedReset = NOW + 24 * HOUR;
      const tick = async (seq: number, opts?: { fiveHourUsedPct?: number }) => {
        const fhUsed = opts?.fiveHourUsedPct ?? 10;
        env.seedBotHealthy(nowRef.ms - 5_000, seq);
        env.seedEvidence(
          makeObs({
            provider: "claude",
            accountKey: "acct:claude-1",
            probeId: `p-${seq}`,
            refreshSeq: seq,
            observedAtMs: nowRef.ms - 5_000,
            windows: [
              { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 20, remainingPct: 80, resetsAtMs: fixedReset, durationSeconds: 604800 },
              { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: fhUsed, remainingPct: 100 - fhUsed, resetsAtMs: nowRef.ms + 3 * HOUR, durationSeconds: 18000 },
            ],
          }),
        );
        env.coordinator.onRefreshCycle(
          {
            source: "base",
            refreshSeq: seq,
            nowMs: nowRef.ms,
            failed: false,
            refreshedProviders: new Set(["claude"]),
            samples: env.usageCache.peekAllLatestEvidence(),
          },
          env.paseo,
        );
        await env.coordinator.flushForTest();
      };

      try {
        // Empty `{}` quality brake file fails closed (M3).
        await writeFile(brakePath, "{}");
        await tick(1);
        nowRef.ms = NOW + 3 * MIN;
        await tick(2);
        expect(env.sentMessages).toHaveLength(0);

        // Short-window >= 85% blocks even when brake is restored!
        await writeFile(brakePath, JSON.stringify({ paused: false, consecutiveDiscards: 0 }));
        nowRef.ms = NOW + 6 * MIN;
        await tick(3, { fiveHourUsedPct: 86 });
        nowRef.ms = NOW + 9 * MIN;
        await tick(4, { fiveHourUsedPct: 86 });
        expect(env.sentMessages).toHaveLength(0);

        // Healthy short-window + open quality brake -> 2-cycle confirmation fires at t=15m!
        nowRef.ms = NOW + 12 * MIN;
        await tick(5);
        expect(env.sentMessages).toHaveLength(0);
        nowRef.ms = NOW + 15 * MIN;
        await tick(6);
        expect(env.sentMessages).toHaveLength(1);

        // Unrelated unparented worker without pumpMessageId must NOT shorten 6h backoff!
        env.localAgents.set("human-task-1", {
          id: "human-task-1",
          provider: "claude",
          status: "running",
          activeTurn: { turnId: "t-human" },
          createdAt: new Date(NOW + 16 * MIN).toISOString(),
          archivedAt: null,
          internal: false,
          labels: {},
          metadata: {},
        });
        nowRef.ms = NOW + 17 * MIN;
        await tick(7);
        const stillAwaiting = JSON.parse(await readFile(join(dir, "expiring-pump-state.json"), "utf8"));
        expect(stillAwaiting.targets["pa:bot-manager-1"]?.lastWakeStatus).toBe("awaiting_outcome");

        // Manager spawns an attributable worker (`parentAgentId: "bot-manager-1"`) -> settles `productive`, shortens cooldown from 360m to 90m!
        env.localAgents.set("new-worker-1", {
          id: "new-worker-1",
          provider: "claude",
          status: "running",
          parentAgentId: "bot-manager-1",
          activeTurn: { turnId: "t-1" },
          createdAt: new Date(NOW + 18 * MIN).toISOString(),
          archivedAt: null,
          internal: false,
          labels: {},
          metadata: {},
        });
        nowRef.ms = NOW + 19 * MIN;
        await tick(8);
        const prodState = JSON.parse(await readFile(join(dir, "expiring-pump-state.json"), "utf8"));
        expect(prodState.targets["pa:bot-manager-1"]?.lastWakeStatus).toBe("productive");
        expect(prodState.targets["pa:bot-manager-1"]?.cooldownUntilMs).toBe(NOW + 15 * MIN + 90 * MIN);

        // Inside 90m cooldown (t=100m), pump stays SILENT!
        nowRef.ms = NOW + 100 * MIN;
        await tick(9);
        expect(env.sentMessages).toHaveLength(1);

        // Past 90m cooldown (t=110m -> 2-cycle confirmed after 90m), next wave fires EVEN WHILE new-worker-1 is STILL running!
        nowRef.ms = NOW + 110 * MIN;
        await tick(10);
        expect(env.sentMessages).toHaveLength(2);
      } finally {
        env.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("H5 & H6 & H7: expiring pools pump despite peer activity while preserving bidirectional rebound guard, transport uncertain 6h backoff, corrupt state isolation & confirmation expiry", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-pump-2host-"));
    try {
      const nowRef = { ms: NOW };
      const configRef = {
        cfg: parseSmartRouterConfig({
          policy: { expiringWindowHours: 48 },
          cluster: { enabled: true },
          recovery: {
            enabled: true,
            quotaRebound: {
              enabled: true,
              managerWakeEnabled: true,
              managerTargets: [{ botMatch: "Manager", agentId: "bot-manager-1" }],
              expiringPump: {
                enabled: true,
                minSubscriptionRemainingPct: 15,
                minIdleMinutes: 0,
                baseCooldownMinutes: 90,
                idleBackoffMinutes: 360,
                respectPeerBusyForSharedFamilies: true,
              },
            },
          },
        }),
      };

      // Peer compute host disables Claude and has an agent waiting on a child -> shared Codex suppressed, local-only Claude ALLOWED (H5, Finding #8)!
      const env = makePumpHarness({
        dir,
        nowRef,
        configRef,
        peerHosts: [
          {
            serverId: "srv-peer-compute",
            label: "Compute Host",
            state: "ready",
            runningAgents: 0,
            disabledFamilies: ["claude"],
            agents: [
              {
                id: "peer-waiting-task",
                status: "idle",
                waitingOn: 1,
                archivedAt: null,
                internal: false,
                background: true,
                createdAt: new Date(NOW - 10 * MIN).toISOString(),
              },
            ],
          },
        ],
      });

      try {
        for (let seq = 1; seq <= 2; seq += 1) {
          nowRef.ms = NOW + (seq - 1) * 3 * MIN;
          env.seedBotHealthy(nowRef.ms - 5_000, seq);
          env.seedEvidence(
            makeObs({
              provider: "claude",
              accountKey: "acct:claude-local",
              probeId: `p-c-${seq}`,
              refreshSeq: seq,
              observedAtMs: nowRef.ms - 5_000,
              windows: [
                { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 15, remainingPct: 85, resetsAtMs: nowRef.ms + 24 * HOUR, durationSeconds: 604800 },
                { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 10, remainingPct: 90, resetsAtMs: nowRef.ms + 3 * HOUR, durationSeconds: 18000 },
              ],
            }),
          );
          env.seedEvidence(
            makeObs({
              provider: "codex",
              accountKey: "acct:codex-shared",
              probeId: `p-x-${seq}`,
              refreshSeq: seq,
              observedAtMs: nowRef.ms - 5_000,
              windows: [
                { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 15, remainingPct: 85, resetsAtMs: nowRef.ms + 24 * HOUR, durationSeconds: 604800 },
                { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 10, remainingPct: 90, resetsAtMs: nowRef.ms + 3 * HOUR, durationSeconds: 18000 },
              ],
            }),
          );
          env.coordinator.onRefreshCycle(
            {
              source: "base",
              refreshSeq: seq,
              nowMs: nowRef.ms,
              failed: false,
              refreshedProviders: new Set(["claude", "codex"]),
              samples: env.usageCache.peekAllLatestEvidence(),
            },
            env.paseo,
          );
          await env.coordinator.flushForTest();
        }

        expect(env.sentMessages).toHaveLength(1);
        expect(env.sentMessages[0]!.text).toContain("`claude`");
        expect(env.sentMessages[0]!.text).toContain("`codex`");

        // Bidirectional H6 check: a confirmed quota_rebound arriving right after expiring_pump is suppressed!
        const rBase = nowRef.ms;
        await env.coordinator.observeSamples(
          [
            makeObs({
              provider: "claude",
              accountKey: "acct:claude-local",
              probeId: "rb-1",
              refreshSeq: 10,
              observedAtMs: rBase + 10_000,
              windows: [
                { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 90, remainingPct: 10, resetsAtMs: NOW + 24 * HOUR, durationSeconds: 604800 },
                { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 10, remainingPct: 90, resetsAtMs: rBase + 3 * HOUR, durationSeconds: 18000 },
              ],
            }),
          ],
          env.paseo,
          rBase + 15_000,
        );
        await env.coordinator.observeSamples(
          [
            makeObs({
              provider: "claude",
              accountKey: "acct:claude-local",
              probeId: "rb-2",
              refreshSeq: 11,
              observedAtMs: rBase + 20_000,
              windows: [
                { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 91, remainingPct: 9, resetsAtMs: NOW + 24 * HOUR, durationSeconds: 604800 },
                { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 10, remainingPct: 90, resetsAtMs: rBase + 3 * HOUR, durationSeconds: 18000 },
              ],
            }),
          ],
          env.paseo,
          rBase + 25_000,
        );
        await env.coordinator.observeSamples(
          [
            makeObs({
              provider: "claude",
              accountKey: "acct:claude-local",
              probeId: "rb-3",
              refreshSeq: 12,
              observedAtMs: rBase + 30_000,
              windows: [
                { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 10, remainingPct: 90, resetsAtMs: NOW + 24 * HOUR, durationSeconds: 604800 },
                { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 10, remainingPct: 90, resetsAtMs: rBase + 3 * HOUR, durationSeconds: 18000 },
              ],
            }),
          ],
          env.paseo,
          rBase + 35_000,
        );
        await env.coordinator.observeSamples(
          [
            makeObs({
              provider: "claude",
              accountKey: "acct:claude-local",
              probeId: "rb-4",
              refreshSeq: 13,
              observedAtMs: rBase + 40_000,
              windows: [
                { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 10, remainingPct: 90, resetsAtMs: NOW + 24 * HOUR, durationSeconds: 604800 },
                { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 10, remainingPct: 90, resetsAtMs: rBase + 3 * HOUR, durationSeconds: 18000 },
              ],
            }),
          ],
          env.paseo,
          rBase + 45_000,
        );
        await env.coordinator.flushForTest();
        // Still only 1 message total (quota_rebound saw pump's awaiting_outcome & cooldown!).
        expect(env.sentMessages).toHaveLength(1);

        // Transport error marks delivery `uncertain` and keeps 6h conservative backoff (H7).
        const errDir = await mkdtemp(join(dir, "err-"));
        const errNow = { ms: NOW };
        const envErr = makePumpHarness({
          dir: errDir,
          nowRef: errNow,
          configRef,
          sendBotError: new Error("socket closed"),
        });
        try {
          for (let seq = 1; seq <= 3; seq += 1) {
            errNow.ms = NOW + (seq - 1) * 3 * MIN;
            envErr.seedBotHealthy(errNow.ms - 5_000, seq);
            envErr.seedEvidence(
              makeObs({
                provider: "claude",
                accountKey: "acct:claude-err",
                probeId: `pe-${seq}`,
                refreshSeq: seq,
                observedAtMs: errNow.ms - 5_000,
                windows: [
                  { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 15, remainingPct: 85, resetsAtMs: NOW + 24 * HOUR, durationSeconds: 604800 },
                  { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 10, remainingPct: 90, resetsAtMs: errNow.ms + 3 * HOUR, durationSeconds: 18000 },
                ],
              }),
            );
            envErr.coordinator.onRefreshCycle(
              {
                source: "base",
                refreshSeq: seq,
                nowMs: errNow.ms,
                failed: false,
                refreshedProviders: new Set(["claude"]),
                samples: envErr.usageCache.peekAllLatestEvidence(),
              },
              envErr.paseo,
            );
            await envErr.coordinator.flushForTest();
          }
          const errState = JSON.parse(await readFile(join(errDir, "expiring-pump-state.json"), "utf8"));
          const deliveries = Object.values(errState.deliveries) as Array<{ status: string }>;
          expect(deliveries).toHaveLength(1);
          expect(deliveries[0]?.status).toBe("uncertain");
          expect(errState.targets["pa:bot-manager-1"]?.cooldownUntilMs).toBeGreaterThanOrEqual(
            NOW + 3 * MIN + 360 * MIN,
          );
        } finally {
          envErr.dispose();
        }

        // Corrupt state file (invalid JSON OR partial delivery-without-target state, Finding #10) pauses pump cleanly.
        const corruptDir = await mkdtemp(join(dir, "corrupt-"));
        await writeFile(join(corruptDir, "expiring-pump-state.json"), "{broken json");
        const partialDir = await mkdtemp(join(dir, "partial-"));
        await writeFile(
          join(partialDir, "expiring-pump-state.json"),
          JSON.stringify({
            version: 1,
            lastIdleCheckAtMs: NOW - MIN,
            lastActiveAtMs: null,
            confirmations: {},
            deliveries: {
              "pump:pa:bot-manager-1:1": {
                status: "confirmed",
                targetKey: "pa:bot-manager-1",
                messageId: "msg-1",
                claimedAtMs: NOW - 5 * MIN,
                confirmedAtMs: NOW - 5 * MIN,
              },
            },
            targets: {},
          }),
        );
        for (const badDir of [corruptDir, partialDir]) {
          const envBad = makePumpHarness({ dir: badDir, nowRef: { ms: NOW }, configRef });
          try {
            for (let seq = 1; seq <= 2; seq += 1) {
              envBad.seedBotHealthy(NOW + seq * MIN - 5_000, seq);
              envBad.seedEvidence(
                makeObs({
                  provider: "claude",
                  accountKey: "acct:claude-c",
                  probeId: `pc-${seq}`,
                  refreshSeq: seq,
                  observedAtMs: NOW + seq * MIN - 5_000,
                  windows: [
                    { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 15, remainingPct: 85, resetsAtMs: NOW + 24 * HOUR, durationSeconds: 604800 },
                    { windowId: "five_hour", label: "5h", windowKind: "session", usedPct: 10, remainingPct: 90, resetsAtMs: NOW + 3 * HOUR, durationSeconds: 18000 },
                  ],
                }),
              );
              envBad.coordinator.onRefreshCycle(
                {
                  source: "base",
                  refreshSeq: seq,
                  nowMs: NOW + seq * MIN,
                  failed: false,
                  refreshedProviders: new Set(["claude"]),
                  samples: envBad.usageCache.peekAllLatestEvidence(),
                },
                envBad.paseo,
              );
              await envBad.coordinator.flushForTest();
            }
            expect(envBad.sentMessages).toHaveLength(0);
          } finally {
            envBad.dispose();
          }
        }

        // Finding #9: stale confirmation expires across a 67-minute outage (never wakes on first reading back).
        const gapStep = stepExpiringPumpConfirmations({
          existing: new Map([
            [
              "sub:claude:acct:claude-local:weekly",
              {
                firstObservedAtMs: NOW - 70 * MIN,
                firstRefreshSeq: 1,
                firstProbeId: "old-1",
                lastObservedAtMs: NOW - 67 * MIN,
                lastRefreshSeq: 2,
                lastProbeId: "old-2",
                resetsAtMs: NOW + 24 * HOUR,
                confirmed: true,
              },
            ],
          ]),
          candidates: [
            {
              kind: "subscription_expiring",
              candidateKey: "sub:claude:acct:claude-local:weekly",
              provider: "claude",
              accountKey: "acct:claude-local",
              baseFamily: "claude",
              modelFamily: "anthropic",
              windowId: "weekly",
              windowKind: "weekly",
              usedPct: 15,
              remainingPct: 85,
              resetsAtMs: NOW + 24 * HOUR,
              hoursToReset: 24,
              burnUrgency: 3.5,
              shortWindowUsedPct: 10,
              observedAtMs: NOW - 5_000,
              refreshSeq: 3,
              probeId: "fresh-1",
            },
          ],
          refreshedProviders: new Set(["claude"]),
          nowMs: NOW,
        });
        expect(gapStep.confirmed).toHaveLength(0);
        expect(gapStep.next.get("sub:claude:acct:claude-local:weekly")?.confirmed).toBe(false);
      } finally {
        env.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Antigravity 3p rolling_timer_unactivated: mutual exclusivity, cross-restart confirm, headroom/peer/no-credits guards, cross-target Flow+AMIO dedup, and attributable backoff (F1/F5/F6/F7/F8/F10)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-pump-3p-unact-"));
    try {
      const policy = parseSmartRouterConfig({}).policy;
      const pumpPolicy = parseSmartRouterConfig({}).recovery.quotaRebound.expiringPump;

      // 1) F5 & F10 pure invariants: future 3p-weekly + 100% unstarted 3p-5h emits ONLY
      // `rolling_timer_unactivated` (never `subscription_expiring`); Gemini-only live report or
      // non-Anthropic catalog blocks emission; cross-restart seq 521 -> 1 confirms with new probeId.
      const unactivatedSample: ProviderObservationEvidence = makeObs({
        provider: "antigravity",
        accountKey: "agy:acct-3p-unact",
        sourceKind: "antigravity",
        probeId: "p-unact-1",
        refreshSeq: 521,
        observedAtMs: NOW - 2 * MIN,
        windows: [
          { windowId: "gemini-weekly", label: "Gemini Weekly", windowKind: "weekly", modelPool: "gemini", usedPct: 20, remainingPct: 80, resetsAtMs: NOW + 120 * HOUR, durationSeconds: 604800 },
          { windowId: "gemini-5h", label: "Gemini 5h", windowKind: "session", modelPool: "gemini", usedPct: 10, remainingPct: 90, resetsAtMs: NOW + 3 * HOUR, durationSeconds: 18000 },
          { windowId: "3p-weekly", label: "3p Weekly", windowKind: "weekly", modelPool: "3p", usedPct: 0, remainingPct: 100, resetsAtMs: NOW + 12 * HOUR, durationSeconds: 604800 },
          { windowId: "3p-5h", label: "3p 5h", windowKind: "session", modelPool: "3p", usedPct: 0, remainingPct: 100, resetsAtMs: null, durationSeconds: 18000 },
        ],
      });
      const matchingReport: NormalizedUsageReport = {
        sourceId: "antigravity",
        status: "available",
        planLabel: null,
        observedAt: new Date(NOW - 2 * MIN).toISOString(),
        windows: unactivatedSample.windows.map((w) => ({
          id: w.windowId,
          label: w.label,
          usedPct: w.usedPct,
          remainingPct: w.remainingPct,
          resetsAt: w.resetsAtMs ? new Date(w.resetsAtMs).toISOString() : null,
          durationSeconds: w.durationSeconds,
        })),
        balances: [],
      };
      const geminiOnlyReport: NormalizedUsageReport = {
        ...matchingReport,
        windows: matchingReport.windows.filter((w) => w.id.startsWith("gemini-")),
      };

      const pureCands = evaluateExpiringPumpCandidates({
        samples: [unactivatedSample],
        reports: [matchingReport],
        policy,
        pumpPolicy,
        supportedModelsByProvider: new Map([["antigravity", ["gemini-4-neon", "claude-opus-5-5"]]]),
        nowMs: NOW,
      });
      expect(pureCands.map((c) => c.kind)).toEqual(["rolling_timer_unactivated"]);

      // F10: Live Gemini-only report or Gemini-only catalog must NOT emit 3p candidate.
      expect(
        evaluateExpiringPumpCandidates({
          samples: [unactivatedSample],
          reports: [geminiOnlyReport],
          policy,
          pumpPolicy,
          supportedModelsByProvider: new Map([["antigravity", ["gemini-4-neon", "claude-opus-5-5"]]]),
          nowMs: NOW,
        }),
      ).toEqual([]);
      expect(
        evaluateExpiringPumpCandidates({
          samples: [unactivatedSample],
          reports: [matchingReport],
          policy,
          pumpPolicy,
          supportedModelsByProvider: new Map([["antigravity", ["gemini-4-neon"]]]),
          nowMs: NOW,
        }),
      ).toEqual([]);

      // F5: Cross-restart confirmation (persisted refreshSeq 521 -> restarted refreshSeq 1 + distinct probeId).
      const s1 = stepExpiringPumpConfirmations({
        existing: new Map(),
        candidates: pureCands,
        refreshedProviders: new Set(["antigravity"]),
        nowMs: NOW - 2 * MIN,
      });
      expect(s1.confirmed).toEqual([]);
      const s2 = stepExpiringPumpConfirmations({
        existing: s1.next,
        candidates: [{ ...pureCands[0]!, probeId: "p-unact-after-restart", refreshSeq: 1, observedAtMs: NOW }],
        refreshedProviders: new Set(["antigravity"]),
        nowMs: NOW,
      });
      expect(s2.confirmed).toHaveLength(1);

      // 2) Full coordinator E2E: Flow + AMIO targets, existing busy Codex agent on local (< maxRunningAgents),
      // online peer M6 running Runner.Worker (busy_process) + unrelated Codex task -> wakes Flow ONCE,
      // never duplicates to AMIO across cycles/restart, and old Codex does NOT shorten 6h backoff (F6/F7/F8).
      const nowRef = { ms: NOW };
      const cfg = parseSmartRouterConfig({
        cluster: { enabled: true, maxRunningAgents: 3, maxCpuBusyPct: 80 },
        recovery: {
          enabled: true,
          quotaRebound: {
            enabled: true,
            managerWakeEnabled: true,
            managerTargets: [
              { botMatch: "Flow", agentId: "bot-flow" },
              { botMatch: "AMIO", agentId: "bot-amio" },
            ],
            expiringPump: { enabled: true, minIdleMinutes: 10, baseCooldownMinutes: 90, idleBackoffMinutes: 360 },
          },
        },
      });
      const flowBot = {
        id: "bot-flow",
        workspaceId: "ws-flow",
        provider: "antigravity",
        model: "gemini-4-neon",
        status: "idle",
        title: "Flow",
        cwd: "/tmp/flow",
        archivedAt: null,
        background: false,
        internal: false,
        activeTurn: null,
        labels: { "personal-assistants.bot-id": "flow" },
        metadata: { "personal-assistants.bot-id": "flow" },
      };
      const amioBot = {
        id: "bot-amio",
        workspaceId: "ws-amio",
        provider: "antigravity",
        model: "gemini-4-neon",
        status: "idle",
        title: "AMIO",
        cwd: "/tmp/amio",
        archivedAt: null,
        background: false,
        internal: false,
        activeTurn: null,
        labels: { "personal-assistants.bot-id": "amio" },
        metadata: { "personal-assistants.bot-id": "amio" },
      };
      const oldBusyCodex = {
        id: "existing-codex-1",
        workspaceId: "ws-work",
        provider: "codex",
        model: "gpt-6.3-astra",
        status: "running",
        activeTurn: { turnId: "old-t1" },
        createdAt: new Date(NOW - 30 * MIN).toISOString(),
        updatedAt: new Date(NOW - 20 * MIN).toISOString(),
        archivedAt: null,
        internal: false,
        labels: {},
        metadata: {},
      };
      let agyNoCreditsAllowed = false;
      const env = makePumpHarness({
        dir,
        nowRef,
        configRef: { cfg },
        botAgent: flowBot,
        localAgents: [amioBot, oldBusyCodex],
        peerHosts: [
          {
            serverId: "srv-m6",
            label: "M6",
            state: "busy_process",
            runningAgents: 1,
            agents: [
              {
                id: "m6-codex-ci",
                provider: "codex",
                model: "gpt-6.3-astra",
                status: "running",
                activeTurn: { turnId: "ci-1" },
                createdAt: new Date(NOW - 10 * MIN).toISOString(),
                updatedAt: new Date(NOW - 5 * MIN).toISOString(),
                archivedAt: null,
                internal: false,
                labels: {},
                metadata: {},
              },
            ],
          },
        ],
        checkAntigravityNoCredits: async () => agyNoCreditsAllowed,
      });

      const emit3pTick = async (seq: number, unactivated = true) => {
        const obs = nowRef.ms - 5_000;
        env.seedEvidence(
          makeObs({
            provider: "antigravity",
            accountKey: "agy:shared-account",
            sourceKind: "antigravity",
            probeId: `agy-3p-${seq}`,
            refreshSeq: seq,
            observedAtMs: obs,
            windows: [
              { windowId: "gemini-weekly", label: "Gemini Weekly", windowKind: "weekly", modelPool: "gemini", usedPct: 20, remainingPct: 80, resetsAtMs: obs + 120 * HOUR, durationSeconds: 604800 },
              { windowId: "gemini-5h", label: "Gemini 5h", windowKind: "session", modelPool: "gemini", usedPct: 10, remainingPct: 90, resetsAtMs: obs + 3 * HOUR, durationSeconds: 18000 },
              unactivated
                ? { windowId: "3p-weekly", label: "3p Weekly", windowKind: "weekly", modelPool: "3p", usedPct: 0, remainingPct: 100, resetsAtMs: null, durationSeconds: 604800, fiveHourDisabled: true }
                : { windowId: "3p-weekly", label: "3p Weekly", windowKind: "weekly", modelPool: "3p", usedPct: 3, remainingPct: 97, resetsAtMs: obs + 168 * HOUR, durationSeconds: 604800 },
              ...(unactivated
                ? []
                : [{ windowId: "3p-5h", label: "3p 5h", windowKind: "session" as const, modelPool: "3p" as const, usedPct: 5, remainingPct: 95, resetsAtMs: obs + 5 * HOUR, durationSeconds: 18000 }]),
            ],
          }),
        );
        await env.coordinator.onRefreshCycle(
          {
            source: "antigravity",
            refreshSeq: seq,
            nowMs: nowRef.ms,
            failed: false,
            refreshedProviders: new Set(["antigravity"]),
            samples: [],
          },
          env.paseo,
        );
        await env.coordinator.flushForTest();
      };

      try {
        // F1: While useG1Credits:false is NOT verified, 2 cycles confirm candidate yet ZERO wakeups send.
        await emit3pTick(1);
        nowRef.ms += 6 * MIN;
        await emit3pTick(2);
        expect(env.sentMessages).toHaveLength(0);

        // Enable verified useG1Credits:false -> Flow wakes ONCE despite busy Codex + M6 Runner.Worker!
        agyNoCreditsAllowed = true;
        nowRef.ms += 6 * MIN;
        await emit3pTick(3);
        expect(env.sentMessages).toHaveLength(1);
        expect(env.sentMessages[0]!.agentId).toBe("bot-flow");
        expect(env.sentMessages[0]!.text).toContain("严禁发送空跑 ping");

        // F8: Next cycle MUST NOT duplicate to AMIO!
        nowRef.ms += 6 * MIN;
        await emit3pTick(4);
        expect(env.sentMessages).toHaveLength(1);

        // F7: Pre-existing busy Codex agent MUST NOT shorten Flow's 6h backoff; after observeDeadline -> no_new_work (360m).
        nowRef.ms += 30 * MIN;
        await emit3pTick(5);
        expect(env.sentMessages).toHaveLength(1);
        const disk = persistedExpiringPumpStateSchema.parse(
          JSON.parse(await readFile(join(dir, "expiring-pump-state.json"), "utf8")),
        );
        expect(disk.targets["pa:bot-flow"]?.lastWakeStatus).toBe("no_new_work");
        expect(disk.targets["pa:bot-flow"]?.cooldownUntilMs).toBe(NOW + 12 * MIN + 360 * MIN);
        expect(disk.targets["pa:bot-amio"]).toBeUndefined();

        // F8 across restart: restarted coordinator STILL suppresses AMIO during Flow's 6h backoff!
        env.coordinator.dispose();
        const restarted = env.createCoordinator();
        nowRef.ms += 60 * MIN;
        await restarted.onRefreshCycle(
          {
            source: "antigravity",
            refreshSeq: 1,
            nowMs: nowRef.ms,
            failed: false,
            refreshedProviders: new Set(["antigravity"]),
            samples: [],
          },
          env.paseo,
        );
        await restarted.flushForTest();
        expect(env.sentMessages).toHaveLength(1);

        // F7 positive path: after 6h backoff expires, next wake settles `productive` (90m) ONLY when
        // fresh evidence confirms the 3p timer ignited (or a new real 3p agent starts).
        nowRef.ms = NOW + 12 * MIN + 365 * MIN;
        const obsWake2 = nowRef.ms - 5_000;
        env.seedEvidence(
          makeObs({
            provider: "antigravity",
            accountKey: "agy:shared-account",
            sourceKind: "antigravity",
            probeId: "agy-3p-wake2-1",
            refreshSeq: 2,
            observedAtMs: obsWake2,
            windows: [
              { windowId: "gemini-weekly", label: "Gemini Weekly", windowKind: "weekly", modelPool: "gemini", usedPct: 20, remainingPct: 80, resetsAtMs: obsWake2 + 120 * HOUR, durationSeconds: 604800 },
              { windowId: "gemini-5h", label: "Gemini 5h", windowKind: "session", modelPool: "gemini", usedPct: 10, remainingPct: 90, resetsAtMs: obsWake2 + 3 * HOUR, durationSeconds: 18000 },
              { windowId: "3p-weekly", label: "3p Weekly", windowKind: "weekly", modelPool: "3p", usedPct: 0, remainingPct: 100, resetsAtMs: null, durationSeconds: 604800, fiveHourDisabled: true },
            ],
          }),
        );
        await restarted.onRefreshCycle(
          { source: "antigravity", refreshSeq: 2, nowMs: nowRef.ms, failed: false, refreshedProviders: new Set(["antigravity"]), samples: [] },
          env.paseo,
        );
        await restarted.flushForTest();
        nowRef.ms += 5 * MIN;
        const obsWake2b = nowRef.ms - 5_000;
        env.seedEvidence(
          makeObs({
            provider: "antigravity",
            accountKey: "agy:shared-account",
            sourceKind: "antigravity",
            probeId: "agy-3p-wake2-2",
            refreshSeq: 3,
            observedAtMs: obsWake2b,
            windows: [
              { windowId: "gemini-weekly", label: "Gemini Weekly", windowKind: "weekly", modelPool: "gemini", usedPct: 20, remainingPct: 80, resetsAtMs: obsWake2b + 120 * HOUR, durationSeconds: 604800 },
              { windowId: "gemini-5h", label: "Gemini 5h", windowKind: "session", modelPool: "gemini", usedPct: 10, remainingPct: 90, resetsAtMs: obsWake2b + 3 * HOUR, durationSeconds: 18000 },
              { windowId: "3p-weekly", label: "3p Weekly", windowKind: "weekly", modelPool: "3p", usedPct: 0, remainingPct: 100, resetsAtMs: null, durationSeconds: 604800, fiveHourDisabled: true },
            ],
          }),
        );
        await restarted.onRefreshCycle(
          { source: "antigravity", refreshSeq: 3, nowMs: nowRef.ms, failed: false, refreshedProviders: new Set(["antigravity"]), samples: [] },
          env.paseo,
        );
        await restarted.flushForTest();
        expect(env.sentMessages).toHaveLength(2);
        const secondWakeAt = nowRef.ms;

        // Fresh evidence proves 3p rolling timer ignited (usedPct: 3%, 7d reset set) -> settles `productive` (90m)!
        nowRef.ms += 6 * MIN;
        const obsIgnited = nowRef.ms - 2_000;
        env.seedEvidence(
          makeObs({
            provider: "antigravity",
            accountKey: "agy:shared-account",
            sourceKind: "antigravity",
            probeId: "agy-3p-ignited",
            refreshSeq: 4,
            observedAtMs: obsIgnited,
            windows: [
              { windowId: "gemini-weekly", label: "Gemini Weekly", windowKind: "weekly", modelPool: "gemini", usedPct: 20, remainingPct: 80, resetsAtMs: obsIgnited + 120 * HOUR, durationSeconds: 604800 },
              { windowId: "gemini-5h", label: "Gemini 5h", windowKind: "session", modelPool: "gemini", usedPct: 10, remainingPct: 90, resetsAtMs: obsIgnited + 3 * HOUR, durationSeconds: 18000 },
              { windowId: "3p-weekly", label: "3p Weekly", windowKind: "weekly", modelPool: "3p", usedPct: 3, remainingPct: 97, resetsAtMs: obsIgnited + 168 * HOUR, durationSeconds: 604800 },
              { windowId: "3p-5h", label: "3p 5h", windowKind: "session", modelPool: "3p", usedPct: 5, remainingPct: 95, resetsAtMs: obsIgnited + 5 * HOUR, durationSeconds: 18000 },
            ],
          }),
        );
        await restarted.onRefreshCycle(
          { source: "antigravity", refreshSeq: 4, nowMs: nowRef.ms, failed: false, refreshedProviders: new Set(["antigravity"]), samples: [] },
          env.paseo,
        );
        await restarted.flushForTest();
        const afterIgnited = persistedExpiringPumpStateSchema.parse(
          JSON.parse(await readFile(join(dir, "expiring-pump-state.json"), "utf8")),
        );
        expect(afterIgnited.targets["pa:bot-flow"]?.lastWakeStatus).toBe("productive");
        expect(afterIgnited.targets["pa:bot-flow"]?.cooldownUntilMs).toBe(secondWakeAt + 90 * MIN);
        restarted.dispose();
      } finally {
        env.dispose();
      }

      // 3) F6 negative guards: active peer 3p agent, failed peer read, and high local CPU all suppress cleanly.
      for (const variant of ["peer_3p_active", "peer_unreachable", "local_cpu_high"] as const) {
        const subDir = await mkdtemp(join(dir, `${variant}-`));
        const subNow = { ms: NOW };
        const subEnv = makePumpHarness({
          dir: subDir,
          nowRef: subNow,
          configRef: { cfg },
          botAgent: flowBot,
          localCpuBusyPct: variant === "local_cpu_high" ? 95 : 15,
          peerClientFail: variant === "peer_unreachable",
          peerHosts: [
            {
              serverId: "srv-m6",
              label: "M6",
              state: "ready",
              agents:
                variant === "peer_3p_active"
                  ? [
                      {
                        id: "m6-agy-3p",
                        provider: "antigravity",
                        model: "claude-opus-5-5",
                        status: "running",
                        activeTurn: { turnId: "t-3p" },
                        createdAt: new Date(NOW - 2 * MIN).toISOString(),
                        updatedAt: new Date(NOW - MIN).toISOString(),
                        archivedAt: null,
                        internal: false,
                        labels: {},
                        metadata: {},
                      },
                    ]
                  : [],
            },
          ],
          checkAntigravityNoCredits: async () => true,
        });
        try {
          for (let seq = 1; seq <= 2; seq += 1) {
            if (seq > 1) subNow.ms += 6 * MIN;
            const obs = subNow.ms - 5_000;
            subEnv.seedEvidence(
              makeObs({
                provider: "antigravity",
                accountKey: "agy:shared-account",
                sourceKind: "antigravity",
                probeId: `g-${variant}-${seq}`,
                refreshSeq: seq,
                observedAtMs: obs,
                windows: [
                  { windowId: "gemini-weekly", label: "Gemini Weekly", windowKind: "weekly", modelPool: "gemini", usedPct: 20, remainingPct: 80, resetsAtMs: obs + 120 * HOUR, durationSeconds: 604800 },
                  { windowId: "gemini-5h", label: "Gemini 5h", windowKind: "session", modelPool: "gemini", usedPct: 10, remainingPct: 90, resetsAtMs: obs + 3 * HOUR, durationSeconds: 18000 },
                  { windowId: "3p-weekly", label: "3p Weekly", windowKind: "weekly", modelPool: "3p", usedPct: 0, remainingPct: 100, resetsAtMs: null, durationSeconds: 604800, fiveHourDisabled: true },
                ],
              }),
            );
            await subEnv.coordinator.onRefreshCycle(
              { source: "antigravity", refreshSeq: seq, nowMs: subNow.ms, failed: false, refreshedProviders: new Set(["antigravity"]), samples: [] },
              subEnv.paseo,
            );
            await subEnv.coordinator.flushForTest();
          }
          expect(subEnv.sentMessages).toEqual([]);
        } finally {
          subEnv.dispose();
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

for (const outcome of ["partner", "subscription", "settings reload", "disposal"] as const) {
  test(`pump persists only the final claim before delivery or rolls back on cancellation: ${outcome}`, async () => {
    const keepPartner = outcome !== "subscription";
    const dir = await mkdtemp(join(tmpdir(), "pump-final-"));
    const nowRef = { ms: NOW };
    const cfg = parseSmartRouterConfig({
      policy: { expiringWindowHours: 48 },
      recovery: { enabled: true, quotaRebound: {
        enabled: true, managerWakeEnabled: true,
        managerTargets: [{ botMatch: "Manager", agentId: "bot-manager-1" }],
        expiringPump: { enabled: true, minIdleMinutes: 0, idleBackoffMinutes: 360, baseCooldownMinutes: 90 },
      } },
    });
    const key = "pa:bot-manager-1";
    const readPump = async () => JSON.parse(await readFile(join(dir, "expiring-pump-state.json"), "utf8"));
    let claimed = "";
    let atSend;
    let canceled = false;
    const env = makePumpHarness({
      dir, nowRef, configRef: { cfg },
      isSettingsUsable: () => {
        if (claimed && !canceled && (outcome === "settings reload" || outcome === "disposal")) {
          const state = JSON.parse(readFileSync(join(dir, "expiring-pump-state.json"), "utf8"));
          if (state.targets[key]?.lastCandidateSummary !== claimed) {
            canceled = true;
            if (outcome === "disposal") env.coordinator.dispose();
          }
        }
        return !canceled;
      },
      onBotRefresh: async () => {
        const target = (await readPump()).targets[key];
        if (!target || claimed) return;
        claimed = target.lastCandidateSummary;
        if (keepPartner) env.evidenceOverlay.delete("codex");
        else env.seedBotHealthy(nowRef.ms, 3);
      },
      onSend: async () => { atSend = await readPump(); },
    });
    const tick = async (seq: number) => {
      env.coordinator.onRefreshCycle({
        source: "base", refreshSeq: seq, nowMs: nowRef.ms, failed: false,
        refreshedProviders: new Set(["antigravity", "codex"]), samples: env.usageCache.peekAllLatestEvidence(),
      }, env.paseo);
      await env.coordinator.flushForTest();
    };
    try {
      for (const seq of [1, 2]) {
        nowRef.ms += 3 * MIN;
        env.seedBotHealthy(nowRef.ms, seq);
        const bot = env.evidenceOverlay.get("antigravity")!;
        env.seedEvidence({ ...bot, windows: [...bot.windows, {
          windowId: "3p-weekly", label: "Partner", windowKind: "weekly", modelPool: "3p",
          usedPct: 0, remainingPct: 100, resetsAtMs: null, durationSeconds: 604800, fiveHourDisabled: true,
        }] });
        env.seedEvidence(makeObs({
          provider: "codex", probeId: `base-${seq}`, refreshSeq: seq, observedAtMs: nowRef.ms,
          windows: [
            { windowId: "weekly", label: "Weekly", windowKind: "weekly", usedPct: 40, remainingPct: 60,
              resetsAtMs: NOW + 24 * HOUR, durationSeconds: 604800 },
            { windowId: "five_hour", label: "Session", windowKind: "session", usedPct: 10, remainingPct: 90,
              resetsAtMs: NOW + 3 * HOUR, durationSeconds: 18000 },
          ],
        }));
        await tick(seq);
      }
      expect(claimed).toContain("unactivated:");
      expect(claimed).toContain("sub:codex:");
      if (outcome === "settings reload" || outcome === "disposal") {
        expect(canceled).toBe(true);
        expect(env.sentMessages).toHaveLength(0);
        const state = await readPump();
        expect(state.targets[key]).toBeUndefined();
        expect(state.deliveries).toEqual({});
        return;
      }
      expect(env.sentMessages).toHaveLength(1);
      const sent = env.sentMessages[0]!;
      expect(sent.text.includes("3p-weekly")).toBe(keepPartner);
      expect(sent.text.includes("codex")).toBe(!keepPartner);
      const target = atSend.targets[key];
      expect(target.lastCandidateSummary.includes("sub:codex:")).toBe(!keepPartner);
      expect(target.lastCandidateSummary.includes("unactivated:")).toBe(keepPartner);
      expect(target.lastWakeDeliveryKey.includes("unactivated:")).toBe(keepPartner);
      expect(Object.keys(atSend.deliveries)).toEqual([target.lastWakeDeliveryKey]);
      expect(atSend.deliveries[target.lastWakeDeliveryKey].messageId).toBe(sent.messageId);
      expect((await readPump()).deliveries[target.lastWakeDeliveryKey].status).toBe("confirmed");

      env.localAgents.set("new-worker", {
        id: "new-worker", provider: "codex", status: "running", parentAgentId: "bot-manager-1", activeTurn: { turnId: "turn" },
        createdAt: new Date(nowRef.ms + MIN).toISOString(), archivedAt: null, internal: false,
      });
      nowRef.ms += 2 * MIN;
      await tick(4);
      const settled = (await readPump()).targets[key];
      expect(settled.lastWakeStatus).toBe(keepPartner ? "awaiting_outcome" : "productive");
      expect(settled.cooldownUntilMs - settled.lastWakeAtMs).toBe((keepPartner ? 360 : 90) * MIN);
      expect(Array.isArray(settled.unactivatedKeys)).toBe(true);
      expect(settled.unactivatedKeys.some((k: string) => k.startsWith("unactivated:"))).toBe(keepPartner);
    } finally {
      env.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("F19: expiringPumpTargetStateSchema supports mixed-version v1 legacy records without structured arrays and v2 enriched records", async () => {
  const { persistedExpiringPumpStateSchema } = await import("../shared/quota-rebound");
  const v1 = persistedExpiringPumpStateSchema.parse({
    version: 1,
    targets: {
      "pa:bot-flow": {
        lastWakeAtMs: NOW - 10 * MIN,
        lastWakeDeliveryKey: "unactivated:antigravity:acct|pump:pa:bot-flow:1",
        lastCandidateSummary: "3p-settled,unactivated:antigravity:acct",
        cooldownUntilMs: NOW + 60 * MIN,
      },
    },
  });
  expect(v1.targets["pa:bot-flow"]?.settledPools).toBeUndefined();
  expect(v1.targets["pa:bot-flow"]?.unactivatedKeys).toBeUndefined();

  const v2 = persistedExpiringPumpStateSchema.parse({
    version: 1,
    targets: {
      "pa:bot-flow": {
        lastWakeAtMs: NOW - 10 * MIN,
        lastCandidateSummary: "3p-settled,unactivated:antigravity:acct",
        settledPools: ["better-paseo-antigravity:acct:3p"],
        unactivatedKeys: ["unactivated:antigravity:acct"],
        cooldownUntilMs: NOW + 60 * MIN,
      },
    },
  });
  expect(v2.targets["pa:bot-flow"]?.settledPools).toEqual(["better-paseo-antigravity:acct:3p"]);
  expect(v2.targets["pa:bot-flow"]?.unactivatedKeys).toEqual(["unactivated:antigravity:acct"]);
});
