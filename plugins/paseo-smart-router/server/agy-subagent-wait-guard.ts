import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { isHiddenHelperAgent } from "../shared/agent-helpers";
import {
  evaluateAgySubagentWaitTimeline,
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
const MAX_TIMELINE_PAGES = 10;
const TIMELINE_PAGE_LIMIT = 20;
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

interface AgentHandleLike {
  refresh(): Promise<{ agent?: AgentSnapshotLike | null } | null>;
  timeline?: {
    refetch(options: {
      direction: "tail" | "before" | "after";
      limit?: number;
      cursor?: string;
      wholeTurns?: boolean;
    }): Promise<{
      entries?: readonly TimelineEntryLike[];
      hasOlder?: boolean;
      startCursor?: string | null;
      error?: unknown;
    } | null>;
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

interface TrackedTurnWatch {
  readonly agentId: string;
  readonly turnId: string;
  readonly paseo: Paseo;
  readonly handle: AgentHandleLike;
  queueState: QueueStateLike | null;
  lastStreamEventAtMs: number;
  quietBaseline: { fingerprint: string; observedAtMs: number } | null;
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
    const listFn = (paseo?.agents as { list?: () => Promise<unknown> } | undefined)?.list;
    if (typeof listFn !== "function") return;
    const raw = await listFn.call(paseo.agents).catch(() => null);
    const agents: AgentSnapshotLike[] = Array.isArray(raw)
      ? (raw as AgentSnapshotLike[])
      : Array.isArray((raw as { agents?: unknown } | null)?.agents)
        ? ((raw as { agents: AgentSnapshotLike[] }).agents ?? [])
        : [];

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

  private async fetchFullTimeline(
    handle: AgentHandleLike,
  ): Promise<{ entries: TimelineEntryLike[]; hasOlder: boolean } | null> {
    if (!handle.timeline?.refetch) return null;
    const first = await handle.timeline
      .refetch({ direction: "tail", limit: TIMELINE_PAGE_LIMIT, wholeTurns: true })
      .catch(() => null);
    if (!first || first.error || !Array.isArray(first.entries)) return null;

    let entries = [...first.entries];
    let hasOlder = Boolean(first.hasOlder);
    let cursor = first.startCursor ?? null;

    for (let page = 1; page < MAX_TIMELINE_PAGES && hasOlder && cursor; page += 1) {
      const older = await handle.timeline
        .refetch({ direction: "before", cursor, limit: TIMELINE_PAGE_LIMIT, wholeTurns: true })
        .catch(() => null);
      if (!older || older.error || !Array.isArray(older.entries) || older.entries.length === 0) {
        return { entries, hasOlder: true };
      }
      entries = [...older.entries, ...entries];
      hasOlder = Boolean(older.hasOlder);
      cursor = older.startCursor ?? null;
    }

    return { entries, hasOlder };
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

      const [refreshed, timeline] = await Promise.all([
        watch.handle.refresh().catch(() => null),
        this.fetchFullTimeline(watch.handle),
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

      if (!timeline) {
        watch.quietBaseline = null;
        this.scheduleEvaluation(watch, this.recheckIntervalMs);
        return;
      }

      const nowMs = this.nowMs();
      const evalResult = evaluateAgySubagentWaitTimeline({
        entries: timeline.entries,
        hasOlder: timeline.hasOlder,
        activeTurnId: watch.turnId,
        notificationChildIds: preSelection.childAgentIds,
        nowMs,
      });

      if (!evalResult.eligible) {
        watch.quietBaseline = null;
        // Keep watching while the turn stays running and the notification remains stranded
        // (covers fast children finishing before the parent calls schedule, or near-expiry waits).
        if (selectPromotableAgentNotification(watch.queueState).kind === "promote") {
          this.scheduleEvaluation(watch, this.recheckIntervalMs);
        }
        return;
      }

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
