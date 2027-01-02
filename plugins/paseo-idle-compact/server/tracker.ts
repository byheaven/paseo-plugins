import type {
  PluginHandlerContext,
  PluginHookAgent,
  PluginSettings,
  PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import {
  idleCompactSettings,
  normalizeEngine,
  type AutoOverride,
  type CompactionOutcome,
  type CompactionTrigger,
  type DashboardRange,
  type HostDashboardSnapshot,
  type IdleCompactConfig,
  type SessionKind,
  type StatusSnapshot,
  type TrackedSession,
} from "../shared/config";
import {
  clearTelemetryCaches,
  observeSessionCacheStatus,
  runWithConcurrency,
  scanLocalTranscriptTurns,
} from "./cache-telemetry";
import { buildHostDashboard, rangeSinceMs } from "./dashboard";
import { CompactionLedger, type CompactionDispatch } from "./ledger";
import {
  AUTO_COMPACT_OVERRIDE_METADATA_KEY,
  classifySession,
  COMPACT_COMMAND,
  evaluateCompactionCandidate,
  findCompactionMessageId,
  idleMinutesForProvider,
  isCompactionTurn,
  latestTurnId,
  manualCompactionMessageId,
  metadataValueForOverride,
  parsePluginCompactionTrigger,
  PLUGIN_COMPACT_MESSAGE_PREFIX,
  readAutoOverride,
  requiresTurnConfirmation,
  resolveAutoEnabled,
  type SessionIdentity,
  type TailTimelineEntry,
} from "./policy";

type PaseoApi = PluginHandlerContext["paseo"];

interface TrackedEntry extends TrackedSession {
  timer?: ReturnType<typeof setTimeout>;
}

interface ActionRecord {
  atMs: number;
  agentId: string;
  title: string | null;
  provider: string;
  turnId: string | null;
  usedTokens: number;
  outcome: CompactionOutcome;
  reason?: string;
}

const FALLBACK_SOURCE_KEY = "idle-compact.dispatchedTurn";
const DEFAULT_CONFIG: IdleCompactConfig = idleCompactSettings.schema.parse({});
const MAX_RECENT_ACTIONS = 20;
const DASHBOARD_SCAN_MAX_DAYS = 30;
const DAY_MS = 24 * 60 * 60_000;
const PENDING_COMPACTION_TTL_MS = 30 * 60_000;
const DASHBOARD_CACHE_TTL_MS = 60_000;
const DASHBOARD_FAILURE_BACKOFF_MS = 5_000;

const HYDRATE_COOLDOWN_MS = 10_000;
const HYDRATE_OBSERVE_CONCURRENCY = 4;
const MAX_HYDRATE_PAGES = 20;
const MAX_COMPACTED_TURNS_CACHE = 500;
const COMPACT_RECENT_TOLERANCE_MS = 10_000;

interface DashboardState {
  cached?: { snapshot: HostDashboardSnapshot; revision: number; expiresAt: number };
  flight?: { task: Promise<HostDashboardSnapshot>; revision: number; startedAt: number };
  retryAt?: number;
}

type ListedAgentSnap = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];
type RefreshedAgentSnap = NonNullable<
  Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["refresh"]>>
>["agent"];
type LiveAgentSnap = ListedAgentSnap | RefreshedAgentSnap;

