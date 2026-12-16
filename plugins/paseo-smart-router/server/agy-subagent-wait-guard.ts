import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { isHiddenHelperAgent } from "../shared/agent-helpers";
import {
  evaluateAgySubagentWaitTimeline,
  findSessionWideUnsafeBackgroundTask,
  isPermanentUnsafeTimelineReason,
  selectPromotableAgentNotification,
  type QueueStateLike,
  type TimelineEntryLike,
} from "../shared/agy-subagent-wait-guard";
import { isAntigravityFamily, type ProviderRuntimeMeta } from "../shared/provider-family";

type Paseo = PluginHandlerContext["paseo"];

const DEFAULT_INITIAL_CHECK_DELAY_MS = 250;
const DEFAULT_QUIET_SETTLE_MS = 750;
const DEFAULT_RECHECK_INTERVAL_MS = 750;
const DEFAULT_PROMOTE_TIMEOUT_MS = 20_000;
const TAIL_PAGE_LIMIT = 200;
const HISTORY_PAGE_LIMIT = 200;
const MAX_HISTORY_PAGES = 100;
const MAX_AGENT_LIST_PAGES = 20;
const MAX_PROMOTE_RETRIES = 1;
const MAX_TRACKED_DEDUPE = 256;

interface AgentDescriptorLike {
  readonly id: string;
  readonly provider: string;
  readonly background?: boolean;
  readonly internal?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}

interface AgentSnapshotLike {
  readonly id?: string;
  readonly provider?: string;
  readonly status?: string;
  readonly background?: boolean;
  readonly internal?: boolean;
  readonly archivedAt?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly activeTurn?: { readonly turnId?: string | null } | null;
  readonly pendingPermissions?: readonly unknown[] | null;
  readonly backgroundWork?: { readonly count?: number; readonly total?: number } | null;
}

interface QueuePromoteResponseLike {
  readonly promoted: boolean;
  readonly dispatchedIds?: readonly string[];
  readonly reason?: string | null;
}

interface TimelinePageLike {
  readonly entries?: readonly TimelineEntryLike[];
  readonly hasOlder?: boolean;
  readonly startCursor?: unknown;
  readonly epoch?: string;
  readonly staleCursor?: boolean;
  readonly error?: unknown;
}

interface AgentHandleLike {
  refresh(): Promise<{ agent?: AgentSnapshotLike | null } | null>;
  timeline?: {
    refetch(options: {
      direction: "tail" | "before" | "after";
      limit?: number;
      cursor?: unknown;
      wholeTurns?: boolean;
    }): Promise<TimelinePageLike | null>;
    subscribe?: (
      listener: (payload: { event?: Readonly<Record<string, unknown>> }) => void,
    ) => () => void;
  };
  queue?: {
    list?: (options?: { timeout?: number }) => Promise<QueueStateLike>;
    subscribe?: (
      listener: (state: QueueStateLike) => void,
      options?: { onError?: (error: unknown) => void },
    ) => () => void;
    promote?: (
      messageId: string,
      activeTurnBehavior: "steer" | "interrupt" | "queue",
      options?: { timeout?: number },
    ) => Promise<QueuePromoteResponseLike>;
  };
  backgroundWork?: {
    list?: () => Promise<readonly unknown[]>;
  };
}

interface PriorHistoryCheckCache {
  readonly epoch: string | null;
  readonly result: "clean" | "unsafe";
  readonly reason?: string;
}

interface TrackedTurnWatch {
  readonly agentId: string;
  readonly turnId: string;
  readonly paseo: Paseo;
  readonly handle: AgentHandleLike;
  queueState: QueueStateLike | null;
  lastStreamEventAtMs: number;
  quietBaseline: { fingerprint: string; observedAtMs: number } | null;
  priorHistoryCheck: PriorHistoryCheckCache | null;
  timer: ReturnType<typeof setTimeout> | null;
  evaluating: boolean;
  promoting: boolean;
  retriesUsed: number;
  unsubQueue: (() => void) | null;
  unsubTimeline: (() => void) | null;
  disposed: boolean;
}

function isTimeoutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /timed?\s*out|timeout|aborted/i.test(message);
}

function isFeatureUnsupportedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /not supported|update the host|unknown request|unsupported|inventory is unavailable/i.test(
    message,
  );
}

function extractActiveTurnId(snapshot: AgentSnapshotLike | null | undefined): string | null {
  const raw = snapshot?.activeTurn?.turnId;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

/**
 * Runtime Layer-2 backstop for Antigravity sessions that call built-in one-shot
 * `schedule(TimerCondition="any")` while waiting on same-turn Paseo subagents (`notifyOnFinish`).
 *
 * Uses Paseo's native `paseo.agents.ref(id).queue.{subscribe,list,promote}` and `timeline` APIs
 * (zero custom WebSockets, zero `agent.permission.before` registration). Never cancels active
 * foreground tools, recurring crons, non-`any` schedules, user Stop-held queues, or sessions with
 * un-exited/daemon shell commands.
 *
 * Note: an irreducible sub-millisecond transport window remains between the final synchronous
 * in-memory state check and the daemon receiving `promote(id, "steer")`.
 */
export class AntigravitySubagentWaitGuardCoordinator {
  private readonly watches = new Map<string, TrackedTurnWatch>();
  private readonly promotedTurns = new Set<string>();
  private readonly promotedMessages = new Set<string>();
  private recoveringPromise: Promise<void> | null = null;
  private disposed = false;

  constructor(
    private readonly deps: {
      readonly isEnabled: () => boolean;
      readonly getProviderMeta?: () => readonly ProviderRuntimeMeta[];
      readonly now?: () => number;
      readonly initialCheckDelayMs?: number;
      readonly quietSettleMs?: number;
      readonly recheckIntervalMs?: number;
      readonly promoteTimeoutMs?: number;
      readonly tailPageLimit?: number;
      readonly historyPageLimit?: number;
      readonly maxHistoryPages?: number;
    },
  ) {}

  private nowMs(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private get initialCheckDelayMs(): number {
    return this.deps.initialCheckDelayMs ?? DEFAULT_INITIAL_CHECK_DELAY_MS;
  }

  private get quietSettleMs(): number {
    return this.deps.quietSettleMs ?? DEFAULT_QUIET_SETTLE_MS;
  }

  private get recheckIntervalMs(): number {
    return this.deps.recheckIntervalMs ?? DEFAULT_RECHECK_INTERVAL_MS;
  }

  private get promoteTimeoutMs(): number {
    return this.deps.promoteTimeoutMs ?? DEFAULT_PROMOTE_TIMEOUT_MS;
  }

  private get tailPageLimit(): number {
    return this.deps.tailPageLimit ?? TAIL_PAGE_LIMIT;
  }

  private get historyPageLimit(): number {
    return this.deps.historyPageLimit ?? HISTORY_PAGE_LIMIT;
  }

  private get maxHistoryPages(): number {
    return this.deps.maxHistoryPages ?? MAX_HISTORY_PAGES;
  }

  private isEligibleAntigravityAgent(agent: AgentDescriptorLike): boolean {
    if (isHiddenHelperAgent(agent)) return false;
    const providerMeta = this.deps.getProviderMeta?.();
    return isAntigravityFamily(agent.provider, providerMeta);
  }

  private recordPromoted(agentId: string, turnId: string, messageId: string): void {
    this.promotedTurns.add(`${agentId}:${turnId}`);
    this.promotedMessages.add(`${agentId}:${messageId}`);
    while (this.promotedTurns.size > MAX_TRACKED_DEDUPE) {
      const oldest = this.promotedTurns.values().next().value;
      if (!oldest) break;
      this.promotedTurns.delete(oldest);
    }
    while (this.promotedMessages.size > MAX_TRACKED_DEDUPE) {
      const oldest = this.promotedMessages.values().next().value;
      if (!oldest) break;
      this.promotedMessages.delete(oldest);
    }
  }

  private detachWatch(agentId: string): void {
    const existing = this.watches.get(agentId);
    if (!existing) return;
    existing.disposed = true;
    if (existing.timer) {
      clearTimeout(existing.timer);
      existing.timer = null;
    }
    try {
      existing.unsubQueue?.();
    } catch {
    }
    try {
      existing.unsubTimeline?.();
    } catch {
    }
    existing.unsubQueue = null;
    existing.unsubTimeline = null;
    this.watches.delete(agentId);
  }

  private detachAllWatches(): void {
    for (const agentId of [...this.watches.keys()]) {
      this.detachWatch(agentId);
    }
  }

  onTurnBefore(agent: AgentDescriptorLike, turnId: string | null | undefined, paseo: Paseo): void {
    if (this.disposed || !this.deps.isEnabled()) return;
    if (!this.isEligibleAntigravityAgent(agent)) return;
    const normalizedTurnId = typeof turnId === "string" && turnId.trim() ? turnId.trim() : null;
    if (!normalizedTurnId) return;
    this.attachWatch(agent.id, normalizedTurnId, paseo);
  }

  onTurnAfter(agentId: string, _turnId?: string | null): void {
    this.detachWatch(agentId);
  }

  onAgentEnded(agentId: string): void {
    this.detachWatch(agentId);
  }

  onConfigChange(paseo?: Paseo | null): void {
    if (this.disposed || !this.deps.isEnabled()) {
      this.detachAllWatches();
      return;
    }
    if (paseo) {
      void this.recoverRunningAgents(paseo);
    }
  }

  /** Re-attaches watchers for Antigravity turns already running across daemon/plugin restarts. */
  async recoverRunningAgents(paseo: Paseo): Promise<void> {
    if (this.disposed || !this.deps.isEnabled()) return;
    if (this.recoveringPromise) return this.recoveringPromise;

    const run = this.scanRunningAgents(paseo).finally(() => {
      if (this.recoveringPromise === run) {
        this.recoveringPromise = null;
      }
    });
    this.recoveringPromise = run;
    return run;
  }

  private async scanRunningAgents(paseo: Paseo): Promise<void> {
    const listFn = (
      paseo?.agents as
        | { list?: (options?: { page?: { limit?: number; cursor?: string } }) => Promise<unknown> }
        | undefined
    )?.list;
    if (typeof listFn !== "function") return;

    let cursor: string | undefined;
    for (let pageCount = 0; pageCount < MAX_AGENT_LIST_PAGES; pageCount += 1) {
      if (this.disposed || !this.deps.isEnabled()) return;
      const raw = await listFn
        .call(paseo.agents, { page: { limit: 100, ...(cursor ? { cursor } : {}) } })
        .catch(() => null);
      if (!raw) break;

      let agents: AgentSnapshotLike[] = [];
      let nextCursor: string | undefined;

      if (Array.isArray(raw)) {
        agents = raw as AgentSnapshotLike[];
      } else if (typeof raw === "object") {
        const obj = raw as {
          entries?: unknown;
          agents?: unknown;
          pageInfo?: { hasMore?: boolean; nextCursor?: string | null };
        };
        if (Array.isArray(obj.entries)) {
          agents = obj.entries
            .map((entry) =>
              entry && typeof entry === "object" && "agent" in entry
                ? ((entry as { agent?: AgentSnapshotLike }).agent ?? null)
                : (entry as AgentSnapshotLike | null),
            )
            .filter((agent): agent is AgentSnapshotLike => Boolean(agent));
        } else if (Array.isArray(obj.agents)) {
          agents = obj.agents as AgentSnapshotLike[];
        }
        if (obj.pageInfo?.hasMore && typeof obj.pageInfo.nextCursor === "string" && obj.pageInfo.nextCursor) {
          nextCursor = obj.pageInfo.nextCursor;
        }
      }

      for (const agent of agents) {
        if (this.disposed || !this.deps.isEnabled()) return;
        if (!agent?.id || agent.status !== "running" || agent.archivedAt) continue;
        if (
          !agent.provider ||
          !this.isEligibleAntigravityAgent({
            id: agent.id,
            provider: agent.provider,
            background: agent.background,
            internal: agent.internal,
            metadata: agent.metadata,
          })
        ) {
          continue;
        }
        let turnId = extractActiveTurnId(agent);
        if (!turnId && typeof paseo.agents?.ref === "function") {
          const refreshed = await (paseo.agents.ref(agent.id) as unknown as AgentHandleLike)
            .refresh()
            .catch(() => null);
          turnId = extractActiveTurnId(refreshed?.agent);
        }
        if (turnId) {
          this.attachWatch(agent.id, turnId, paseo);
        }
      }

      if (!nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }
  }

  private attachWatch(agentId: string, turnId: string, paseo: Paseo): void {
    const existing = this.watches.get(agentId);
    if (existing && existing.turnId === turnId && !existing.disposed) return;
    if (existing) this.detachWatch(agentId);

    if (typeof paseo?.agents?.ref !== "function") return;
    const handle = paseo.agents.ref(agentId) as unknown as AgentHandleLike;
    if (
      typeof handle?.queue?.subscribe !== "function" ||
      typeof handle?.queue?.promote !== "function" ||
      typeof handle?.timeline?.refetch !== "function"
    ) {
      return;
    }

    const watch: TrackedTurnWatch = {
      agentId,
      turnId,
      paseo,
      handle,
      queueState: null,
      lastStreamEventAtMs: this.nowMs(),
      quietBaseline: null,
      priorHistoryCheck: null,
      timer: null,
      evaluating: false,
      promoting: false,
      retriesUsed: 0,
      unsubQueue: null,
      unsubTimeline: null,
      disposed: false,
    };
    this.watches.set(agentId, watch);

    try {
      watch.unsubQueue = handle.queue.subscribe(
        (state) => {
          if (watch.disposed) return;
          watch.queueState = state;
          const selection = selectPromotableAgentNotification(state);
          if (selection.kind === "promote") {
            this.scheduleEvaluation(watch, this.initialCheckDelayMs);
          } else {
            watch.quietBaseline = null;
            if (watch.timer) {
              clearTimeout(watch.timer);
              watch.timer = null;
            }
          }
        },
        {
          onError: () => {
            // Queue subscription unavailable on older daemons or closed agents: fail closed.
          },
        },
      );
    } catch {
      this.detachWatch(agentId);
      return;
    }

    if (typeof handle.timeline.subscribe === "function") {
      try {
        watch.unsubTimeline = handle.timeline.subscribe((payload) => {
          if (watch.disposed) return;
          const evType = typeof payload?.event?.type === "string" ? payload.event.type : "";
          const evTurnId =
            typeof payload?.event?.turnId === "string" && payload.event.turnId.trim()
              ? payload.event.turnId.trim()
              : null;
          if (
            (evType === "turn_completed" || evType === "turn_failed" || evType === "turn_canceled") &&
            (!evTurnId || evTurnId === watch.turnId)
          ) {
            this.detachWatch(agentId);
            return;
          }
          if (evType === "replacement" || evType === "rewind") {
            watch.priorHistoryCheck = null;
            watch.quietBaseline = null;
            watch.lastStreamEventAtMs = this.nowMs();
            return;
          }
          if (evType === "timeline" || evType === "item") {
            watch.lastStreamEventAtMs = this.nowMs();
            watch.quietBaseline = null;
          }
        });
      } catch {
      }
    }
  }

  private scheduleEvaluation(watch: TrackedTurnWatch, delayMs: number): void {
    if (watch.disposed || watch.promoting || !this.deps.isEnabled()) return;
    if (watch.timer) return;
    watch.timer = setTimeout(() => {
      watch.timer = null;
      void this.evaluateWatch(watch);
    }, delayMs);
    if (typeof (watch.timer as { unref?: () => void }).unref === "function") {
      (watch.timer as { unref: () => void }).unref();
    }
  }

  private async fetchTailPage(handle: AgentHandleLike): Promise<{
    readonly entries: TimelineEntryLike[];
    readonly hasOlder: boolean;
    readonly startCursor: unknown;
    readonly epoch: string | null;
  } | null> {
    if (!handle.timeline?.refetch) return null;
    const first = await handle.timeline
      .refetch({ direction: "tail", limit: this.tailPageLimit, wholeTurns: true })
      .catch(() => null);
    if (!first || first.error || !Array.isArray(first.entries)) return null;
    return {
      entries: [...first.entries],
      hasOlder: Boolean(first.hasOlder),
      startCursor: first.startCursor ?? null,
      epoch: typeof first.epoch === "string" && first.epoch.trim() ? first.epoch.trim() : null,
    };
  }

  /**
   * Walks all timeline pages older than `startCursor` once per (turn, epoch) to verify no
   * prior-turn transport-scoped background task (un-exited/daemon run_command, recurring cron or
   * IsDaemon schedule, running prior-turn schedule, invoke_subagent/run_workflow) exists.
   * Stops on the very first unsafe row.
   */
  private async scanPriorHistorySafety(
    handle: AgentHandleLike,
    startCursor: unknown,
    expectedEpoch: string | null,
    activeTurnId: string,
  ): Promise<{ status: "clean" | "unsafe" | "retry"; reason?: string }> {
    if (!handle.timeline?.refetch) return { status: "retry" };
    if (startCursor === null || startCursor === undefined) {
      return { status: "unsafe", reason: "history_truncated" };
    }

    let cursor: unknown = startCursor;
    let prevCursorKey = JSON.stringify(cursor);

    for (let page = 0; page < this.maxHistoryPages; page += 1) {
      const older = await handle.timeline
        .refetch({
          direction: "before",
          cursor,
          limit: this.historyPageLimit,
          wholeTurns: false,
        })
        .catch(() => null);
      if (!older || older.error || !Array.isArray(older.entries)) {
        return { status: "retry" };
      }
      if (older.staleCursor) {
        return { status: "retry" };
      }
      const pageEpoch =
        typeof older.epoch === "string" && older.epoch.trim() ? older.epoch.trim() : null;
      if (expectedEpoch && pageEpoch && pageEpoch !== expectedEpoch) {
        return { status: "retry" };
      }

      const unsafeReason = findSessionWideUnsafeBackgroundTask(older.entries, {
        activeTurnId,
        priorOnly: true,
      });
      if (unsafeReason) {
        return { status: "unsafe", reason: unsafeReason };
      }

      if (!older.hasOlder) {
        return { status: "clean" };
      }

      const nextCursor = older.startCursor ?? null;
      if (nextCursor === null || older.entries.length === 0) {
        return { status: "unsafe", reason: "history_truncated" };
      }
      const nextCursorKey = JSON.stringify(nextCursor);
      if (nextCursorKey === prevCursorKey) {
        return { status: "unsafe", reason: "history_truncated" };
      }
      cursor = nextCursor;
      prevCursorKey = nextCursorKey;
    }

    return { status: "unsafe", reason: "history_truncated" };
  }

  private async hasLiveBackgroundWork(
    live: AgentSnapshotLike,
    handle: AgentHandleLike,
  ): Promise<boolean | "unknown"> {
    const summary = live.backgroundWork;
    if (summary && typeof summary === "object") {
      const count = typeof summary.count === "number" ? summary.count : summary.total;
      if (typeof count === "number" && count > 0) return true;
    } else {
      // Paseo omits `backgroundWork` on snapshots when no provider/daemon background inventory exists,
      // and `agent.background_work.list.request` throws "Background work inventory is unavailable".
      return false;
    }
    if (typeof handle.backgroundWork?.list !== "function") return false;
    try {
      const items = await handle.backgroundWork.list();
      return Array.isArray(items) && items.length > 0;
    } catch (error) {
      return isFeatureUnsupportedError(error) ? false : "unknown";
    }
  }

  private async evaluateWatch(watch: TrackedTurnWatch): Promise<void> {
    if (watch.disposed || watch.evaluating || watch.promoting || this.disposed || !this.deps.isEnabled()) {
      return;
    }
    if (this.promotedTurns.has(`${watch.agentId}:${watch.turnId}`)) {
      return;
    }
    watch.evaluating = true;

    try {
      const preSelection = selectPromotableAgentNotification(watch.queueState);
      if (preSelection.kind !== "promote") {
        watch.quietBaseline = null;
        return;
      }
      if (this.promotedMessages.has(`${watch.agentId}:${preSelection.target.id}`)) {
        return;
      }

      const [refreshed, tailPage] = await Promise.all([
        watch.handle.refresh().catch(() => null),
        this.fetchTailPage(watch.handle),
      ]);

      if (watch.disposed || this.disposed || !this.deps.isEnabled()) return;

      const live = refreshed?.agent;
      if (
        !live ||
        live.status !== "running" ||
        live.archivedAt ||
        extractActiveTurnId(live) !== watch.turnId ||
        !live.provider ||
        !this.isEligibleAntigravityAgent({
          id: watch.agentId,
          provider: live.provider,
          background: live.background,
          internal: live.internal,
          metadata: live.metadata,
        })
      ) {
        this.detachWatch(watch.agentId);
        return;
      }

      if (Array.isArray(live.pendingPermissions) && live.pendingPermissions.length > 0) {
        watch.quietBaseline = null;
        this.scheduleEvaluation(watch, this.recheckIntervalMs);
        return;
      }

      const bgWork = await this.hasLiveBackgroundWork(live, watch.handle);
      if (watch.disposed || this.disposed || !this.deps.isEnabled()) return;
      if (bgWork !== false) {
        watch.quietBaseline = null;
        this.scheduleEvaluation(watch, this.recheckIntervalMs);
        return;
      }

      if (!tailPage) {
        watch.quietBaseline = null;
        this.scheduleEvaluation(watch, this.recheckIntervalMs);
        return;
      }

      // If prior history for this turn+epoch already proved permanently unsafe, fail closed without
      // spinning in a 750ms polling loop.
      if (
        watch.priorHistoryCheck &&
        watch.priorHistoryCheck.epoch === tailPage.epoch &&
        watch.priorHistoryCheck.result === "unsafe"
      ) {
        watch.quietBaseline = null;
        return;
      }

      // Step 1: Fast tail-page evaluation first (avoids scanning older history unless the current
      // turn actually looks parked on a qualifying one-shot schedule for a same-turn child).
      const nowMs = this.nowMs();
      const tailEval = evaluateAgySubagentWaitTimeline({
        entries: tailPage.entries,
        hasOlder: tailPage.hasOlder,
        priorHistorySafe: true,
        activeTurnId: watch.turnId,
        notificationChildIds: preSelection.childAgentIds,
        nowMs,
      });

      if (!tailEval.eligible) {
        watch.quietBaseline = null;
        if (isPermanentUnsafeTimelineReason(tailEval.reason)) {
          return;
        }
        // Keep watching while transient states settle (fast child finishing before schedule,
        // active foreground tool completing, or near-expiry waits).
        if (selectPromotableAgentNotification(watch.queueState).kind === "promote") {
          this.scheduleEvaluation(watch, this.recheckIntervalMs);
        }
        return;
      }

      // Step 2: If the session has older pages beyond the tail window, verify prior history ONCE
      // per (turn, epoch) and cache the outcome.
      if (tailPage.hasOlder) {
        const cachedClean =
          watch.priorHistoryCheck &&
          watch.priorHistoryCheck.epoch === tailPage.epoch &&
          watch.priorHistoryCheck.result === "clean";
        if (!cachedClean) {
          const historyResult = await this.scanPriorHistorySafety(
            watch.handle,
            tailPage.startCursor,
            tailPage.epoch,
            watch.turnId,
          );
          if (watch.disposed || this.disposed || !this.deps.isEnabled()) return;
          if (historyResult.status === "retry") {
            watch.quietBaseline = null;
            if (selectPromotableAgentNotification(watch.queueState).kind === "promote") {
              this.scheduleEvaluation(watch, this.recheckIntervalMs);
            }
            return;
          }
          watch.priorHistoryCheck = {
            epoch: tailPage.epoch,
            result: historyResult.status,
            reason: historyResult.reason,
          };
          if (historyResult.status === "unsafe") {
            watch.quietBaseline = null;
            return;
          }
        }
      }

      const evalResult = tailEval;

      // Require two quiet observations separated by quietSettleMs with zero timeline stream churn.
      const streamQuietMs = nowMs - watch.lastStreamEventAtMs;
      if (
        !watch.quietBaseline ||
        watch.quietBaseline.fingerprint !== evalResult.tailFingerprint ||
        streamQuietMs < this.quietSettleMs
      ) {
        watch.quietBaseline = {
          fingerprint: evalResult.tailFingerprint,
          observedAtMs: nowMs,
        };
        const remainingQuietMs = Math.max(
          25,
          this.quietSettleMs - Math.min(streamQuietMs, this.quietSettleMs),
        );
        this.scheduleEvaluation(watch, Math.max(remainingQuietMs, this.quietSettleMs));
        return;
      }

      const settledElapsedMs = nowMs - watch.quietBaseline.observedAtMs;
      if (settledElapsedMs < this.quietSettleMs) {
        this.scheduleEvaluation(watch, Math.max(25, this.quietSettleMs - settledElapsedMs));
        return;
      }

      // Final synchronous re-check immediately prior to promote (ZERO awaits between check and RPC).
      if (watch.disposed || this.disposed || !this.deps.isEnabled()) return;
      const syncSelection = selectPromotableAgentNotification(watch.queueState);
      if (
        syncSelection.kind !== "promote" ||
        syncSelection.target.id !== preSelection.target.id ||
        this.promotedMessages.has(`${watch.agentId}:${syncSelection.target.id}`) ||
        this.nowMs() - watch.lastStreamEventAtMs < this.quietSettleMs
      ) {
        watch.quietBaseline = null;
        if (syncSelection.kind === "promote") {
          this.scheduleEvaluation(watch, this.recheckIntervalMs);
        }
        return;
      }

      watch.promoting = true;
      const targetId = syncSelection.target.id;
      let outcome: QueuePromoteResponseLike | null = null;
      let promoteError: unknown = null;
      try {
        outcome = await watch.handle.queue!.promote!(targetId, "steer", {
          timeout: this.promoteTimeoutMs,
        });
      } catch (error) {
        promoteError = error;
      } finally {
        watch.promoting = false;
      }

      if (outcome?.promoted && Array.isArray(outcome.dispatchedIds) && outcome.dispatchedIds.includes(targetId)) {
        this.recordPromoted(watch.agentId, watch.turnId, targetId);
        console.log(
          "[smart-router:agy-wait-guard] promoted stranded subagent notification",
          JSON.stringify({
            agentId: watch.agentId,
            turnId: watch.turnId,
            dispatchedCount: outcome.dispatchedIds.length,
          }),
        );
        return;
      }

      // H2: RPC timeout is unknown (Paseo may still be starting the turn); never blindly retry.
      if (promoteError && isTimeoutError(promoteError)) {
        console.warn(
          "[smart-router:agy-wait-guard] promote timed out; leaving queue untouched",
          watch.agentId,
        );
        return;
      }

      // H2: Failed or empty-dispatchedIds promotion. Re-verify whether the exact turn is still
      // running before permitting a single retry; if the turn ended, never unhold (could be Stop).
      const postRefresh = await watch.handle.refresh().catch(() => null);
      const postAgent = postRefresh?.agent;
      const sameTurnRunning =
        Boolean(postAgent) &&
        postAgent!.status === "running" &&
        extractActiveTurnId(postAgent) === watch.turnId;

      if (
        sameTurnRunning &&
        !watch.disposed &&
        this.deps.isEnabled() &&
        watch.retriesUsed < MAX_PROMOTE_RETRIES &&
        selectPromotableAgentNotification(watch.queueState).kind === "promote"
      ) {
        watch.retriesUsed += 1;
        watch.quietBaseline = null;
        this.scheduleEvaluation(watch, this.recheckIntervalMs);
        return;
      }

      console.warn(
        "[smart-router:agy-wait-guard] stranded notification promote did not confirm dispatch; leaving queue untouched",
        JSON.stringify({
          agentId: watch.agentId,
          turnId: watch.turnId,
          sameTurnRunning,
          reason: outcome?.reason ?? (promoteError instanceof Error ? promoteError.message : "unknown"),
        }),
      );
    } finally {
      watch.evaluating = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.detachAllWatches();
    this.promotedTurns.clear();
    this.promotedMessages.clear();
  }
}
