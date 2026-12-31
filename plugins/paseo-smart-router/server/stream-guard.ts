import { createHash } from "node:crypto";
import type {
  PluginHandlerContext,
  PluginHookAgent,
  PluginNotifications,
  PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import type { PaseoAgent, PaseoAgentTimelineEvent } from "@getpaseo/client";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { extractParentAgentLink } from "../shared/agent-helpers";
import { isHiddenHelperAgent } from "../shared/bot-identity";
import {
  formatStreamGuardNotice,
  isStreamGuardOptedOut,
  isTurnSuppressedByStreamGuard,
  parseStreamGuardLastTripMetadata,
  STREAM_GUARD_LAST_TRIP_METADATA_KEY,
  STREAM_GUARD_RECOVERY_SUPPRESS_WINDOW_MS,
  STREAM_GUARD_TIMELINE_KIND,
  type StreamGuardDetectionDetail,
  type StreamGuardLastTripMetadata,
  type StreamGuardRule,
  type StreamGuardTripStatus,
} from "../shared/stream-guard";
import type { SmartRouterConfig } from "../shared/settings";
import { StreamTurnDetector } from "./stream-guard-detector";
import {
  hasDispatchedLocalStreamGuardCancel,
  isTurnSuppressedByLocalStreamGuardStore,
  writeLocalStreamGuardTrip,
} from "./stream-guard-store";

type Paseo = PluginHandlerContext["paseo"];
type AgentHandle = ReturnType<Paseo["agents"]["ref"]>;

const DEFAULT_NEXT_TURN_IDLE_MS = 15_000;
const DEFAULT_REFRESH_TIMEOUT_MS = 2_000;
const DEFAULT_REATTACH_DELAY_MS = 200;
const DEFAULT_REFRESH_RETRY_DELAY_MS = 250;
const MAX_PENDING_LIVE_EVENTS = 1_000;
const MAX_SEED_PAGES = 2;
const MAX_REATTACH_PER_TURN = 2;
const MAX_REFRESH_RETRIES_PER_TURN = 2;
const MAX_STARTUP_PAGES = 20;

type AttachSource = "startup" | "turn_before" | "reattach";

interface SuppressedTurnRecord {
  turnId: string | null;
  trippedAtMs: number;
  rule: StreamGuardRule;
  status: StreamGuardTripStatus;
}

interface PendingTripCheck {
  readonly turnId: string | null;
  readonly promise: Promise<boolean>;
}

interface WatchedAgent {
  readonly agentId: string;
  readonly generation: number;
  readonly source: AttachSource;
  turnGeneration: number;
  turnId: string | null;
  readonly detector: StreamTurnDetector;
  seeding: boolean;
  pendingLive: PaseoAgentTimelineEvent[];
  seededEpoch: string | null;
  seededMaxSeq: number;
  turnEnded: boolean;
  trippedTurnKey: string | null;
  reattachCountForTurn: number;
  refreshRetryCountForTurn: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  refreshRetryTimer: ReturnType<typeof setTimeout> | null;
  unsubscribe: (() => void) | null;
  provider: string | null;
  title: string | null;
  workspaceId: string | null;
  parentAgentId: string | null;
  background: boolean;
}

export interface StreamGuardCoordinatorDeps {
  readonly getConfig: () => SmartRouterConfig;
  readonly isSettingsUsable: () => boolean;
  readonly pluginPaseo?: Paseo | null;
  readonly notifications?: PluginNotifications;
  readonly dataDir?: string | null;
  readonly nowMs?: () => number;
  readonly nextTurnIdleMs?: number;
  readonly refreshTimeoutMs?: number;
  readonly reattachDelayMs?: number;
  readonly refreshRetryDelayMs?: number;
}

type TimelinePageEntryLike = {
  readonly seqStart?: number;
  readonly seqEnd?: number;
  readonly turnId?: string | null;
  readonly item?: {
    readonly type?: string;
    readonly text?: unknown;
    readonly messageId?: string;
  };
};

type TimelinePageLike = {
  readonly epoch?: string;
  readonly entries?: TimelinePageEntryLike[];
  readonly hasOlder?: boolean;
  readonly startCursor?: unknown;
  readonly endCursor?: { readonly seq?: number } | null;
  readonly error?: unknown;
  readonly staleCursor?: boolean;
  readonly agent?: PaseoAgent | null;
};

type RefreshOutcome =
  | { readonly ok: true; readonly agent: PaseoAgent | null }
  | { readonly ok: false };

function makeTurnKey(
  agentId: string,
  turnId: string | null,
  generation: number,
  turnGeneration: number,
): string {
  return `${agentId}:${generation}:${turnGeneration}:${turnId ?? "unknown"}`;
}

function makeCancelLedgerKey(agentId: string, turnId: string): string {
  return `${agentId}\0${turnId}`;
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ readonly timedOut: false; readonly value: T } | { readonly timedOut: true }> {
  if (timeoutMs <= 0) {
    return { timedOut: false, value: await promise };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      new Promise<{ readonly timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class StreamGuardCoordinator {
  private readonly watchers = new Map<string, WatchedAgent>();
  private readonly suppressedTurns = new Map<string, SuppressedTurnRecord>();
  private readonly pendingTripChecks = new Map<string, PendingTripCheck>();
  private readonly dispatchedCancels = new Map<string, number>();
  private readonly pendingReattachTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private nextGeneration = 1;
  private startupScanInFlight = false;
  private disposed = false;

  constructor(private readonly deps: StreamGuardCoordinatorDeps) {}

  private nowMs(): number {
    return this.deps.nowMs ? this.deps.nowMs() : Date.now();
  }

  private nextTurnIdleMs(): number {
    return this.deps.nextTurnIdleMs ?? DEFAULT_NEXT_TURN_IDLE_MS;
  }

  private refreshTimeoutMs(): number {
    return this.deps.refreshTimeoutMs ?? DEFAULT_REFRESH_TIMEOUT_MS;
  }

  private reattachDelayMs(): number {
    return this.deps.reattachDelayMs ?? DEFAULT_REATTACH_DELAY_MS;
  }

  private refreshRetryDelayMs(): number {
    return this.deps.refreshRetryDelayMs ?? DEFAULT_REFRESH_RETRY_DELAY_MS;
  }

  isEnabled(): boolean {
    return (
      !this.disposed &&
      this.deps.isSettingsUsable() &&
      this.deps.getConfig().policy.streamRunawayGuard === true
    );
  }

  private pruneDispatchedCancels(now: number): void {
    for (const [key, ts] of this.dispatchedCancels) {
      if (now - ts > STREAM_GUARD_RECOVERY_SUPPRESS_WINDOW_MS) {
        this.dispatchedCancels.delete(key);
      }
    }
  }

  private hasDispatchedCancel(
    agentId: string,
    turnId: string,
    metadata?: Readonly<Record<string, unknown>> | null,
  ): boolean {
    const now = this.nowMs();
    this.pruneDispatchedCancels(now);
    if (this.dispatchedCancels.has(makeCancelLedgerKey(agentId, turnId))) {
      return true;
    }
    const stored = parseStreamGuardLastTripMetadata(metadata?.[STREAM_GUARD_LAST_TRIP_METADATA_KEY]);
    if (stored && stored.turnId === turnId && stored.status !== "completed_before_cancel") {
      return true;
    }
    return hasDispatchedLocalStreamGuardCancel(agentId, turnId, now, this.deps.dataDir);
  }

  private markDispatchedCancel(agentId: string, turnId: string, now: number): void {
    this.pruneDispatchedCancels(now);
    this.dispatchedCancels.set(makeCancelLedgerKey(agentId, turnId), now);
  }

  private async safeRefresh(handle: AgentHandle): Promise<RefreshOutcome> {
    try {
      const raced = await withTimeout(handle.refresh(), this.refreshTimeoutMs());
      if (raced.timedOut) return { ok: false };
      return { ok: true, agent: raced.value?.agent ?? null };
    } catch {
      return { ok: false };
    }
  }

  /**
   * Synchronous + persisted suppression check used by recovery sweeps (`error-retry`,
   * `cyber-policy-failover`) and fast-path callers.
   */
  isSuppressingRecovery(
    agentId: string,
    turnId: string | null | undefined,
    metadata?: Readonly<Record<string, unknown>> | null,
    referenceMs?: number,
    lastUserMessageAt?: string | null,
  ): boolean {
    const now = referenceMs ?? this.nowMs();
    const record = this.suppressedTurns.get(agentId);
    if (record) {
      if (this.nowMs() - record.trippedAtMs > STREAM_GUARD_RECOVERY_SUPPRESS_WINDOW_MS) {
        this.suppressedTurns.delete(agentId);
      } else if (record.status !== "completed_before_cancel") {
        if (turnId && record.turnId) {
          if (record.turnId === turnId) return true;
        } else if (!turnId || !record.turnId) {
          const lastUserMs =
            typeof lastUserMessageAt === "string" && lastUserMessageAt.length > 0
              ? Date.parse(lastUserMessageAt)
              : Number.NaN;
          if (!Number.isFinite(lastUserMs) || lastUserMs <= record.trippedAtMs) {
            return true;
          }
        }
      }
    }
    if (isTurnSuppressedByStreamGuard(metadata, turnId, now, lastUserMessageAt)) {
      return true;
    }
    return isTurnSuppressedByLocalStreamGuardStore(
      agentId,
      turnId,
      now,
      lastUserMessageAt,
      this.deps.dataDir,
    );
  }

  /**
   * Async suppression gate for `agent.turn.after`. Waits for any in-flight label/opt-out
   * verification on the same turn so an opted-out session never loses recovery during refresh.
   */
  async isSuppressingRecoveryAsync(
    agentId: string,
    turnId: string | null | undefined,
    metadata?: Readonly<Record<string, unknown>> | null,
    lastUserMessageAt?: string | null,
  ): Promise<boolean> {
    const pending = this.pendingTripChecks.get(agentId);
    if (pending && (!turnId || !pending.turnId || pending.turnId === turnId)) {
      const raced = await withTimeout(pending.promise, this.refreshTimeoutMs());
      if (!raced.timedOut && raced.value === true) {
        return true;
      }
    }
    return this.isSuppressingRecovery(agentId, turnId, metadata, undefined, lastUserMessageAt);
  }

  /** Test/diagnostic helper returning currently watched agent IDs. */
  getWatchedAgentIds(): string[] {
    return Array.from(this.watchers.keys());
  }

  async start(paseo: Paseo): Promise<void> {
    if (!this.isEnabled() || this.startupScanInFlight) return;
    this.startupScanInFlight = true;
    try {
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < MAX_STARTUP_PAGES; pageIndex += 1) {
        if (!this.isEnabled()) return;
        const page = await paseo.agents.list({
          includeBackground: true,
          filter: { statuses: ["running", "initializing"] },
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
        });
        if (!page || !this.isEnabled()) return;
        for (const entry of page.entries) {
          const agent = entry.agent;
          if (!agent || agent.archivedAt) continue;
          if (agent.status !== "running" && agent.status !== "initializing") continue;
          if (isStreamGuardOptedOut({ labels: agent.labels, metadata: agent.metadata })) continue;
          const activeTurnId = agent.activeTurn?.turnId ?? null;
          if (activeTurnId && this.hasDispatchedCancel(agent.id, activeTurnId, agent.metadata)) {
            continue;
          }
          // Never let a stale startup page replace a fresher turn watcher attached in flight.
          const existing = this.watchers.get(agent.id);
          if (existing && !existing.turnEnded) continue;
          this.attachAgent(
            {
              id: agent.id,
              provider: agent.provider,
              title: agent.title,
              workspaceId: agent.workspaceId ?? null,
              parentAgentId: null,
              background: Boolean(agent.background),
              metadata: (agent.metadata as Record<string, unknown> | null | undefined) ?? null,
            },
            activeTurnId,
            paseo,
            "startup",
          );
        }
        const nextCursor = page.pageInfo?.nextCursor ?? undefined;
        if (!page.pageInfo?.hasMore || !nextCursor || nextCursor === cursor) break;
        cursor = nextCursor;
      }
    } finally {
      this.startupScanInFlight = false;
    }
  }

  onPolicyChanged(paseo: Paseo | null): void {
    if (!this.isEnabled()) {
      this.detachAll();
      return;
    }
    if (paseo) {
      void this.start(paseo).catch((error) => {
        console.warn("[smart-router:stream-guard] policy-enable scan failed", error);
      });
    }
  }

  onTurnBefore(agent: PluginHookAgent, turnId: string | null, paseo: Paseo): void {
    const priorSuppressed = this.suppressedTurns.get(agent.id);
    if (priorSuppressed && turnId && priorSuppressed.turnId && priorSuppressed.turnId !== turnId) {
      this.suppressedTurns.delete(agent.id);
    }
    if (!this.isEnabled()) return;
    if (isStreamGuardOptedOut({ metadata: agent.metadata })) {
      this.detachAgent(agent.id);
      return;
    }
    if (turnId && this.hasDispatchedCancel(agent.id, turnId, agent.metadata)) {
      this.detachAgent(agent.id);
      return;
    }
    this.attachAgent(
      {
        id: agent.id,
        provider: agent.provider,
        title: agent.title,
        workspaceId: agent.workspaceId,
        parentAgentId: agent.parentAgentId,
        background: agent.background,
        metadata: agent.metadata,
      },
      turnId,
      paseo,
      "turn_before",
    );
  }

  onTurnAfter(
    event: { agent: PluginHookAgent; outcome: PluginTurnOutcome; turnId: string | null },
  ): void {
    const watcher = this.watchers.get(event.agent.id);
    if (!watcher) return;
    if (event.turnId && watcher.turnId && event.turnId !== watcher.turnId) {
      return;
    }
    watcher.turnEnded = true;
    this.clearRefreshRetryTimer(watcher);
    if (!watcher.idleTimer) {
      this.detachAgent(event.agent.id, watcher.generation);
    }
  }

  onAgentEnded(agentId: string): void {
    this.clearPendingReattach(agentId);
    this.detachAgent(agentId);
    this.suppressedTurns.delete(agentId);
  }

  dispose(): void {
    this.disposed = true;
    this.detachAll();
    this.suppressedTurns.clear();
  }

  private clearPendingReattach(agentId: string): void {
    const timer = this.pendingReattachTimers.get(agentId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.pendingReattachTimers.delete(agentId);
    }
  }

  private clearRefreshRetryTimer(watcher: WatchedAgent): void {
    if (watcher.refreshRetryTimer !== null) {
      clearTimeout(watcher.refreshRetryTimer);
      watcher.refreshRetryTimer = null;
    }
  }

  private detachAll(): void {
    for (const agentId of Array.from(this.pendingReattachTimers.keys())) {
      this.clearPendingReattach(agentId);
    }
    for (const agentId of Array.from(this.watchers.keys())) {
      this.detachAgent(agentId);
    }
  }

  private detachAgent(agentId: string, expectedGeneration?: number): void {
    const existing = this.watchers.get(agentId);
    if (!existing) return;
    if (expectedGeneration !== undefined && existing.generation !== expectedGeneration) return;
    this.watchers.delete(agentId);
    if (existing.idleTimer !== null) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = null;
    }
    this.clearRefreshRetryTimer(existing);
    const unsub = existing.unsubscribe;
    existing.unsubscribe = null;
    if (unsub) {
      try {
        unsub();
      } catch {
        // Ignore teardown errors on already-closed streams.
      }
    }
  }

  private isCurrentWatcher(watcher: WatchedAgent): boolean {
    return (
      !this.disposed &&
      this.isEnabled() &&
      this.watchers.get(watcher.agentId)?.generation === watcher.generation
    );
  }

  private isSameActiveTurn(
    watcher: WatchedAgent,
    expectedTurnGeneration: number,
    expectedTurnId: string | null,
  ): boolean {
    return (
      this.isCurrentWatcher(watcher) &&
      watcher.turnGeneration === expectedTurnGeneration &&
      !watcher.turnEnded &&
      (!expectedTurnId || watcher.turnId === expectedTurnId)
    );
  }

  private transitionWatcherToNewTurn(watcher: WatchedAgent, nextTurnId: string): void {
    if (watcher.idleTimer !== null) {
      clearTimeout(watcher.idleTimer);
      watcher.idleTimer = null;
    }
    this.clearRefreshRetryTimer(watcher);
    const priorSuppressed = this.suppressedTurns.get(watcher.agentId);
    if (priorSuppressed && priorSuppressed.turnId && priorSuppressed.turnId !== nextTurnId) {
      this.suppressedTurns.delete(watcher.agentId);
    }
    watcher.turnGeneration += 1;
    watcher.turnId = nextTurnId;
    watcher.turnEnded = false;
    watcher.trippedTurnKey = null;
    watcher.reattachCountForTurn = 0;
    watcher.refreshRetryCountForTurn = 0;
    watcher.detector.resetAll();
  }

  private attachAgent(
    agent: {
      id: string;
      provider: string | null;
      title: string | null;
      workspaceId: string | null;
      parentAgentId: string | null;
      background: boolean;
      metadata?: Record<string, unknown> | null;
    },
    turnId: string | null,
    paseo: Paseo,
    source: AttachSource,
    reattachCount = 0,
  ): void {
    const handle = paseo.agents.ref(agent.id);
    if (typeof handle?.timeline?.subscribe !== "function") return;
    this.clearPendingReattach(agent.id);

    const existing = this.watchers.get(agent.id);
    if (existing && existing.unsubscribe) {
      if (source === "startup" && !existing.turnEnded) {
        return;
      }
      if (!existing.turnEnded && turnId && existing.turnId === turnId) {
        existing.title = agent.title ?? existing.title;
        existing.provider = agent.provider ?? existing.provider;
        existing.workspaceId = agent.workspaceId ?? existing.workspaceId;
        existing.parentAgentId = agent.parentAgentId ?? existing.parentAgentId;
        return;
      }
      if (existing.idleTimer !== null && turnId && turnId !== existing.turnId) {
        this.transitionWatcherToNewTurn(existing, turnId);
        existing.title = agent.title ?? existing.title;
        existing.provider = agent.provider ?? existing.provider;
        existing.workspaceId = agent.workspaceId ?? existing.workspaceId;
        existing.parentAgentId = agent.parentAgentId ?? existing.parentAgentId;
        existing.seeding = true;
        existing.pendingLive = [];
        void this.seedAndDrain(existing, handle, paseo);
        return;
      }
    }

    this.detachAgent(agent.id);

    const generation = this.nextGeneration++;
    const watcher: WatchedAgent = {
      agentId: agent.id,
      generation,
      source,
      turnGeneration: 1,
      turnId,
      detector: new StreamTurnDetector(),
      seeding: true,
      pendingLive: [],
      seededEpoch: null,
      seededMaxSeq: 0,
      turnEnded: false,
      trippedTurnKey: null,
      reattachCountForTurn: reattachCount,
      refreshRetryCountForTurn: 0,
      idleTimer: null,
      refreshRetryTimer: null,
      unsubscribe: null,
      provider: agent.provider,
      title: agent.title,
      workspaceId: agent.workspaceId,
      parentAgentId: agent.parentAgentId,
      background: agent.background,
    };
    this.watchers.set(agent.id, watcher);

    let sub: ReturnType<AgentHandle["timeline"]["subscribe"]>;
    try {
      sub = handle.timeline.subscribe((event) => {
        this.onLiveEvent(watcher, event, handle, paseo);
      });
    } catch {
      this.detachAgent(agent.id, generation);
      if (reattachCount < MAX_REATTACH_PER_TURN && this.isEnabled()) {
        this.scheduleReattach(agent.id, turnId, reattachCount + 1, paseo);
      }
      return;
    }

    watcher.unsubscribe = () => {
      try {
        sub();
      } catch {
        // Subscription may already be released on error/dispose.
      }
    };

    const readyPromise =
      sub &&
      typeof (sub as { ready?: unknown }).ready === "object" &&
      (sub as { ready?: Promise<void> }).ready
        ? (sub as { ready: Promise<void> }).ready
        : Promise.resolve();

    void readyPromise
      .then(() => {
        if (!this.isCurrentWatcher(watcher)) return;
        return this.seedAndDrain(watcher, handle, paseo);
      })
      .catch(() => {
        const priorTurnId = watcher.turnId;
        const priorCount = watcher.reattachCountForTurn;
        const wasEnded = watcher.turnEnded;
        this.detachAgent(agent.id, generation);
        if (!wasEnded && priorCount < MAX_REATTACH_PER_TURN && this.isEnabled()) {
          this.scheduleReattach(agent.id, priorTurnId, priorCount + 1, paseo);
        }
      });
  }

  private scheduleReattach(
    agentId: string,
    expectedTurnId: string | null,
    nextCount: number,
    paseo: Paseo,
  ): void {
    if (this.disposed || !this.isEnabled() || this.watchers.has(agentId)) return;
    this.clearPendingReattach(agentId);
    const delayMs = this.reattachDelayMs();
    const run = () => {
      this.pendingReattachTimers.delete(agentId);
      void this.trySingleReattach(agentId, expectedTurnId, nextCount, paseo);
    };
    if (delayMs <= 0) {
      queueMicrotask(run);
      return;
    }
    const timer = setTimeout(run, delayMs);
    (timer as { unref?: () => void }).unref?.();
    this.pendingReattachTimers.set(agentId, timer);
  }

  private async seedAndDrain(
    watcher: WatchedAgent,
    handle: AgentHandle,
    paseo: Paseo,
  ): Promise<void> {
    const startTurnGen = watcher.turnGeneration;
    if (!this.isSameActiveTurn(watcher, startTurnGen, watcher.turnId)) return;

    let verifiedLive: PaseoAgent | null = null;

    if (!watcher.turnId) {
      const outcome = await this.safeRefresh(handle);
      if (!this.isSameActiveTurn(watcher, startTurnGen, null)) return;
      if (!outcome.ok) {
        const priorCount = watcher.reattachCountForTurn;
        this.detachAgent(watcher.agentId, watcher.generation);
        if (priorCount < MAX_REATTACH_PER_TURN && this.isEnabled()) {
          this.scheduleReattach(watcher.agentId, null, priorCount + 1, paseo);
        }
        return;
      }
      verifiedLive = outcome.agent;
      if (
        !verifiedLive ||
        verifiedLive.archivedAt ||
        (verifiedLive.status !== "running" && verifiedLive.status !== "initializing")
      ) {
        this.detachAgent(watcher.agentId, watcher.generation);
        return;
      }
      if (isStreamGuardOptedOut({ labels: verifiedLive.labels, metadata: verifiedLive.metadata })) {
        this.detachAgent(watcher.agentId, watcher.generation);
        return;
      }
      const activeTurnId = verifiedLive.activeTurn?.turnId ?? null;
      if (!activeTurnId) {
        this.detachAgent(watcher.agentId, watcher.generation);
        return;
      }
      if (this.hasDispatchedCancel(watcher.agentId, activeTurnId, verifiedLive.metadata)) {
        this.detachAgent(watcher.agentId, watcher.generation);
        return;
      }
      watcher.turnId = activeTurnId;
      watcher.title = verifiedLive.title ?? watcher.title;
      watcher.provider = verifiedLive.provider ?? watcher.provider;
      watcher.workspaceId = verifiedLive.workspaceId ?? watcher.workspaceId;
    }

    const targetTurnId = watcher.turnId;
    watcher.detector.resetAll();

    if (typeof handle.timeline.refetch === "function") {
      const pages: Array<{ epoch?: string; entries: TimelinePageEntryLike[]; endSeq: number }> = [];
      let cursor: unknown;
      let expectedEpoch: string | undefined;

      for (let i = 0; i < MAX_SEED_PAGES; i += 1) {
        const rawPage = await handle.timeline
          .refetch(
            i === 0
              ? { direction: "tail", limit: 1, wholeTurns: true }
              : { direction: "before", cursor: cursor as never, limit: 1, wholeTurns: true },
          )
          .catch(() => null);
        if (!this.isSameActiveTurn(watcher, startTurnGen, targetTurnId)) return;
        const page = rawPage as TimelinePageLike | null;
        if (!page || page.error || page.staleCursor) break;
        if (i === 0) {
          expectedEpoch = page.epoch;
          if (page.agent && typeof page.agent === "object") {
            verifiedLive = page.agent;
          }
        } else if (expectedEpoch && page.epoch && page.epoch !== expectedEpoch) {
          break;
        }
        const entries = Array.isArray(page.entries) ? page.entries : [];
        let pageMaxSeq = typeof page.endCursor?.seq === "number" ? page.endCursor.seq : 0;
        for (const row of entries) {
          if (typeof row.seqEnd === "number" && row.seqEnd > pageMaxSeq) pageMaxSeq = row.seqEnd;
          if (typeof row.seqStart === "number" && row.seqStart > pageMaxSeq) {
            pageMaxSeq = row.seqStart;
          }
        }
        pages.unshift({ epoch: page.epoch, entries, endSeq: pageMaxSeq });

        const oldestTurnId = entries[0]?.turnId;
        if (
          !page.hasOlder ||
          !page.startCursor ||
          (oldestTurnId !== undefined && oldestTurnId !== targetTurnId)
        ) {
          break;
        }
        cursor = page.startCursor;
      }

      if (!this.isSameActiveTurn(watcher, startTurnGen, targetTurnId)) return;

      // For startup/reattach watches without an inline page.agent snapshot, confirm the agent is
      // still active so an already-settled turn never leaves an orphaned idle subscription.
      if (!verifiedLive && (watcher.source === "startup" || watcher.source === "reattach")) {
        const outcome = await this.safeRefresh(handle);
        if (!this.isSameActiveTurn(watcher, startTurnGen, targetTurnId)) return;
        if (!outcome.ok) {
          const priorCount = watcher.reattachCountForTurn;
          this.detachAgent(watcher.agentId, watcher.generation);
          if (priorCount < MAX_REATTACH_PER_TURN && this.isEnabled()) {
            this.scheduleReattach(watcher.agentId, targetTurnId, priorCount + 1, paseo);
          }
          return;
        }
        verifiedLive = outcome.agent;
      }

      if (verifiedLive) {
        if (
          verifiedLive.archivedAt ||
          (verifiedLive.status !== "running" && verifiedLive.status !== "initializing") ||
          isStreamGuardOptedOut({ labels: verifiedLive.labels, metadata: verifiedLive.metadata })
        ) {
          this.detachAgent(watcher.agentId, watcher.generation);
          return;
        }
        const liveTurnId = verifiedLive.activeTurn?.turnId ?? null;
        if (liveTurnId && liveTurnId !== targetTurnId) {
          if (watcher.source === "startup") {
            this.detachAgent(watcher.agentId, watcher.generation);
            return;
          }
          this.transitionWatcherToNewTurn(watcher, liveTurnId);
          watcher.seeding = true;
          watcher.pendingLive = [];
          void this.seedAndDrain(watcher, handle, paseo);
          return;
        }
        if (
          targetTurnId &&
          this.hasDispatchedCancel(watcher.agentId, targetTurnId, verifiedLive.metadata)
        ) {
          this.detachAgent(watcher.agentId, watcher.generation);
          return;
        }
      }

      let seededMaxSeq = 0;
      let seededEpoch: string | null = expectedEpoch ?? null;
      const turnEntries: TimelinePageEntryLike[] = [];
      for (const p of pages) {
        if (p.epoch) seededEpoch = p.epoch;
        if (p.endSeq > seededMaxSeq) seededMaxSeq = p.endSeq;
        for (const row of p.entries) {
          if (row.turnId === targetTurnId) {
            turnEntries.push(row);
          }
        }
      }
      turnEntries.sort((a, b) => (a.seqStart ?? 0) - (b.seqStart ?? 0));
      watcher.seededEpoch = seededEpoch;
      watcher.seededMaxSeq = seededMaxSeq;

      for (const row of turnEntries) {
        const hit = this.feedTimelineItem(watcher, row.item);
        if (hit) {
          watcher.seeding = false;
          watcher.pendingLive = [];
          void this.handleTrip(watcher, hit, handle, paseo);
          return;
        }
      }
    }

    if (!this.isSameActiveTurn(watcher, startTurnGen, targetTurnId)) return;
    watcher.seeding = false;
    const queued = watcher.pendingLive;
    watcher.pendingLive = [];
    for (const evt of queued) {
      if (!this.isCurrentWatcher(watcher)) return;
      this.processLiveEvent(watcher, evt, handle, paseo);
    }
    if (this.isCurrentWatcher(watcher) && watcher.turnEnded && !watcher.idleTimer) {
      this.detachAgent(watcher.agentId, watcher.generation);
    }
  }

  private onLiveEvent(
    watcher: WatchedAgent,
    event: PaseoAgentTimelineEvent,
    handle: AgentHandle,
    paseo: Paseo,
  ): void {
    if (!this.isCurrentWatcher(watcher)) return;
    if (watcher.seeding) {
      if (watcher.pendingLive.length < MAX_PENDING_LIVE_EVENTS) {
        watcher.pendingLive.push(event);
      }
      return;
    }
    this.processLiveEvent(watcher, event, handle, paseo);
  }

  private processLiveEvent(
    watcher: WatchedAgent,
    wrapper: PaseoAgentTimelineEvent,
    handle: AgentHandle,
    paseo: Paseo,
  ): void {
    const inner = wrapper.event;
    if (!inner || typeof inner !== "object") return;

    if (
      inner.type === "replacement" ||
      inner.type === "rewind" ||
      inner.type === "subscription_restored"
    ) {
      if (inner.type === "replacement" && "epoch" in inner && typeof inner.epoch === "string") {
        watcher.seededEpoch = inner.epoch;
        watcher.seededMaxSeq = 0;
      }
      watcher.detector.resetAll();
      watcher.seeding = true;
      watcher.pendingLive = [];
      void this.seedAndDrain(watcher, handle, paseo);
      return;
    }

    if (inner.type === "error") {
      const priorTurnId = watcher.turnId;
      const priorCount = watcher.reattachCountForTurn;
      this.detachAgent(watcher.agentId, watcher.generation);
      if (priorCount < MAX_REATTACH_PER_TURN && this.isEnabled()) {
        this.scheduleReattach(watcher.agentId, priorTurnId, priorCount + 1, paseo);
      }
      return;
    }

    if (inner.type === "turn_started") {
      const nextTurnId = "turnId" in inner && typeof inner.turnId === "string" ? inner.turnId : null;
      if (nextTurnId && nextTurnId !== watcher.turnId) {
        this.transitionWatcherToNewTurn(watcher, nextTurnId);
      } else if (watcher.idleTimer !== null) {
        clearTimeout(watcher.idleTimer);
        watcher.idleTimer = null;
      }
      return;
    }

    if (
      inner.type === "turn_completed" ||
      inner.type === "turn_failed" ||
      inner.type === "turn_canceled"
    ) {
      const eventTurnId =
        "turnId" in inner && typeof inner.turnId === "string" ? inner.turnId : null;
      if (eventTurnId && watcher.turnId && eventTurnId !== watcher.turnId) {
        return;
      }
      watcher.turnEnded = true;
      this.clearRefreshRetryTimer(watcher);
      const nextPending = "nextTurnPending" in inner && inner.nextTurnPending === true;
      if (nextPending) {
        watcher.detector.resetAll();
        if (watcher.idleTimer !== null) clearTimeout(watcher.idleTimer);
        watcher.idleTimer = setTimeout(() => {
          this.detachAgent(watcher.agentId, watcher.generation);
        }, this.nextTurnIdleMs());
        (watcher.idleTimer as { unref?: () => void }).unref?.();
      } else {
        this.detachAgent(watcher.agentId, watcher.generation);
      }
      return;
    }

    if (inner.type !== "timeline") return;

    const wrapperEpoch =
      "epoch" in wrapper && typeof wrapper.epoch === "string" ? wrapper.epoch : null;
    const wrapperSeq = "seq" in wrapper && typeof wrapper.seq === "number" ? wrapper.seq : null;
    if (
      watcher.seededEpoch &&
      wrapperEpoch === watcher.seededEpoch &&
      wrapperSeq !== null &&
      wrapperSeq <= watcher.seededMaxSeq
    ) {
      return;
    }

    const eventTurnId =
      "turnId" in inner && typeof inner.turnId === "string" ? inner.turnId : null;
    if (eventTurnId && watcher.turnId && eventTurnId !== watcher.turnId) {
      if (watcher.turnEnded) {
        this.transitionWatcherToNewTurn(watcher, eventTurnId);
      } else {
        return;
      }
    }

    if (watcher.turnEnded) return;

    const hit = this.feedTimelineItem(watcher, inner.item as TimelinePageEntryLike["item"]);
    if (hit) {
      void this.handleTrip(watcher, hit, handle, paseo);
    }
  }

  private feedTimelineItem(
    watcher: WatchedAgent,
    item: TimelinePageEntryLike["item"],
  ): StreamGuardDetectionDetail | null {
    if (!item || typeof item !== "object") return null;
    if (
      item.type === "assistant_message" &&
      typeof item.text === "string" &&
      item.text.length > 0
    ) {
      return watcher.detector.pushAssistant(item.text, item.messageId);
    }
    if (item.type === "reasoning" && typeof item.text === "string" && item.text.length > 0) {
      return watcher.detector.pushReasoning(item.text);
    }
    if (item.type === "tool_call" || item.type === "user_message") {
      watcher.detector.onSegmentBoundary();
    }
    return null;
  }

  private async trySingleReattach(
    agentId: string,
    expectedTurnId: string | null,
    nextCount: number,
    paseo: Paseo,
  ): Promise<void> {
    if (!this.isEnabled() || this.watchers.has(agentId)) return;
    const outcome = await this.safeRefresh(paseo.agents.ref(agentId));
    if (!this.isEnabled() || this.watchers.has(agentId)) return;
    if (!outcome.ok) {
      if (nextCount < MAX_REATTACH_PER_TURN && this.isEnabled()) {
        this.scheduleReattach(agentId, expectedTurnId, nextCount + 1, paseo);
      }
      return;
    }
    const live = outcome.agent;
    if (!live || live.archivedAt || (live.status !== "running" && live.status !== "initializing")) {
      return;
    }
    if (isStreamGuardOptedOut({ labels: live.labels, metadata: live.metadata })) return;
    const liveTurnId = live.activeTurn?.turnId ?? null;
    if (!liveTurnId) return;
    if (expectedTurnId && liveTurnId !== expectedTurnId) return;
    if (this.hasDispatchedCancel(agentId, liveTurnId, live.metadata)) return;
    this.attachAgent(
      {
        id: live.id,
        provider: live.provider,
        title: live.title,
        workspaceId: live.workspaceId ?? null,
        parentAgentId: null,
        background: Boolean(live.background),
        metadata: (live.metadata as Record<string, unknown> | null | undefined) ?? null,
      },
      liveTurnId,
      paseo,
      "reattach",
      nextCount,
    );
  }

  private async handleTrip(
    watcher: WatchedAgent,
    hit: StreamGuardDetectionDetail,
    handle: AgentHandle,
    paseo: Paseo,
  ): Promise<void> {
    const expectedGeneration = watcher.generation;
    const expectedTurnGen = watcher.turnGeneration;
    const expectedTurnId = watcher.turnId;
    const turnKey = makeTurnKey(watcher.agentId, expectedTurnId, expectedGeneration, expectedTurnGen);
    if (
      watcher.trippedTurnKey === turnKey ||
      !this.isSameActiveTurn(watcher, expectedTurnGen, expectedTurnId)
    ) {
      return;
    }
    watcher.trippedTurnKey = turnKey;
    this.clearRefreshRetryTimer(watcher);

    // Track verification as pending (not yet confirmed) so an opt-out label discovered during
    // refresh does not prematurely drop recovery on a racing agent.turn.after.
    let resolvePending!: (confirmed: boolean) => void;
    const pendingPromise = new Promise<boolean>((resolve) => {
      resolvePending = resolve;
    });
    const pendingRecord: PendingTripCheck = { turnId: expectedTurnId, promise: pendingPromise };
    this.pendingTripChecks.set(watcher.agentId, pendingRecord);
    let pendingSettled = false;
    const finishPending = (confirmed: boolean) => {
      if (pendingSettled) return;
      pendingSettled = true;
      if (this.pendingTripChecks.get(watcher.agentId) === pendingRecord) {
        this.pendingTripChecks.delete(watcher.agentId);
      }
      resolvePending(confirmed);
    };

    try {
      // Step 1: Live refresh to verify turn identity, opt-out labels/metadata, and dedupe state.
      const firstRefresh = await this.safeRefresh(handle);
      if (!firstRefresh.ok) {
        finishPending(false);
        if (!this.isSameActiveTurn(watcher, expectedTurnGen, expectedTurnId)) return;
        watcher.trippedTurnKey = null;
        if (watcher.refreshRetryCountForTurn < MAX_REFRESH_RETRIES_PER_TURN) {
          watcher.refreshRetryCountForTurn += 1;
          const retryDelay = this.refreshRetryDelayMs();
          const retryRun = () => {
            watcher.refreshRetryTimer = null;
            if (!this.isSameActiveTurn(watcher, expectedTurnGen, expectedTurnId)) return;
            void this.handleTrip(watcher, hit, handle, paseo);
          };
          if (retryDelay <= 0) {
            queueMicrotask(retryRun);
          } else {
            watcher.refreshRetryTimer = setTimeout(retryRun, retryDelay);
            (watcher.refreshRetryTimer as { unref?: () => void }).unref?.();
          }
        }
        return;
      }

      const live = firstRefresh.agent;
      if (!this.isSameActiveTurn(watcher, expectedTurnGen, expectedTurnId)) {
        finishPending(false);
        return;
      }
      if (!live || live.archivedAt || live.status !== "running") {
        finishPending(false);
        this.detachAgent(watcher.agentId, expectedGeneration);
        return;
      }
      if (isStreamGuardOptedOut({ labels: live.labels, metadata: live.metadata })) {
        finishPending(false);
        this.detachAgent(watcher.agentId, expectedGeneration);
        return;
      }

      // Never cancel when the daemon does not report a concrete active turnId or moved turns.
      const liveTurnId = live.activeTurn?.turnId ?? null;
      if (!liveTurnId || (expectedTurnId && liveTurnId !== expectedTurnId)) {
        finishPending(false);
        if (!liveTurnId) this.detachAgent(watcher.agentId, expectedGeneration);
        return;
      }

      // Prevent duplicate cancel across watcher rebuilds, policy toggles, or plugin reloads.
      if (this.hasDispatchedCancel(watcher.agentId, liveTurnId, live.metadata)) {
        finishPending(false);
        this.detachAgent(watcher.agentId, expectedGeneration);
        return;
      }

      const effectiveTurnId = liveTurnId;
      const occurredAtMs = this.nowMs();
      const occurredAt = new Date(occurredAtMs).toISOString();

      // Confirmed eligible: synchronously register suppression BEFORE setMetadata/cancel.
      this.suppressedTurns.set(watcher.agentId, {
        turnId: effectiveTurnId,
        trippedAtMs: occurredAtMs,
        rule: hit.rule,
        status: "canceling",
      });
      finishPending(true);

      const clearSuppressionIfMatching = () => {
        const current = this.suppressedTurns.get(watcher.agentId);
        if (current && current.trippedAtMs === occurredAtMs) {
          this.suppressedTurns.delete(watcher.agentId);
        }
      };

      const makeTripRecord = (status: StreamGuardTripStatus): StreamGuardLastTripMetadata => ({
        turnId: effectiveTurnId,
        rule: hit.rule,
        streamKind: hit.streamKind,
        status,
        occurredAt,
        observedChars: hit.observedChars,
      });

      const writeTripMetadata = async (status: StreamGuardTripStatus): Promise<boolean> => {
        try {
          await handle.setMetadata({
            [STREAM_GUARD_LAST_TRIP_METADATA_KEY]: makeTripRecord(status) as unknown as JsonValue,
          });
          return true;
        } catch {
          return false;
        }
      };

      // Step 2: Persist pre-cancel intent on agent metadata.
      const preMetaSaved = await writeTripMetadata("canceling");

      // Step 3: Post-setMetadata live re-verification so a turn transition (A -> B), opt-out,
      // policy toggle OFF, or concurrent cancel during setMetadata can NEVER cancel turn B.
      if (!this.isSameActiveTurn(watcher, expectedTurnGen, expectedTurnId) || !this.isEnabled()) {
        clearSuppressionIfMatching();
        if (preMetaSaved) {
          const checkLatest = await this.safeRefresh(handle);
          const stored = parseStreamGuardLastTripMetadata(
            checkLatest.ok ? checkLatest.agent?.metadata?.[STREAM_GUARD_LAST_TRIP_METADATA_KEY] : null,
          );
          if (stored && stored.turnId === effectiveTurnId && stored.occurredAt === occurredAt) {
            await writeTripMetadata("completed_before_cancel");
          }
        }
        return;
      }

      const secondRefresh = await this.safeRefresh(handle);
      const live2 = secondRefresh.ok ? secondRefresh.agent : null;
      const stillEligible =
        secondRefresh.ok &&
        this.isSameActiveTurn(watcher, expectedTurnGen, expectedTurnId) &&
        this.isEnabled() &&
        live2 !== null &&
        !live2.archivedAt &&
        live2.status === "running" &&
        !isStreamGuardOptedOut({ labels: live2.labels, metadata: live2.metadata }) &&
        live2.activeTurn?.turnId === effectiveTurnId &&
        !this.dispatchedCancels.has(makeCancelLedgerKey(watcher.agentId, effectiveTurnId)) &&
        !hasDispatchedLocalStreamGuardCancel(
          watcher.agentId,
          effectiveTurnId,
          occurredAtMs,
          this.deps.dataDir,
        );

      if (!stillEligible || !live2) {
        clearSuppressionIfMatching();
        if (preMetaSaved) {
          const stored = parseStreamGuardLastTripMetadata(
            live2?.metadata?.[STREAM_GUARD_LAST_TRIP_METADATA_KEY],
          );
          if (!stored || (stored.turnId === effectiveTurnId && stored.occurredAt === occurredAt)) {
            await writeTripMetadata("completed_before_cancel");
          }
        }
        return;
      }

      // Step 4: Commit cross-watcher & durable local cancel ledger BEFORE single-shot cancel().
      this.markDispatchedCancel(watcher.agentId, effectiveTurnId, occurredAtMs);
      const preLocalSaved = writeLocalStreamGuardTrip(
        watcher.agentId,
        makeTripRecord("canceling"),
        occurredAtMs,
        this.deps.dataDir,
      );

      let finalStatus: StreamGuardTripStatus = "canceled";
      try {
        await handle.cancel();
      } catch (error) {
        finalStatus = "cancel_failed";
        console.warn(
          "[smart-router:stream-guard] cancel failed",
          watcher.agentId,
          hit.rule,
          error instanceof Error ? error.message : String(error),
        );
      }

      const currentIntent = this.suppressedTurns.get(watcher.agentId);
      if (currentIntent && currentIntent.trippedAtMs === occurredAtMs) {
        currentIntent.status = finalStatus;
      }

      const finalMetaSaved = await writeTripMetadata(finalStatus);
      const finalLocalSaved = writeLocalStreamGuardTrip(
        watcher.agentId,
        makeTripRecord(finalStatus),
        occurredAtMs,
        this.deps.dataDir,
      );
      const suppressionPersisted = preMetaSaved || finalMetaSaved || preLocalSaved || finalLocalSaved;

      console.warn(
        "[smart-router:stream-guard] tripped",
        JSON.stringify({
          agentId: watcher.agentId,
          provider: live2.provider,
          turnId: effectiveTurnId,
          rule: hit.rule,
          streamKind: hit.streamKind,
          observedChars: hit.observedChars,
          status: finalStatus,
          suppressionPersisted,
        }),
      );

      const notice = formatStreamGuardNotice(hit, finalStatus, { suppressionPersisted });
      const noticeId = createHash("sha256")
        .update(`${watcher.agentId}\n${effectiveTurnId}`)
        .digest("hex")
        .slice(0, 16);

      // Explicitly use host plugin session (`pluginPaseo`) for timeline.append; projectless CLI
      // bridges are rejected by Paseo daemon on plugin timeline writes.
      const writer = (this.deps.pluginPaseo ?? paseo).agents.ref(watcher.agentId);
      if (typeof writer?.timeline?.append === "function") {
        await writer.timeline
          .append({
            type: "plugin",
            kind: STREAM_GUARD_TIMELINE_KIND,
            version: 1,
            id: noticeId,
            data: notice,
          })
          .catch(() => {});
      }

      // Notify only visible top-level sessions; suppress desktop notifications for all child
      // sessions (same-workspace or cross-workspace) and hidden helpers while keeping timeline cards.
      const isChildAgent =
        extractParentAgentLink({
          labels: live2.labels,
          parentAgentId: watcher.parentAgentId,
        }) !== null;
      if (this.deps.notifications && !isHiddenHelperAgent(live2) && !isChildAgent) {
        const title = live2.title?.trim() || "智能路由 · 流式熔断";
        const key = `smart-router:stream-guard:${watcher.agentId}:${effectiveTurnId}`.slice(0, 128);
        await this.deps.notifications
          .send({
            title,
            body: `${notice.summary} · ${notice.detail}`.slice(0, 220),
            key,
            open: { type: "agent", agentId: watcher.agentId },
            data: { agentId: watcher.agentId },
          })
          .catch(() => {});
      }
    } finally {
      finishPending(false);
    }
  }
}