function parseIsoMs(value?: string | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveSessionPolicy(identity: SessionIdentity): {
  sessionKind: SessionKind;
  autoOverride: AutoOverride;
  autoEnabled: boolean;
} {
  const sessionKind = classifySession(identity);
  const autoOverride = readAutoOverride(identity.metadata);
  return {
    sessionKind,
    autoOverride,
    autoEnabled: resolveAutoEnabled(sessionKind, autoOverride),
  };
}

interface BusyAgentLike {
  readonly status?: string | null;
  readonly activeTurn?: unknown;
  readonly pendingPermissions?: readonly unknown[] | null;
  readonly attentionReason?: string | null;
  readonly backgroundWork?: { readonly count?: number; readonly runningCount?: number } | null;
}

function isAgentBusyForCompaction(agent: BusyAgentLike | null | undefined): boolean {
  if (!agent) return false;
  if (Boolean(agent.activeTurn)) return true;
  if (agent.status === "running" || agent.status === "initializing") return true;
  if (Array.isArray(agent.pendingPermissions) && agent.pendingPermissions.length > 0) return true;
  if (agent.attentionReason === "permission") return true;
  if ((agent.backgroundWork?.runningCount ?? agent.backgroundWork?.count ?? 0) > 0) return true;
  return false;
}

export class IdleCompactTracker {
  private readonly tracked = new Map<string, TrackedEntry>();
  private readonly compactedTurns = new Map<string, string>();
  private readonly pendingCompactions = new Map<string, CompactionDispatch>();
  private readonly evaluatingAgents = new Set<string>();
  private readonly mutationSeq = new Map<string, number>();
  private readonly scheduleSeq = new Map<string, number>();
  private seqCounter = 0;
  private readonly recentActions: ActionRecord[] = [];
  private readonly listeners = new Set<(snapshot: StatusSnapshot) => void>();
  private readonly ledger: CompactionLedger;
  private readonly restored: Promise<void>;
  private readonly scanTurns: typeof scanLocalTranscriptTurns;
  private readonly settings: PluginSettings<typeof idleCompactSettings.schema>;
  private readonly dashboards = new Map<DashboardRange, DashboardState>();
  private dashboardRevision = 0;
  private hydrateInFlight: { task: Promise<void>; refreshed: Set<string> } | null = null;
  private ensureInFlight = new Map<string, Promise<void>>();
  private stopAgentWatch: (() => void) | null = null;
  private watchRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private watchRetryCount = 0;
  private hydrateRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private hydrateRetryCount = 0;
  private watchingAgents = false;
  private lastHydratedAtMs = 0;
  private config: IdleCompactConfig = DEFAULT_CONFIG;
  private readonly persistentPaseo: PaseoApi | null = null;
  private lastPaseo: PaseoApi | null = null;
  private disposed = false;

  constructor(
    settings: PluginSettings<typeof idleCompactSettings.schema>,
    ledger = new CompactionLedger(),
    scanTurns: typeof scanLocalTranscriptTurns = scanLocalTranscriptTurns,
    paseo: PaseoApi | null = null,
  ) {
    this.settings = settings;
    this.ledger = ledger;
    this.scanTurns = scanTurns;
    this.persistentPaseo = paseo;
    this.lastPaseo = paseo;
    this.restored = this.ledger.ensureLoaded().then(() => {
      if (this.disposed) return;
      for (const dispatch of this.ledger.pendingDispatches()) {
        this.pendingCompactions.set(dispatch.agentId, dispatch);
        this.getActivePendingCompaction(dispatch.agentId);
      }
    }).catch((error) => {
      console.warn("[paseo-idle-compact] Cannot restore dispatch history. Check the ledger directory.", error);
    });
  }

  private replaceTracked(agentId: string, next: TrackedEntry): void {
    const current = this.tracked.get(agentId);
    if (current && current !== next) {
      this.clearTimer(current);
    }
    this.tracked.set(agentId, next);
  }

  isHydrated(): boolean {
    return this.lastHydratedAtMs > 0;
  }

  invalidateDashboardCache(): void {
    this.dashboardRevision += 1;
  }

  async warmDashboardCache(): Promise<void> {
    if (this.disposed) return;
    await this.getDashboard("30d");
    if (!this.disposed) await this.getDashboard("7d");
  }

  subscribe(listener: (snapshot: StatusSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private resolveBackgroundPaseo(paseo?: PaseoApi): PaseoApi | null {
    if (this.persistentPaseo) return this.persistentPaseo;
    if (paseo) this.lastPaseo = paseo;
    return this.lastPaseo;
  }

  rememberPaseo(paseo: PaseoApi): void {
    // Never overwrite persistent server.paseo with a caller-scoped handler context.paseo.
    if (!this.persistentPaseo) this.lastPaseo = paseo;
  }

  async syncSettings(): Promise<IdleCompactConfig> {
    const state = await this.settings.read();
    if (state.status === "ready") {
      this.config = state.values;
    }
    return this.config;
  }

  private bumpMutation(agentId: string, affectsSchedule = true): number {
    const next = ++this.seqCounter;
    this.mutationSeq.set(agentId, next);
    if (affectsSchedule) {
      this.scheduleSeq.set(agentId, next);
    }
    if (this.mutationSeq.size > 4000) {
      const floor = next - 2000;
      for (const [id, seq] of this.mutationSeq.entries()) {
        if (seq < floor && !this.tracked.has(id)) {
          this.mutationSeq.delete(id);
          this.scheduleSeq.delete(id);
        }
      }
    }
    return next;
  }

  private getMutationSeq(agentId: string): number {
    return this.mutationSeq.get(agentId) ?? 0;
  }

  private getScheduleSeq(agentId: string): number {
    return this.scheduleSeq.get(agentId) ?? 0;
  }

  private rearmIfScheduledWithoutTimer(agentId: string, paseo: PaseoApi): void {
    if (this.disposed || this.pendingCompactions.has(agentId)) return;
    const current = this.tracked.get(agentId);
    if (!current || current.state !== "scheduled" || !current.turnId || current.dueAtMs === null) return;
    if (current.timer === undefined) {
      this.armTimer(current, paseo);
    }
  }

  applySettings(values: IdleCompactConfig, paseo?: PaseoApi): void {
    const activePaseo = this.resolveBackgroundPaseo(paseo);
    this.config = values;
    this.invalidateDashboardCache();
    for (const entry of this.tracked.values()) {
      if (entry.state !== "scheduled") continue;
      this.bumpMutation(entry.agentId);
      const idleMinutes = idleMinutesForProvider(entry.provider, this.config);
      if (!entry.autoEnabled || idleMinutes === null || idleMinutes <= 0) {
        this.clearTimer(entry);
        entry.state = entry.autoEnabled ? "skipped" : "monitoring";
        entry.dueAtMs = null;
        entry.reason = !entry.autoEnabled ? undefined : "provider-disabled";
        continue;
      }
      entry.dueAtMs = entry.completedAtMs + idleMinutes * 60_000;
      if (activePaseo) {
        this.armTimer(entry, activePaseo);
      }
    }
    this.emit();
  }

  async getDashboardResponse(
    range: DashboardRange,
    { force, allowPending }: { force?: boolean; allowPending?: boolean },
  ) {
    const result = this.getDashboard(range, { force });
    if (!allowPending || force) return result;
    // Older clients expect a complete snapshot even on a cold host.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        result,
        new Promise<{ pending: true }>((resolve) => {
          timer = setTimeout(() => resolve({ pending: true }), 2_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async getDashboard(
    range: DashboardRange,
    options?: { force?: boolean },
  ): Promise<HostDashboardSnapshot> {
    if (this.disposed) throw new Error("Dashboard tracker closed");
    const state: DashboardState = this.dashboards.get(range) ?? {};
    this.dashboards.set(range, state);
    const now = Date.now();
    const { cached } = state;
    if (!options?.force) {
      if (cached && !state.flight && state.retryAt && now < state.retryAt) {
        return { ...cached.snapshot, refreshState: "failed" };
      }
      if (!state.flight && cached && cached.revision === this.dashboardRevision && now < cached.expiresAt) {
        return cached.snapshot;
      }
    } else if (state.flight && state.flight.revision !== this.dashboardRevision) {
      // An earlier scan cannot satisfy a force request made after a turn ended.
      await state.flight.task.catch(() => {});
      if (this.disposed) throw new Error("Dashboard tracker closed");
    }

    if (!state.flight) {
      const revision = this.dashboardRevision;
      const task = this.buildDashboard(range).then((snapshot) => {
        state.cached = { snapshot, revision, expiresAt: Date.now() + DASHBOARD_CACHE_TTL_MS };
        state.retryAt = undefined;
        return snapshot;
      }).catch((error) => {
        state.retryAt = Date.now() + DASHBOARD_FAILURE_BACKOFF_MS;
        throw error;
      }).finally(() => {
        state.flight = undefined;
      });
      state.flight = { task, revision, startedAt: Date.now() };
    }
    if (!cached || options?.force) return state.flight.task;
    void state.flight.task.catch(() => {});
    const stalled = now - state.flight.startedAt > 90_000;
    return { ...cached.snapshot, refreshState: stalled ? "failed" : "refreshing" };
  }

  private async buildDashboard(range: DashboardRange): Promise<HostDashboardSnapshot> {
    await this.syncSettings();
    await this.ledger.ensureLoaded();
    if (this.disposed) throw new Error("Dashboard tracker closed");
    const nowMs = Date.now();
    const sinceMs = range === "all"
      ? Math.min(nowMs - DASHBOARD_SCAN_MAX_DAYS * DAY_MS, this.ledger.snapshot().startedAtMs)
      : rangeSinceMs(range, nowMs);
    const turns = await this.scanTurns({ sinceMs });
    return buildHostDashboard({
      nowMs, range, turns, config: this.config, ledger: this.ledger.snapshot(),
    });
  }

  async hydrateAgents(paseo: PaseoApi, options?: { force?: boolean }): Promise<void> {
    if (this.disposed) return;
    const bgPaseo = this.resolveBackgroundPaseo(paseo) ?? paseo;
    if (this.hydrateInFlight) {
      return this.hydrateInFlight.task;
    }
    if (
      !options?.force &&
      this.lastHydratedAtMs > 0 &&
      Date.now() - this.lastHydratedAtMs < HYDRATE_COOLDOWN_MS
    ) {
      return;
    }

    const refreshed = new Set<string>();
    const run = this.runHydrateAgents(bgPaseo, refreshed).finally(() => {
      if (this.hydrateInFlight?.task === run) {
        this.hydrateInFlight = null;
      }
    });
    this.hydrateInFlight = { task: run, refreshed };
    return run;
  }

  async ensureWatchingAgents(paseo: PaseoApi): Promise<void> {
    if (this.disposed || this.stopAgentWatch || this.watchingAgents) return;
    const watchPaseo = this.resolveBackgroundPaseo(paseo) ?? paseo;
    if (typeof watchPaseo.agents.subscribe !== "function") return;
    if (this.watchRetryTimer) {
      clearTimeout(this.watchRetryTimer);
      this.watchRetryTimer = null;
    }
    if (this.hydrateRetryTimer) {
      clearTimeout(this.hydrateRetryTimer);
      this.hydrateRetryTimer = null;
    }
    this.watchingAgents = true;
    try {
      const result = await watchPaseo.agents.list({
        scope: "active",
        includeBackground: true,
        page: { limit: 1 },
        subscribe: {},
      });
      if (this.disposed) {
        void result.subscription?.release().catch(() => {});
        return;
      }
      const subscription = result.subscription;
      if (!subscription) return;
      this.watchRetryCount = 0;
      const stopEvents = watchPaseo.agents.subscribe((update) => {
        if (this.disposed) return;
        if (update.kind === "remove") {
          this.cancelAgent(update.agentId, true);
          return;
        }
        const snap = update.agent;
        if (snap.archivedAt || snap.background || snap.internal || !snap.provider.trim()) {
          this.cancelAgent(snap.id, true);
          return;
        }
        const prev = this.tracked.get(snap.id);
        const prevAuto = prev?.autoEnabled;
        const prevRunning = prev?.isRunning;
        const prevState = prev?.state;
        const changed = this.upsertAgentSnapshot(snap, undefined);
        if (changed) {
          const nextEntry = this.tracked.get(snap.id);
          const scheduleChanged =
            prevAuto !== nextEntry?.autoEnabled ||
            (!prevRunning && Boolean(nextEntry?.isRunning)) ||
            (prevState === "scheduled" && nextEntry?.state !== "scheduled");
          this.bumpMutation(snap.id, scheduleChanged);
          this.emit();
        }
      });
      this.stopAgentWatch = () => {
        stopEvents();
        void subscription.release().catch(() => {});
      };
      if (!this.isHydrated()) {
        void this.hydrateAgents(watchPaseo).catch(() => {});
      }
    } catch (error) {
      console.warn("[paseo-idle-compact] agent directory watch failed:", error);
      const retryDelayMs = [1_000, 3_000, 10_000][this.watchRetryCount];
      if (!this.disposed && retryDelayMs !== undefined) {
        this.watchRetryCount += 1;
        this.watchRetryTimer = setTimeout(() => {
          this.watchRetryTimer = null;
          void this.ensureWatchingAgents(watchPaseo);
        }, retryDelayMs);
        this.watchRetryTimer.unref?.();
      }
    } finally {
      this.watchingAgents = false;
    }
  }

  async ensureAgent(agentId: string, paseo: PaseoApi): Promise<void> {
    if (this.disposed || !agentId) return;
    const bgPaseo = this.resolveBackgroundPaseo(paseo) ?? paseo;
    const inflight = this.ensureInFlight.get(agentId);
    if (inflight) return inflight;

    const run = (async () => {
      const startSeq = this.seqCounter;
      await this.syncSettings();
      await this.ledger.ensureLoaded().catch((error) => {
        console.warn(`[paseo-idle-compact] ledger load failed during ensureAgent for ${agentId}:`, error);
      });
      if (this.disposed || this.getMutationSeq(agentId) > startSeq) return;
      try {
        const refreshed = await bgPaseo.agents.ref(agentId).refresh();
        if (this.disposed || this.getMutationSeq(agentId) > startSeq) return;
        const snap = refreshed?.agent ?? null;
        if (!snap || snap.archivedAt || snap.background || snap.internal || !snap.provider.trim()) {
          this.hydrateInFlight?.refreshed.add(agentId);
          if (this.tracked.has(agentId)) {
            this.cancelAgent(agentId, true);
          }
          return;
        }
        const existing = this.tracked.get(agentId);
        const { cacheStatus } = await observeSessionCacheStatus(snap, {
          fallbackLastCallAtMs: existing?.turnId ? existing.completedAtMs : null,
        });
        if (this.disposed || this.getMutationSeq(agentId) > startSeq) return;
        this.hydrateInFlight?.refreshed.add(agentId);
        this.upsertAgentSnapshot(snap, cacheStatus);
        this.emit();
      } catch (error) {
        console.warn(`[paseo-idle-compact] ensureAgent failed for ${agentId}:`, error);
        await this.hydrateAgents(bgPaseo);
      }
    })().finally(() => {
      if (this.ensureInFlight.get(agentId) === run) {
        this.ensureInFlight.delete(agentId);
      }
    });
    this.ensureInFlight.set(agentId, run);
    return run;
  }

  private wasDispatched(agentId: string, turnId: string, metadata?: Readonly<Record<string, unknown>> | null): boolean {
    return this.compactedTurns.get(agentId) === turnId ||
      this.ledger.lastSourceTurn(agentId) === turnId ||
      metadata?.[FALLBACK_SOURCE_KEY] === turnId;
  }

  private upsertAgentSnapshot(
    snap: LiveAgentSnap,
    cacheStatus: TrackedSession["cacheStatus"] | undefined,
  ): boolean {
    const snapUsedTokens = snap.lastUsage?.contextWindowUsedTokens ?? 0;
    const policy = resolveSessionPolicy(snap);
    const isRunning = isAgentBusyForCompaction(snap);
    const model = snap.model ?? snap.runtimeInfo?.model ?? null;
    const existing = this.tracked.get(snap.id);
    const latestCompaction = this.ledger.latestCompaction(snap.id);

    if (existing) {
      let changed = false;
      const nextWorkspaceId = snap.workspaceId ?? existing.workspaceId;
      const nextTitle = snap.title ?? existing.title;
      const nextModel = model ?? existing.model;
      // Preserve last known context usage when Paseo closes an idle runtime (closed snapshots omit lastUsage).
      const nextUsedTokens = snapUsedTokens > 0 ? snapUsedTokens : existing.usedTokens;
      const nextCompactedAtMs =
        latestCompaction &&
        (existing.compactedAtMs === null || latestCompaction.atMs > existing.compactedAtMs)
          ? latestCompaction.atMs
          : existing.compactedAtMs;

      if (
        existing.workspaceId !== nextWorkspaceId ||
        existing.title !== nextTitle ||
        existing.provider !== snap.provider ||
        existing.model !== nextModel ||
        existing.usedTokens !== nextUsedTokens ||
        existing.sessionKind !== policy.sessionKind ||
        existing.autoOverride !== policy.autoOverride ||
        existing.autoEnabled !== policy.autoEnabled ||
        existing.isRunning !== isRunning ||
        existing.compactedAtMs !== nextCompactedAtMs
      ) {
        changed = true;
      }

      existing.workspaceId = nextWorkspaceId;
      existing.title = nextTitle;
      existing.provider = snap.provider;
      existing.model = nextModel;
      existing.usedTokens = nextUsedTokens;
      existing.sessionKind = policy.sessionKind;
      existing.autoOverride = policy.autoOverride;
      existing.autoEnabled = policy.autoEnabled;
      existing.isRunning = isRunning;
      existing.compactedAtMs = nextCompactedAtMs;

      if (cacheStatus !== undefined) {
        if (JSON.stringify(existing.cacheStatus) !== JSON.stringify(cacheStatus)) {
          changed = true;
        }
        existing.cacheStatus = cacheStatus;
        if (!existing.turnId && cacheStatus?.lastCallAtMs) {
          existing.completedAtMs = cacheStatus.lastCallAtMs;
        }
      }

      const lastActivityMs = existing.cacheStatus?.lastCallAtMs ?? parseIsoMs(snap.lastUserMessageAt);
      if (
        !isRunning &&
        existing.state === "monitoring" &&
        latestCompaction &&
        (lastActivityMs === null || latestCompaction.atMs >= lastActivityMs - COMPACT_RECENT_TOLERANCE_MS)
      ) {
        existing.state = "compacted";
        existing.reason = latestCompaction.trigger === "manual" ? "manual" : undefined;
        changed = true;
      }

      if ((!policy.autoEnabled || isRunning) && existing.state === "scheduled") {
        this.clearTimer(existing);
        existing.state = "monitoring";
        existing.dueAtMs = null;
        existing.reason = undefined;
        changed = true;
      }
      return changed;
    }

    const resolvedCache = cacheStatus ?? null;
    const lastActivityMs = resolvedCache?.lastCallAtMs ?? parseIsoMs(snap.lastUserMessageAt);
    const restoreCompacted =
      !isRunning &&
      latestCompaction !== undefined &&
      (lastActivityMs === null || latestCompaction.atMs >= lastActivityMs - COMPACT_RECENT_TOLERANCE_MS);

    this.tracked.set(snap.id, {
      agentId: snap.id,
      workspaceId: snap.workspaceId ?? null,
      title: snap.title ?? null,
      provider: snap.provider,
      model,
      sessionKind: policy.sessionKind,
      autoOverride: policy.autoOverride,
      autoEnabled: policy.autoEnabled,
      isRunning,
      turnId: null,
      usedTokens: snapUsedTokens,
      completedAtMs:
        resolvedCache?.lastCallAtMs ??
        parseIsoMs(snap.lastUserMessageAt) ??
        parseIsoMs(snap.updatedAt) ??
        Date.now(),
      dueAtMs: null,
      compactedAtMs: latestCompaction?.atMs ?? null,
      cacheStatus: resolvedCache,
      state: restoreCompacted ? "compacted" : "monitoring",
      ...(restoreCompacted && latestCompaction?.trigger === "manual" ? { reason: "manual" } : {}),
    });
    return true;
  }

  private async runHydrateAgents(paseo: PaseoApi, refreshed: Set<string>): Promise<void> {
    const hydrateStartSeq = this.seqCounter;
    // A targeted read supersedes an older list page without interfering with compaction mutations.
    const superseded = (id: string) => refreshed.has(id) || this.getMutationSeq(id) > hydrateStartSeq;
    await this.syncSettings();
    await this.ledger.ensureLoaded().catch((error) => {
      console.warn("[paseo-idle-compact] ledger load failed during hydrateAgents:", error);
    });
    if (this.disposed) return;
    try {
      const activeIds = new Set<string>();
      const collected: ListedAgentSnap[] = [];
      let cursor: string | undefined;
      let completedFullScan = true;
      for (let page = 0; page < MAX_HYDRATE_PAGES; page += 1) {
        // includeBackground: true is required because Paseo places interactive Bot chats inside background workspaces;
        // internal helper agents (snap.background === true) are still excluded right below.
        const result = await paseo.agents.list({
          scope: "active",
          includeBackground: true,
          page: { limit: 100, cursor },
        });
        if (this.disposed) return;
        for (const item of result.entries) {
          const snap = item.agent;
          if (snap.archivedAt || snap.background || snap.internal || !snap.provider.trim()) continue;
          if (activeIds.has(snap.id)) continue;
          activeIds.add(snap.id);
          collected.push(snap);
        }
        const next = result.pageInfo?.nextCursor ?? undefined;
        if (!next || next === cursor) break;
        if (page === MAX_HYDRATE_PAGES - 1) {
          completedFullScan = false;
          break;
        }
        cursor = next;
      }

      if (this.disposed) return;
      let seededChange = false;
      for (const snap of collected) {
        if (superseded(snap.id)) continue;
        if (this.upsertAgentSnapshot(snap, undefined)) {
          seededChange = true;
        }
      }
      if (completedFullScan) {
        for (const [id, entry] of this.tracked.entries()) {
          if (superseded(id)) continue;
          if (!activeIds.has(id) && entry.state !== "scheduled") {
            this.clearTimer(entry);
            this.tracked.delete(id);
            seededChange = true;
          }
        }
      }
      if (seededChange) {
        this.emit();
      }

      // Prioritize live non-closed and recently active sessions so interactive chats receive telemetry first.
      const prioritized = [...collected]
        .filter((snap) => !superseded(snap.id))
        .sort((a, b) => {
          const aClosed = a.status === "closed" ? 1 : 0;
          const bClosed = b.status === "closed" ? 1 : 0;
          if (aClosed !== bClosed) return aClosed - bClosed;
          return (parseIsoMs(b.updatedAt) ?? 0) - (parseIsoMs(a.updatedAt) ?? 0);
        });

      const observations = await runWithConcurrency(
        prioritized,
        HYDRATE_OBSERVE_CONCURRENCY,
        (snap) =>
          observeSessionCacheStatus(snap, {
            fallbackLastCallAtMs: this.tracked.get(snap.id)?.turnId
              ? this.tracked.get(snap.id)?.completedAtMs ?? null
              : null,
          }),
      );

      if (this.disposed) return;
      for (let i = 0; i < prioritized.length; i += 1) {
        const snap = prioritized[i]!;
        if (superseded(snap.id)) continue;
        const cacheStatus = observations[i]?.cacheStatus ?? null;
        this.upsertAgentSnapshot(snap, cacheStatus);
      }

      if (this.compactedTurns.size > MAX_COMPACTED_TURNS_CACHE) {
        for (const id of this.compactedTurns.keys()) {
          if (!activeIds.has(id)) {
            this.compactedTurns.delete(id);
          }
        }
      }
      this.lastHydratedAtMs = Date.now();
      this.hydrateRetryCount = 0;
      if (this.hydrateRetryTimer) {
        clearTimeout(this.hydrateRetryTimer);
        this.hydrateRetryTimer = null;
      }
      this.emit();
    } catch (error) {
      console.warn("[paseo-idle-compact] hydrateAgents failed:", error);
      if (!this.isHydrated() && !this.disposed && !this.hydrateRetryTimer) {
        const retryDelayMs = [1_000, 3_000, 10_000, 30_000][this.hydrateRetryCount];
        if (retryDelayMs !== undefined) {
          this.hydrateRetryCount += 1;
          const retryPaseo = this.resolveBackgroundPaseo(paseo) ?? paseo;
          this.hydrateRetryTimer = setTimeout(() => {
            this.hydrateRetryTimer = null;
            void this.hydrateAgents(retryPaseo);
          }, retryDelayMs);
          this.hydrateRetryTimer.unref?.();
        }
      }
    }
  }

  onAgentCreated(
    agent: Pick<
      PluginHookAgent,
      "id" | "workspaceId" | "parentAgentId" | "title" | "provider" | "cwd" | "background" | "metadata"
    >,
  ): void {
    if (this.disposed || agent.background || !agent.provider.trim()) {
      return;
    }
    if (this.tracked.has(agent.id)) return;
    this.bumpMutation(agent.id);
    const policy = resolveSessionPolicy(agent);
    this.tracked.set(agent.id, {
      agentId: agent.id,
      workspaceId: agent.workspaceId ?? null,
      title: agent.title ?? null,
      provider: agent.provider,
      model: null,
      sessionKind: policy.sessionKind,
      autoOverride: policy.autoOverride,
      autoEnabled: policy.autoEnabled,
      isRunning: false,
      turnId: null,
      usedTokens: 0,
      completedAtMs: Date.now(),
      dueAtMs: null,
      compactedAtMs: null,
      cacheStatus: null,
      state: "monitoring",
    });
    this.emit();
  }

  async onAgentClosed(agentId: string, paseo: PaseoApi): Promise<void> {
    if (this.disposed) return;
    paseo = this.resolveBackgroundPaseo(paseo) ?? paseo;
    const entry = this.tracked.get(agentId);
    if (!entry) return;

    let snap: RefreshedAgentSnap | null = null;
    try {
      const refreshed = await paseo.agents.ref(agentId).refresh();
      snap = refreshed?.agent ?? null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/not found/i.test(message)) {
        this.cancelAgent(agentId, true);
        return;
      }
      if (entry.isRunning) {
        entry.isRunning = false;
        this.emit();
      }
      return;
    }

    if (!snap || snap.archivedAt || snap.background || snap.internal || !snap.provider.trim()) {
      this.cancelAgent(agentId, true);
      return;
    }

    // Paseo's idle runtime cleanup closes idle provider processes after 60m without archiving the conversation;
    // keep the tracked entry (and any resumable scheduled compaction timer) so the pill and compaction stay intact.
    let changed = false;
    if (entry.isRunning) {
      entry.isRunning = false;
      changed = true;
    }
    const hasPersistence =
      typeof snap.persistence?.sessionId === "string" && snap.persistence.sessionId.trim().length > 0;
    if (!hasPersistence && entry.state === "scheduled") {
      this.clearTimer(entry);
      entry.state = "monitoring";
      entry.dueAtMs = null;
      entry.reason = undefined;
      changed = true;
    }
    if (changed) {
      this.bumpMutation(agentId);
      this.emit();
    }
  }

  cancelWorkspace(workspaceId: string): number {
    if (!workspaceId) return 0;
    let removed = 0;
    for (const [agentId, pending] of this.pendingCompactions) {
      if (pending.workspaceId === workspaceId && !this.tracked.has(agentId)) {
        this.cancelAgent(agentId, true);
      }
    }
    for (const [agentId, entry] of this.tracked.entries()) {
      if (entry.workspaceId !== workspaceId) continue;
      this.clearTimer(entry);
      this.tracked.delete(agentId);
      this.compactedTurns.delete(agentId);
      this.pendingCompactions.delete(agentId);
      this.bumpMutation(agentId);
      removed += 1;
    }
    if (removed > 0) {
      this.emit();
    }
    return removed;
  }

  onTurnStarted(
    agent:
      | string
      | Pick<
          PluginHookAgent,
          "id" | "workspaceId" | "parentAgentId" | "title" | "provider" | "cwd" | "background" | "metadata"
        >,
  ): void {
    const agentId = typeof agent === "string" ? agent : agent.id;
    const entry = this.tracked.get(agentId);
    if (!entry) {
      if (typeof agent === "string" || agent.background || !agent.provider.trim()) {
        return;
      }
      this.bumpMutation(agent.id);
      const policy = resolveSessionPolicy(agent);
      this.tracked.set(agent.id, {
        agentId: agent.id,
        workspaceId: agent.workspaceId ?? null,
        title: agent.title ?? null,
        provider: agent.provider,
        model: null,
        sessionKind: policy.sessionKind,
        autoOverride: policy.autoOverride,
        autoEnabled: policy.autoEnabled,
        isRunning: true,
        turnId: null,
        usedTokens: 0,
        completedAtMs: Date.now(),
        dueAtMs: null,
        compactedAtMs: null,
        cacheStatus: null,
        state: "monitoring",
      });
      this.emit();
      return;
    }
    this.clearTimer(entry);
    let changed = false;
    if (!entry.isRunning) {
      entry.isRunning = true;
      changed = true;
    }
    if (entry.state === "scheduled") {
      entry.state = "monitoring";
      entry.dueAtMs = null;
      entry.reason = undefined;
      changed = true;
    }
    // A new turn can start before the previous turn's async completion cleared isRunning.
    this.bumpMutation(agentId);
    if (changed) this.emit();
  }

  onTurnAborted(agentId: string): void {
    const entry = this.tracked.get(agentId);
    if (!entry) return;
    this.clearTimer(entry);
    let changed = false;
    if (entry.isRunning) {
      entry.isRunning = false;
      changed = true;
    }
    if (entry.state === "scheduled") {
      entry.state = "monitoring";
      entry.dueAtMs = null;
      entry.reason = undefined;
      changed = true;
    }
    if (changed) {
      this.bumpMutation(agentId);
      this.emit();
    }
  }

  cancelAgent(agentId: string, removeRecord = false): boolean {
    if (removeRecord) {
      this.bumpMutation(agentId);
      this.compactedTurns.delete(agentId);
      this.pendingCompactions.delete(agentId);
    }
    const entry = this.tracked.get(agentId);
    if (!entry) return false;
    this.clearTimer(entry);
    if (removeRecord) {
      this.tracked.delete(agentId);
      this.emit();
      return true;
    }
    if (entry.state === "scheduled") {
      this.bumpMutation(agentId);
      entry.state = "skipped";
      entry.dueAtMs = null;
      entry.reason = "cancelled";
      this.pushAction(entry, "skipped", "cancelled");
      const engine = normalizeEngine(entry.provider);
      if (engine) {
        void this.ledger
          .recordAttempt({
            agentId: entry.agentId,
            title: entry.title,
            engine,
            provider: entry.provider,
            model: entry.model,
            trigger: "auto",
            outcome: "skipped",
            reason: "cancelled",
            preTokens: entry.usedTokens,
          })
          .catch((error) => {
            console.warn("[paseo-idle-compact] failed to record cancelled compaction:", error);
          });
      }
      this.invalidateDashboardCache();
      this.emit();
      return true;
    }
    return false;
  }

  async onTurnEnded(
    agent: Pick<
      PluginHookAgent,
      "id" | "workspaceId" | "parentAgentId" | "title" | "provider" | "cwd" | "background" | "metadata"
    >,
    outcome: PluginTurnOutcome,
    turnId: string | null,
    paseo: PaseoApi,
  ): Promise<void> {
    try {
      if (outcome.kind === "completed") {
        await this.onTurnCompleted(agent, turnId, paseo);
      } else {
        await this.onTurnFailedOrCanceled(agent, outcome, turnId, paseo);
      }
    } finally {
      // A scan started during session refresh may still have read the previous ledger.
      this.invalidateDashboardCache();
    }
  }

  private async onTurnFailedOrCanceled(
    agent: Pick<
      PluginHookAgent,
      "id" | "workspaceId" | "parentAgentId" | "title" | "provider" | "cwd" | "background" | "metadata"
    >,
    outcome: PluginTurnOutcome,
    turnId: string | null,
    paseo: PaseoApi,
  ): Promise<void> {
    await this.restored;
    if (this.disposed || agent.background) return;
    paseo = this.resolveBackgroundPaseo(paseo) ?? paseo;
    const startScheduleSeq = this.getScheduleSeq(agent.id);
    const pending = this.getActivePendingCompaction(agent.id);
    const turnMatchesPrefix =
      turnId !== null && turnId.includes(PLUGIN_COMPACT_MESSAGE_PREFIX);
    if (!pending && !turnMatchesPrefix) {
      this.onTurnAborted(agent.id);
      return;
    }

    let entryMessageId: string | null = null;
    let matched =
      pending !== undefined && turnId !== null && (turnId === pending.messageId || turnId.endsWith(":" + pending.messageId));

    if (!matched) {
      try {
        const { entries } = await paseo.agents.ref(agent.id).timeline.refetch({
          direction: "tail",
          limit: 1,
          wholeTurns: true,
        });
        const tailEntries = entries as unknown as readonly TailTimelineEntry[];
        entryMessageId = findCompactionMessageId(tailEntries, turnId);
        if (pending !== undefined) {
          matched =
            entryMessageId === pending.messageId ||
            (turnId === null && tailEntries.some(
              (row) =>
                row.item.type === "user_message" &&
                row.item.clientMessageId === pending.messageId,
            ));
        } else {
          matched = parsePluginCompactionTrigger(entryMessageId) !== null;
        }
      } catch {
        matched = false;
      }
    }

    if (this.disposed || this.pendingCompactions.get(agent.id) !== pending) return;
    const superseded = this.getScheduleSeq(agent.id) !== startScheduleSeq;
    if (!matched) {
      if (superseded) return;
      this.onTurnAborted(agent.id);
      return;
    }

    this.pendingCompactions.delete(agent.id);
    if (!superseded) this.bumpMutation(agent.id);
    const outcomeKind: CompactionOutcome = outcome.kind === "canceled" ? "skipped" : "failed";
    const reason =
      outcome.kind === "canceled"
        ? "cancelled"
        : outcome.kind === "failed" && outcome.error?.message?.trim()
          ? outcome.error.message.trim()
          : "compaction-turn-failed";
    const trigger =
      pending?.trigger ?? parsePluginCompactionTrigger(entryMessageId) ?? "auto";
    const engine = pending?.engine ?? normalizeEngine(agent.provider);
    const existing = this.tracked.get(agent.id);
    const nowMs = Date.now();

    if (!superseded && existing) {
      this.clearTimer(existing);
      existing.isRunning = false;
      existing.dueAtMs = null;
      existing.state = outcomeKind === "failed" ? "failed" : "skipped";
      existing.reason = reason;
      this.pushAction(existing, outcomeKind, reason);
    } else if (!superseded) {
      const policy = resolveSessionPolicy(agent);
      const created: TrackedEntry = {
        agentId: agent.id,
        workspaceId: agent.workspaceId ?? null,
        title: pending?.title ?? agent.title ?? null,
        provider: pending?.provider ?? agent.provider,
        model: pending?.model ?? null,
        sessionKind: policy.sessionKind,
        autoOverride: policy.autoOverride,
        autoEnabled: policy.autoEnabled,
        isRunning: false,
        turnId,
        usedTokens: pending?.preTokens ?? 0,
        completedAtMs: nowMs,
        dueAtMs: null,
        compactedAtMs: null,
        cacheStatus: null,
        state: outcomeKind === "failed" ? "failed" : "skipped",
        reason,
      };
      this.tracked.set(agent.id, created);
      this.pushAction(created, outcomeKind, reason);
    }

    if (engine) {
      await this.ledger.recordAttempt({
        atMs: nowMs,
        agentId: agent.id,
        title: pending?.title ?? existing?.title ?? agent.title ?? null,
        engine,
        provider: pending?.provider ?? agent.provider,
        model: pending?.model ?? existing?.model ?? null,
        trigger,
        outcome: outcomeKind,
        attemptId: pending?.messageId ?? entryMessageId ?? undefined,
        reason,
        preTokens: pending?.preTokens ?? existing?.usedTokens ?? 0,
      });
    }
    if (outcomeKind === "failed") {
      console.error(
        `[paseo-idle-compact] failed ${pending?.provider ?? agent.provider} ${agent.id}: ${reason}`,
      );
    } else {
      console.log(
        `[paseo-idle-compact] skipped ${pending?.provider ?? agent.provider} ${agent.id}: ${reason}`,
      );
    }
    this.emit();
  }

  async onTurnCompleted(
    agent: Pick<
      PluginHookAgent,
      "id" | "workspaceId" | "parentAgentId" | "title" | "provider" | "cwd" | "background" | "metadata"
    >,
    turnId: string | null,
    paseo: PaseoApi,
  ): Promise<void> {
    await this.restored;
    if (this.disposed || agent.background) return;
    paseo = this.resolveBackgroundPaseo(paseo) ?? paseo;
    if (!agent.provider.trim()) return;
    const startScheduleSeq = this.getScheduleSeq(agent.id);
    const pending = this.getActivePendingCompaction(agent.id);
    const prior = this.ledger.latestCompaction(agent.id);
    const config = await this.syncSettings();
    if (this.disposed) return;
    const engine = normalizeEngine(agent.provider);
    const idleMinutes = idleMinutesForProvider(agent.provider, config);

    const session = paseo.agents.ref(agent.id);
    const refreshed = await session.refresh();
    if (this.disposed) return;
    const snap = refreshed?.agent ?? session.current();
    const usedTokens =
      snap?.lastUsage?.contextWindowUsedTokens ?? session.lastUsage?.contextWindowUsedTokens ?? 0;

    if (snap?.archivedAt || snap?.internal || session.archivedAt) {
      this.cancelAgent(agent.id, true);
      return;
    }

    const policy = resolveSessionPolicy({
      background: snap?.background ?? agent.background,
      internal: snap?.internal,
      parentAgentId: agent.parentAgentId,
      labels: snap?.labels,
      metadata: snap?.metadata ?? agent.metadata,
    });

    const previous = this.tracked.get(agent.id);
    const nowMs = Date.now();
    const { cacheStatus, latestCompactBoundary } = await observeSessionCacheStatus(
      snap ?? {
        provider: agent.provider,
        cwd: agent.cwd,
        lastUsage: session.lastUsage,
        runtimeInfo: session.runtimeInfo,
      },
      { fallbackLastCallAtMs: nowMs },
    );
    if (this.disposed) return;
    const model = snap?.model ?? snap?.runtimeInfo?.model ?? previous?.model ?? null;
    const busy = isAgentBusyForCompaction(snap);
    const baseEntry: TrackedEntry = {
      agentId: agent.id,
      workspaceId: snap?.workspaceId ?? agent.workspaceId ?? previous?.workspaceId ?? null,
      title: snap?.title ?? agent.title ?? previous?.title ?? null,
      provider: snap?.provider ?? agent.provider,
      model,
      sessionKind: policy.sessionKind,
      autoOverride: policy.autoOverride,
      autoEnabled: policy.autoEnabled,
      isRunning: busy,
      turnId,
      usedTokens,
      completedAtMs: nowMs,
      dueAtMs: null,
      compactedAtMs: previous?.compactedAtMs ?? null,
      cacheStatus,
      state: "monitoring",
    };

    const pendingMatchedByTurnId =
      pending !== undefined && turnId !== null && (turnId === pending.messageId || turnId.endsWith(":" + pending.messageId));
    const tailResult = await session.timeline
      .refetch({
        direction: "tail",
        limit: 1,
        wholeTurns: true,
      })
      .catch((error) => {
        if (pendingMatchedByTurnId) {
          return { entries: [] };
        }
        throw error;
      });
    if (this.disposed || this.pendingCompactions.get(agent.id) !== pending) return;
    const tailEntries = tailResult.entries as unknown as readonly TailTimelineEntry[];
    const entryMessageId = findCompactionMessageId(tailEntries, turnId);
    const pendingMatchedByNullTurnTail =
      pending !== undefined &&
      turnId === null &&
      (entryMessageId === pending.messageId ||
        tailEntries.some(
          (row) =>
            row.item.type === "user_message" && row.item.clientMessageId === pending.messageId,
        ));
    const tailShowsCompaction = turnId !== null && isCompactionTurn(tailEntries, turnId);
    if (tailShowsCompaction || pendingMatchedByTurnId || pendingMatchedByNullTurnTail) {
      const matchesPending =
        pending !== undefined &&
        (pendingMatchedByTurnId ||
          pendingMatchedByNullTurnTail ||
          entryMessageId === pending.messageId);
      if (pending && !matchesPending) return;
      const recoveredTrigger = !matchesPending
        ? parsePluginCompactionTrigger(entryMessageId)
        : null;
      const pluginTrigger = matchesPending ? pending.trigger : recoveredTrigger;

      // Only accept a transcript compact_boundary that was actually produced by THIS compaction turn,
      // never a stale boundary left over from an earlier compaction hours ago.
      const freshCompactBoundary = (() => {
        if (!latestCompactBoundary) return null;
        const bAt = latestCompactBoundary.atMs;
        if (bAt === null) {
          return previous?.compactedAtMs == null ? latestCompactBoundary : null;
        }
        if (matchesPending && pending) {
          if (bAt < pending.sentAtMs - COMPACT_RECENT_TOLERANCE_MS) return null;
          if (previous?.compactedAtMs != null && bAt <= previous.compactedAtMs) return null;
          return latestCompactBoundary;
        }
        if (previous?.compactedAtMs != null && bAt <= previous.compactedAtMs) return null;
        const floorMs = Math.max(
          nowMs - PENDING_COMPACTION_TTL_MS,
          (previous?.completedAtMs ?? 0) - COMPACT_RECENT_TOLERANCE_MS,
        );
        return bAt >= floorMs ? latestCompactBoundary : null;
      })();

      const boundaryPost = freshCompactBoundary?.postTokens ?? null;
      const measuredPost =
        boundaryPost !== null && boundaryPost > 0
          ? boundaryPost
          : usedTokens > 0
            ? usedTokens
            : null;
      const latestTail = latestTurnId(tailEntries);
      const supersededByNewerTurn =
        turnId !== null && latestTail !== null && latestTail !== turnId;

      if (pluginTrigger !== null) {
        const attemptId = matchesPending ? pending.messageId : entryMessageId!;
        const sourceTurnId = matchesPending ? pending.sourceTurnId :
          pluginTrigger === "auto" ? attemptId.slice(PLUGIN_COMPACT_MESSAGE_PREFIX.length) : null;
        if (!matchesPending && this.ledger.hasAttempt(agent.id, attemptId)) {
          if (prior?.attemptId === attemptId && prior.verificationState === "pending" &&
              measuredPost !== null && !supersededByNewerTurn) {
            await this.ledger.recordPostCompactTokens(
              agent.id, measuredPost, nowMs, freshCompactBoundary?.preTokens, attemptId,
            );
          }
          return;
        }
        if (matchesPending) this.pendingCompactions.delete(agent.id);
        if (matchesPending && pending.sourceTurnId) {
          this.compactedTurns.set(agent.id, pending.sourceTurnId);
        }
        const preTokens = Math.max(
          matchesPending ? pending.preTokens : 0,
          freshCompactBoundary?.preTokens ?? 0,
          usedTokens,
        );
        if (engine) {
          await this.ledger
            .recordAttempt({
              atMs: nowMs,
              agentId: agent.id,
              title: baseEntry.title,
              engine,
              provider: baseEntry.provider,
              model: baseEntry.model,
              trigger: pluginTrigger,
              attemptId,
              sourceTurnId,
              verificationState: supersededByNewerTurn ? "unverified" : "pending",
              outcome: "compacted",
              reason: pluginTrigger === "manual" ? "manual" : undefined,
              preTokens,
            })
            .catch((error) => console.warn("[paseo-idle-compact] Cannot record compact turn.", error));
        }
        if (measuredPost !== null && measuredPost < preTokens && !supersededByNewerTurn) {
          await this.ledger
            .recordPostCompactTokens(
              agent.id,
              measuredPost,
              nowMs,
              freshCompactBoundary?.preTokens ?? null,
              attemptId,
            )
            .catch((error) => console.warn("[paseo-idle-compact] Cannot persist compact effect.", error));
        }
        if (this.disposed || this.getScheduleSeq(agent.id) > startScheduleSeq || supersededByNewerTurn) {
          return;
        }
        this.bumpMutation(agent.id);
        baseEntry.state = "compacted";
        baseEntry.compactedAtMs = nowMs;
        baseEntry.reason = pluginTrigger === "manual" ? "manual" : undefined;
        this.pushAction(baseEntry, "compacted", baseEntry.reason);
        console.log(
          `[paseo-idle-compact] compacted ${baseEntry.provider} ${baseEntry.agentId} tokens=${preTokens}`,
        );
        this.replaceTracked(agent.id, baseEntry);
        this.emit();
        return;
      }

      if (engine && turnId && !supersededByNewerTurn && !this.ledger.hasAttempt(agent.id, "native:" + turnId)) {
        const attemptId = "native:" + turnId;
        await this.ledger.recordAttempt({
          agentId: agent.id, title: baseEntry.title, engine, provider: baseEntry.provider,
          model: baseEntry.model, trigger: "manual", outcome: "compacted", attemptId,
          atMs: nowMs, verificationState: "pending",
          preTokens: freshCompactBoundary?.preTokens ?? previous?.usedTokens ?? 0,
        });
        if (measuredPost !== null) {
          await this.ledger.recordPostCompactTokens(agent.id, measuredPost, nowMs, null, attemptId);
        }
      }
      if (this.disposed || this.getScheduleSeq(agent.id) > startScheduleSeq || supersededByNewerTurn) {
        return;
      }
      this.bumpMutation(agent.id);
      const sameCompactedTurn = previous?.state === "compacted" && previous.turnId === turnId;
      baseEntry.state = "compacted";
      baseEntry.compactedAtMs = sameCompactedTurn ? (previous?.compactedAtMs ?? nowMs) : nowMs;
      baseEntry.reason = sameCompactedTurn ? previous.reason : "manual";
      this.replaceTracked(agent.id, baseEntry);
      this.emit();
      return;
    }

    if (turnId === null) {
      if (this.disposed || this.getScheduleSeq(agent.id) > startScheduleSeq) return;
      const existing = this.tracked.get(agent.id);
      if (existing && existing.isRunning && !busy) {
        existing.isRunning = false;
        this.emit();
      }
      return;
    }

    if (this.disposed || this.getScheduleSeq(agent.id) > startScheduleSeq) {
      return;
    }

    const latestTail = latestTurnId(tailEntries);
    if (latestTail !== turnId) {
      const current = this.tracked.get(agent.id);
      if (
        current &&
        (current.turnId !== turnId || current.state === "scheduled" || current.state === "compacted")
      ) {
        return;
      }
      this.bumpMutation(agent.id);
      this.replaceTracked(agent.id, baseEntry);
      this.emit();
      return;
    }

    if (!pending && prior && prior.sourceTurnId !== turnId &&
        prior.id === this.ledger.latestCompaction(agent.id)?.id) {
      if (prior.verificationState === "pending") {
        await this.ledger.recordPostCompactTokens(agent.id, usedTokens, nowMs, null, prior.attemptId);
      }
      await this.ledger.recordPostCompactTurn(
        agent.id, cacheStatus.hitPercent, cacheStatus.turnCallCount ?? 1, nowMs, prior.attemptId, turnId,
      );
      if (this.disposed || this.getScheduleSeq(agent.id) > startScheduleSeq) return;
    }

    this.bumpMutation(agent.id);
    if (
      busy ||
      this.wasDispatched(agent.id, turnId, snap?.metadata) ||
      this.pendingCompactions.has(agent.id) ||
      !policy.autoEnabled ||
      idleMinutes === null ||
      idleMinutes <= 0 ||
      usedTokens < config.tokenThreshold
    ) {
      this.replaceTracked(agent.id, baseEntry);
      this.emit();
      return;
    }

    baseEntry.state = "scheduled";
    baseEntry.dueAtMs = nowMs + idleMinutes * 60_000;
    this.replaceTracked(agent.id, baseEntry);
    this.armTimer(baseEntry, paseo);
    this.emit();
  }

  async setSessionAuto(
    agentId: string,
    enabled: boolean,
    paseo: PaseoApi,
  ): Promise<{
    ok: boolean;
    autoEnabled: boolean;
    autoOverride: AutoOverride;
    message: string;
  }> {
    if (this.disposed) {
      return { ok: false, autoEnabled: false, autoOverride: "default", message: "插件已停止" };
    }
    await this.restored;
    const bgPaseo = this.resolveBackgroundPaseo(paseo) ?? paseo;
    const config = await this.syncSettings();
    const session = paseo.agents.ref(agentId);
    try {
      const refreshed = await session.refresh();
      const snap = refreshed?.agent ?? session.current();
      if (!snap) {
        return { ok: false, autoEnabled: false, autoOverride: "default", message: "未找到该会话" };
      }
      if (snap.archivedAt) {
        return { ok: false, autoEnabled: false, autoOverride: "default", message: "会话已归档" };
      }
      if (snap.background) {
        return { ok: false, autoEnabled: false, autoOverride: "default", message: "后台内部任务不支持闲置压缩" };
      }
      if (normalizeEngine(snap.provider) === null) {
        return {
          ok: false,
          autoEnabled: false,
          autoOverride: "default",
          message: "当前引擎暂仅支持只读观测缓存，不支持自动压缩",
        };
      }

      const sessionKind = classifySession(snap);
      const nextMetaValue = metadataValueForOverride(sessionKind, enabled);
      await session.setMetadata({ [AUTO_COMPACT_OVERRIDE_METADATA_KEY]: nextMetaValue });
      const mySeq = this.bumpMutation(agentId);

      const autoOverride: AutoOverride =
        nextMetaValue === true ? "on" : nextMetaValue === false ? "off" : "default";
      const autoEnabled = resolveAutoEnabled(sessionKind, autoOverride);
      const snapUsedTokens = snap.lastUsage?.contextWindowUsedTokens ?? 0;
      const nowMs = Date.now();
      const existing = this.tracked.get(agentId);
      const usedTokens =
        snapUsedTokens > 0
          ? snapUsedTokens
          : snap.status === "closed"
            ? (existing?.usedTokens ?? 0)
            : 0;
      const { cacheStatus } = await observeSessionCacheStatus(snap, {
        fallbackLastCallAtMs: existing?.turnId ? existing.completedAtMs : null,
      });
      if (this.disposed || this.getMutationSeq(agentId) !== mySeq) {
        return {
          ok: true,
          autoEnabled,
          autoOverride,
          message: enabled ? "已更新自动压缩设置" : "已为本会话关闭自动压缩",
        };
      }
      const isRunning = isAgentBusyForCompaction(snap);
      const model = snap.model ?? snap.runtimeInfo?.model ?? existing?.model ?? null;

      const entry: TrackedEntry = existing ?? {
        agentId: snap.id,
        workspaceId: snap.workspaceId ?? null,
        title: snap.title ?? null,
        provider: snap.provider,
        model,
        sessionKind,
        autoOverride,
        autoEnabled,
        isRunning,
        turnId: null,
        usedTokens,
        completedAtMs: cacheStatus.lastCallAtMs ?? parseIsoMs(snap.updatedAt) ?? nowMs,
        dueAtMs: null,
        compactedAtMs: null,
        cacheStatus,
        state: "monitoring",
      };

      this.clearTimer(entry);
      entry.workspaceId = snap.workspaceId ?? entry.workspaceId;
      entry.title = snap.title ?? entry.title;
      entry.provider = snap.provider;
      entry.model = model;
      entry.usedTokens = usedTokens;
      entry.sessionKind = sessionKind;
      entry.autoOverride = autoOverride;
      entry.autoEnabled = autoEnabled;
      entry.isRunning = isRunning;
      entry.cacheStatus = cacheStatus;

      if (!autoEnabled) {
        if (entry.state === "scheduled" || entry.state === "skipped") {
          entry.state = "monitoring";
        }
        entry.dueAtMs = null;
        entry.reason = undefined;
        this.replaceTracked(agentId, entry);
        this.emit();
        return {
          ok: true,
          autoEnabled,
          autoOverride,
          message: autoOverride === "default" ? "已恢复默认关闭自动压缩" : "已为本会话关闭自动压缩",
        };
      }

      const idleMinutes = idleMinutesForProvider(snap.provider, config);
      if (
        !this.pendingCompactions.has(agentId) &&
        idleMinutes !== null &&
        idleMinutes > 0 &&
        !isRunning &&
        usedTokens >= config.tokenThreshold
      ) {
        const { entries } = await session.timeline.refetch({
          direction: "tail",
          limit: 1,
          wholeTurns: true,
        });
        if (this.disposed || this.getMutationSeq(agentId) !== mySeq) {
          return {
            ok: true,
            autoEnabled,
            autoOverride,
            message: "已更新自动压缩设置",
          };
        }
        const tailEntries = entries as unknown as readonly TailTimelineEntry[];
        const latestTailTurnId = latestTurnId(tailEntries);
        const alreadyCompacted =
          latestTailTurnId !== null &&
          (this.wasDispatched(agentId, latestTailTurnId, snap.metadata) ||
            isCompactionTurn(tailEntries, latestTailTurnId) ||
            (entry.state === "compacted" &&
              (!entry.turnId || entry.turnId === latestTailTurnId)));

        if (latestTailTurnId && !alreadyCompacted) {
          entry.turnId = latestTailTurnId;
          entry.completedAtMs = nowMs;
          entry.state = "scheduled";
          entry.dueAtMs = nowMs + idleMinutes * 60_000;
          entry.reason = undefined;
          this.replaceTracked(agentId, entry);
          this.armTimer(entry, bgPaseo);
          this.emit();
          return {
            ok: true,
            autoEnabled,
            autoOverride,
            message: `已开启本会话自动压缩，${idleMinutes} 分钟后检查执行`,
          };
        }
      }

      if (entry.state === "scheduled" || entry.state === "skipped") {
        entry.state = "monitoring";
      }
      entry.dueAtMs = null;
      entry.reason = undefined;
      this.replaceTracked(agentId, entry);
      this.emit();
      return {
        ok: true,
        autoEnabled,
        autoOverride,
        message: autoOverride === "default" ? "已恢复默认开启自动压缩" : "已为本会话开启自动压缩",
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, autoEnabled: false, autoOverride: "default", message };
    }
  }

  private async reserveDispatch(
    dispatch: CompactionDispatch,
    session: ReturnType<PaseoApi["agents"]["ref"]>,
  ): Promise<boolean> {
    try {
      await this.ledger.reserveDispatch(dispatch);
      return false;
    } catch (error) {
      if (!dispatch.sourceTurnId) throw error;
      console.warn("[paseo-idle-compact] Cannot reserve ledger dispatch. Recording the source turn on the session.", error);
      await session.setMetadata({ [FALLBACK_SOURCE_KEY]: dispatch.sourceTurnId });
      return true;
    }
  }

  private async releaseDispatch(
    agentId: string,
    messageId: string,
    session: ReturnType<PaseoApi["agents"]["ref"]>,
    usedFallbackMetadata: boolean,
  ): Promise<void> {
    await this.ledger.releaseDispatch(agentId, messageId);
    if (usedFallbackMetadata) {
      await session.setMetadata({ [FALLBACK_SOURCE_KEY]: null }).catch(() => {});
    }
  }

  private getActivePendingCompaction(agentId: string, nowMs = Date.now()): CompactionDispatch | undefined {
    const pending = this.pendingCompactions.get(agentId);
    if (!pending) return undefined;
    if (nowMs - pending.sentAtMs > PENDING_COMPACTION_TTL_MS || !requiresTurnConfirmation(pending.engine)) {
      this.pendingCompactions.delete(agentId);
      if (pending.sourceTurnId) this.compactedTurns.set(agentId, pending.sourceTurnId);
      void this.ledger.recordAttempt({
        ...pending, atMs: pending.sentAtMs, attemptId: pending.messageId, outcome: "compacted",
        verificationState: requiresTurnConfirmation(pending.engine) ? "unverified" : "pending",
      }).catch((error) => console.warn("[paseo-idle-compact] Cannot persist recovered attempt.", error));
      return undefined;
    }
    return pending;
  }

  async compactNow(agentId: string, paseo: PaseoApi): Promise<{ ok: boolean; message: string }> {
    await this.restored;
    if (this.disposed) return { ok: false, message: "插件已停止" };
    if (this.getActivePendingCompaction(agentId) || this.evaluatingAgents.has(agentId)) {
      return { ok: false, message: "压缩已在执行中" };
    }
    this.resolveBackgroundPaseo(paseo);
    this.evaluatingAgents.add(agentId);
    const session = paseo.agents.ref(agentId);
    try {
      const refreshed = await session.refresh();
      if (this.disposed) return { ok: false, message: "插件已停止" };
      const snap = refreshed?.agent ?? session.current();
      if (snap?.archivedAt || session.archivedAt) {
        return { ok: false, message: "会话已归档" };
      }
      const existingBeforeSend = this.tracked.get(agentId);
      const provider = snap?.provider ?? existingBeforeSend?.provider ?? "";
      const engine = normalizeEngine(provider);
      if (!engine) {
        return { ok: false, message: "当前引擎暂仅支持只读观测，请直接在对话中使用原生命令" };
      }
      const { commands } = await session.commands();
      if (this.disposed) return { ok: false, message: "插件已停止" };
      const hasCompactCommand = commands.some(
        ({ name, kind }) => name === "compact" && kind === "command",
      );
      if (!hasCompactCommand) {
        return { ok: false, message: "当前引擎未提供 /compact 命令" };
      }
      const usedTokens =
        snap?.lastUsage?.contextWindowUsedTokens ?? session.lastUsage?.contextWindowUsedTokens ?? 0;
      const nowMs = Date.now();
      const messageId = manualCompactionMessageId(nowMs) + ":" + crypto.randomUUID();
      const existingPreSend = this.tracked.get(agentId);
      const title = snap?.title ?? existingPreSend?.title ?? null;
      const model = snap?.model ?? snap?.runtimeInfo?.model ?? existingPreSend?.model ?? null;
      const sourceTurnIdBeforeSend = existingPreSend?.turnId ?? latestTurnId(
        (await session.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })
          .catch(() => ({ entries: [] }))).entries as unknown as readonly TailTimelineEntry[],
      );
      const prior = this.ledger.latestCompaction(agentId);
      if (prior?.verificationState === "pending" && prior.sourceTurnId === sourceTurnIdBeforeSend &&
          nowMs - prior.atMs <= PENDING_COMPACTION_TTL_MS) {
        return { ok: false, message: "已发送压缩命令，正在等待本回合的压缩结果" };
      }
      const dispatch: CompactionDispatch = {
        agentId, workspaceId: snap?.workspaceId ?? existingPreSend?.workspaceId ?? null,
        trigger: "manual", sourceTurnId: sourceTurnIdBeforeSend, messageId, sentAtMs: nowMs,
        engine, provider, model, title, preTokens: usedTokens,
      };
      const usedFallbackMetadata = await this.reserveDispatch(dispatch, session);
      if (this.disposed || session.current()?.archivedAt) {
        await this.releaseDispatch(agentId, messageId, session, usedFallbackMetadata);
        return { ok: false, message: "会话已关闭" };
      }
      const pendingRecord = requiresTurnConfirmation(engine) ? dispatch : null;
      if (pendingRecord) this.pendingCompactions.set(agentId, pendingRecord);
      const sendScheduleSeq = this.bumpMutation(agentId, true);
      try {
        await session.send(COMPACT_COMMAND, {
          activeTurnBehavior: "queue",
          messageId,
        });
      } catch (error) {
        if (pendingRecord && this.pendingCompactions.get(agentId) === pendingRecord) {
          this.pendingCompactions.delete(agentId);
        }
        await this.releaseDispatch(agentId, messageId, session, usedFallbackMetadata);
        throw error;
      }
      if (this.disposed) {
        return { ok: false, message: "插件已停止" };
      }
      if (pendingRecord) {
        // Fast completion/failure may already have settled & removed pendingRecord during await send().
        if (this.pendingCompactions.get(agentId) !== pendingRecord) {
          return { ok: true, message: "已排队执行 /compact" };
        }
        const existing = this.tracked.get(agentId);
        if (existing) {
          this.clearTimer(existing);
          existing.usedTokens = usedTokens;
          existing.isRunning = true;
          existing.dueAtMs = null;
          if (existing.state !== "compacted") {
            existing.state = "monitoring";
            existing.reason = undefined;
          }
        }
        this.emit();
        return { ok: true, message: "已排队执行 /compact" };
      }
      const supersededDuringSend = this.getScheduleSeq(agentId) !== sendScheduleSeq;
      const existing = this.tracked.get(agentId);
      let compactedTurnId = sourceTurnIdBeforeSend;
      if (!compactedTurnId && !supersededDuringSend) {
        const tail = await session.timeline
          .refetch({ direction: "tail", limit: 1, wholeTurns: true })
          .catch(() => null);
        if (tail && this.getScheduleSeq(agentId) === sendScheduleSeq) {
          compactedTurnId = latestTurnId(tail.entries as unknown as readonly TailTimelineEntry[]);
        }
      }
      const stillMatchesSource =
        !supersededDuringSend &&
        this.getScheduleSeq(agentId) === sendScheduleSeq &&
        (!existing?.turnId || !compactedTurnId || existing.turnId === compactedTurnId);
      if (stillMatchesSource) {
        if (compactedTurnId) {
          this.compactedTurns.set(agentId, compactedTurnId);
        }
        if (existing) {
          this.clearTimer(existing);
          existing.usedTokens = usedTokens;
          if (!existing.turnId && compactedTurnId) existing.turnId = compactedTurnId;
          existing.state = "compacted";
          existing.dueAtMs = null;
          existing.compactedAtMs = nowMs;
          existing.reason = "manual";
          this.pushAction(existing, "compacted", "manual");
        }
      }
      if (engine) {
        await this.ledger
          .recordAttempt({
            atMs: nowMs,
            attemptId: messageId,
            sourceTurnId: compactedTurnId,
            verificationState: "pending",
            agentId,
            title,
            engine,
            provider,
            model,
            trigger: "manual",
            outcome: "compacted",
            reason: "manual",
            preTokens: usedTokens,
          })
          .catch((error) => {
            console.warn("[paseo-idle-compact] failed to record manual compaction:", error);
          });
        this.invalidateDashboardCache();
      }
      this.emit();
      return { ok: true, message: "已排队执行 /compact" };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, message };
    } finally {
      this.evaluatingAgents.delete(agentId);
      this.rearmIfScheduledWithoutTimer(agentId, paseo);
    }
  }

  async evaluateEntry(agentId: string, paseo: PaseoApi): Promise<boolean> {
    if (this.disposed || this.getActivePendingCompaction(agentId) || this.evaluatingAgents.has(agentId)) {
      return false;
    }
    paseo = this.resolveBackgroundPaseo(paseo) ?? paseo;
    const entry = this.tracked.get(agentId);
    if (!entry || entry.state !== "scheduled" || !entry.turnId) return false;

    const expectedTurnId = entry.turnId;
    const expectedScheduleSeq = this.getScheduleSeq(agentId);
    const isStillValid = (): boolean =>
      !this.disposed &&
      !this.getActivePendingCompaction(agentId) &&
      this.tracked.get(agentId) === entry &&
      entry.state === "scheduled" &&
      entry.turnId === expectedTurnId &&
      this.getScheduleSeq(agentId) === expectedScheduleSeq;

    this.evaluatingAgents.add(agentId);
    const engine = normalizeEngine(entry.provider);
    let sendStarted = false;

    try {
      const config = await this.syncSettings();
      if (!isStillValid()) return false;
      const session = paseo.agents.ref(agentId);

      const refreshed = await session.refresh();
      if (!isStillValid()) return false;
      const snap = refreshed?.agent ?? session.current();
      const snapUsedTokens =
        snap?.lastUsage?.contextWindowUsedTokens ?? session.lastUsage?.contextWindowUsedTokens ?? 0;
      const usedTokens =
        snapUsedTokens > 0
          ? snapUsedTokens
          : snap?.status === "closed"
            ? entry.usedTokens
            : 0;
      entry.usedTokens = usedTokens;

      if (snap) {
        if (snap.internal) {
          this.cancelAgent(agentId, true);
          return false;
        }
        const policy = resolveSessionPolicy(snap);
        entry.sessionKind = policy.sessionKind;
        entry.autoOverride = policy.autoOverride;
        entry.autoEnabled = policy.autoEnabled;
        entry.isRunning = isAgentBusyForCompaction(snap);
        entry.model = snap.model ?? snap.runtimeInfo?.model ?? entry.model;
        const { cacheStatus } = await observeSessionCacheStatus(snap, {
          fallbackLastCallAtMs: entry.completedAtMs,
        });
        if (!isStillValid()) return false;
        entry.cacheStatus = cacheStatus;
      }

      const { commands } = await session.commands();
      if (!isStillValid()) return false;
      const hasCompactCommand = commands.some(
        ({ name, kind }) => name === "compact" && kind === "command",
      );

      const { entries } = await session.timeline.refetch({
        direction: "tail",
        limit: 1,
        wholeTurns: true,
      });
      if (!isStillValid()) return false;
      const tailEntries = entries as unknown as readonly TailTimelineEntry[];
      const latestTailTurnId = latestTurnId(tailEntries);
      const wasCompactionTurn = isCompactionTurn(tailEntries, entry.turnId);

      const decision = evaluateCompactionCandidate(
        {
          agentId: entry.agentId,
          provider: entry.provider,
          autoEnabled: entry.autoEnabled,
          turnId: entry.turnId,
          completedAtMs: entry.completedAtMs,
          usedTokens,
          archived: Boolean(snap?.archivedAt ?? session.archivedAt),
          hasActiveTurn: entry.isRunning || (snap ? isAgentBusyForCompaction(snap) : Boolean(session.activeTurn)),
          hasCompactCommand,
          latestTailTurnId,
          wasCompactionTurn,
          cacheStatus: entry.cacheStatus,
          lastCompactedTurnId: this.wasDispatched(agentId, entry.turnId, snap?.metadata) ? entry.turnId : null,
        },
        config,
        Date.now(),
      );

      if (decision.action === "wait") {
        entry.dueAtMs = decision.dueAtMs;
        this.armTimer(entry, paseo);
        this.emit();
        return false;
      }

      this.clearTimer(entry);
      entry.dueAtMs = null;

      if (decision.action === "skip") {
        this.bumpMutation(agentId);
        entry.state = decision.reason === "session-auto-disabled" ? "monitoring" : "skipped";
        entry.reason = decision.reason === "session-auto-disabled" ? undefined : decision.reason;
        this.pushAction(entry, "skipped", decision.reason);
        if (engine) {
          await this.ledger.recordAttempt({
            agentId: entry.agentId,
            title: entry.title,
            engine,
            provider: entry.provider,
            model: entry.model,
            trigger: "auto",
            outcome: "skipped",
            reason: decision.reason,
            preTokens: entry.usedTokens,
          });
          this.invalidateDashboardCache();
        }
        this.emit();
        return false;
      }

      if (decision.action === "dry_run") {
        this.bumpMutation(agentId);
        entry.state = "dry_run";
        entry.reason = "dry-run";
        this.pushAction(entry, "dry_run", "dry-run");
        if (engine) {
          await this.ledger.recordAttempt({
            agentId: entry.agentId,
            title: entry.title,
            engine,
            provider: entry.provider,
            model: entry.model,
            trigger: "auto",
            outcome: "dry_run",
            reason: "dry-run",
            preTokens: entry.usedTokens,
          });
          this.invalidateDashboardCache();
        }
        console.log(
          `[paseo-idle-compact] dry-run ${entry.provider} ${entry.agentId} tokens=${entry.usedTokens}`,
        );
        this.emit();
        return true;
      }

      if (!engine) return false;
      const expiresAtMs = entry.cacheStatus?.expiresAtMs;
      if (expiresAtMs != null && expiresAtMs <= Date.now()) {
        entry.state = "skipped";
        entry.reason = "cache-expired";
        this.pushAction(entry, "skipped", entry.reason);
        this.emit();
        return false;
      }
      const dispatch: CompactionDispatch = {
        agentId, workspaceId: entry.workspaceId, trigger: "auto", sourceTurnId: entry.turnId,
        messageId: decision.messageId, sentAtMs: Date.now(), engine, provider: entry.provider,
        model: entry.model, title: entry.title, preTokens: entry.usedTokens,
      };
      const usedFallbackMetadata = await this.reserveDispatch(dispatch, session);
      const latestSnap = session.current();
      if (
        !isStillValid() ||
        entry.isRunning ||
        !entry.autoEnabled ||
        (latestSnap ? isAgentBusyForCompaction(latestSnap) : Boolean(session.activeTurn))
      ) {
        await this.releaseDispatch(agentId, decision.messageId, session, usedFallbackMetadata);
        return false;
      }
      if (expiresAtMs != null && expiresAtMs <= Date.now()) {
        await this.releaseDispatch(agentId, decision.messageId, session, usedFallbackMetadata);
        entry.state = "skipped";
        entry.reason = "cache-expired";
        this.pushAction(entry, "skipped", entry.reason);
        this.emit();
        return false;
      }
      const pendingRecord = requiresTurnConfirmation(engine) ? dispatch : null;
      if (pendingRecord) this.pendingCompactions.set(agentId, pendingRecord);
      this.bumpMutation(agentId);
      sendStarted = true;

      try {
        await session.send(COMPACT_COMMAND, {
          activeTurnBehavior: "queue",
          messageId: decision.messageId,
        });
      } catch (error) {
        if (pendingRecord && this.pendingCompactions.get(agentId) === pendingRecord) {
          this.pendingCompactions.delete(agentId);
        }
        await this.releaseDispatch(agentId, decision.messageId, session, usedFallbackMetadata);
        throw error;
      }
      if (this.disposed) return false;
      const sentAtMs = Date.now();
      if (pendingRecord) {
        if (this.pendingCompactions.get(agentId) !== pendingRecord) {
          return true;
        }
        entry.isRunning = true;
        entry.state = "monitoring";
        entry.dueAtMs = null;
        entry.reason = undefined;
        console.log(
          `[paseo-idle-compact] queued ${entry.provider} ${entry.agentId} tokens=${entry.usedTokens}`,
        );
        this.emit();
        return true;
      }
      this.compactedTurns.set(agentId, entry.turnId);
      entry.state = "compacted";
      entry.compactedAtMs = sentAtMs;
      entry.reason = undefined;
      this.pushAction(entry, "compacted");
      if (engine) {
        await this.ledger
          .recordAttempt({
            atMs: sentAtMs,
            attemptId: decision.messageId,
            sourceTurnId: expectedTurnId,
            verificationState: "pending",
            agentId: entry.agentId,
            title: entry.title,
            engine,
            provider: entry.provider,
            model: entry.model,
            trigger: "auto",
            outcome: "compacted",
            preTokens: entry.usedTokens,
          })
          .catch((error) => {
            console.warn("[paseo-idle-compact] failed to persist compaction ledger:", error);
          });
        this.invalidateDashboardCache();
      }
      console.log(
        `[paseo-idle-compact] compacted ${entry.provider} ${entry.agentId} tokens=${entry.usedTokens}`,
      );
      this.emit();
      return true;
    } catch (error) {
      if (this.disposed || this.tracked.get(agentId) !== entry || (!sendStarted && !isStillValid())) {
        return false;
      }
      this.clearTimer(entry);
      const message = error instanceof Error ? error.message : String(error);
      this.bumpMutation(agentId);
      entry.state = "failed";
      entry.dueAtMs = null;
      entry.reason = message;
      this.pushAction(entry, "failed", message);
      if (engine) {
        await this.ledger
          .recordAttempt({
            agentId: entry.agentId,
            title: entry.title,
            engine,
            provider: entry.provider,
            model: entry.model,
            trigger: "auto",
            outcome: "failed",
            reason: message,
            preTokens: entry.usedTokens,
          })
          .catch((ledgerErr) => {
            console.warn("[paseo-idle-compact] failed to persist failure ledger:", ledgerErr);
          });
        this.invalidateDashboardCache();
      }
      console.error(
        `[paseo-idle-compact] failed ${entry.provider} ${entry.agentId}: ${message}`,
      );
      this.emit();
      return false;
    } finally {
      this.evaluatingAgents.delete(agentId);
      this.rearmIfScheduledWithoutTimer(agentId, paseo);
    }
  }

  async sweepAll(paseo: PaseoApi): Promise<{ checked: number; triggered: number }> {
    const bgPaseo = this.resolveBackgroundPaseo(paseo) ?? paseo;
    const ids = [...this.tracked.values()]
      .filter((entry) => entry.state === "scheduled")
      .map((entry) => entry.agentId);
    let triggered = 0;
    for (const id of ids) {
      if (await this.evaluateEntry(id, bgPaseo)) {
        triggered += 1;
      }
    }
    return { checked: ids.length, triggered };
  }

  snapshot(): StatusSnapshot {
    return {
      nowMs: Date.now(),
      config: this.config,
      tracked: [...this.tracked.values()].map(({ timer: _timer, ...rest }) => rest),
      recentActions: [...this.recentActions],
    };
  }

  dispose(): void {
    this.disposed = true;
    if (this.watchRetryTimer) {
      clearTimeout(this.watchRetryTimer);
      this.watchRetryTimer = null;
    }
    if (this.hydrateRetryTimer) {
      clearTimeout(this.hydrateRetryTimer);
      this.hydrateRetryTimer = null;
    }
    this.stopAgentWatch?.();
    this.stopAgentWatch = null;
    for (const entry of this.tracked.values()) {
      this.clearTimer(entry);
    }
    this.tracked.clear();
    this.ensureInFlight.clear();
    this.evaluatingAgents.clear();
    this.mutationSeq.clear();
    this.scheduleSeq.clear();
    this.compactedTurns.clear();
    this.pendingCompactions.clear();
    this.dashboards.clear();
    this.listeners.clear();
    clearTelemetryCaches();
  }

  private emit(): void {
    if (this.listeners.size === 0) return;
    const snap = this.snapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  private armTimer(entry: TrackedEntry, paseo: PaseoApi): void {
    this.clearTimer(entry);
    if (entry.dueAtMs === null) return;
    const bgPaseo = this.resolveBackgroundPaseo(paseo) ?? paseo;
    const delayMs = Math.max(0, entry.dueAtMs - Date.now());
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      void this.evaluateEntry(entry.agentId, bgPaseo).catch((error) => {
        console.warn("[paseo-idle-compact] evaluateEntry timer failed:", error);
      });
    }, delayMs);
  }

  private clearTimer(entry: TrackedEntry): void {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
  }

  private pushAction(
    entry: TrackedEntry,
    outcome: ActionRecord["outcome"],
    reason?: string,
  ): void {
    this.recentActions.unshift({
      atMs: Date.now(),
      agentId: entry.agentId,
      title: entry.title,
      provider: entry.provider,
      turnId: entry.turnId,
      usedTokens: entry.usedTokens,
      outcome,
      reason,
    });
    if (this.recentActions.length > MAX_RECENT_ACTIONS) {
      this.recentActions.length = MAX_RECENT_ACTIONS;
    }
  }
}
