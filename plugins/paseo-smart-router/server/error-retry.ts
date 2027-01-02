import { appliesToModel, matchesUsage } from "../shared/omp-quota";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, statfs, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { PluginHandlerContext, PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { residentBot } from "../shared/bot-identity";
import { evaluateUsageReadiness, readAgentAutoResumeState } from "../shared/auto-resume";
import { isReportObservedAtStale } from "../shared/routing-engine";
import {
  getCodexCreditsRemaining,
  hasConflictingUsageReports,
  hasPaidSubscriptionCredits,
  isProtectedPaidCreditsReport,
  type NormalizedUsageReport,
} from "../shared/usage-types";
import { isCreditsBurnReportFresh } from "../shared/routing-engine";
import { verifyStrictSlotAdmission } from "./route-hook";
import { isCompactionTurn, isCompactionUserMessage } from "../shared/compaction";
import { minUntaggedRowIndex } from "../shared/cyber-policy-failover";
import { isTurnSuppressedByStreamGuard } from "../shared/stream-guard";
import { isTurnSuppressedByLocalStreamGuardStore } from "./stream-guard-store";
import {
  ERROR_RETRY_GRACE_MS,
  ERROR_RETRY_LOW_DISK_BYTES,
  ERROR_RETRY_MAX_ATTEMPTS,
  ERROR_RETRY_METADATA_KEY,
  ERROR_RETRY_SAME_STOP_MS,
  ERROR_RETRY_WARN_DISK_BYTES,
  LEGACY_ERROR_RETRY_METADATA_KEY,
  buildErrorRetryMessageId,
  checkErrorRetryEligibility,
  classifyErrorForRetry,
  computeErrorRetryDueAtMs,
  formatErrorRetryCategoryLabel,
  readAgentErrorRetryState,
  selectRetryPrompt,
  type ErrorRetryAttemptRecord,
  type ErrorRetrySnapshot,
  type ErrorRetryState,
  type ErrorRetrySummary,
  type TrackedErrorRetryEntry,
} from "../shared/error-retry";
import {
  DISMISSED_RETRY_METADATA_KEY,
  ERROR_ACK_AT_METADATA_KEY,
  HANDLED_DISCONNECT_AT_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  LEGACY_DISMISSED_RETRY_METADATA_KEY,
  LEGACY_ERROR_RETRY_MESSAGE_PREFIX,
  SMART_ROUTER_ROUTE_METADATA_KEY,
  hasNoCreditsBurnOptOut,
  parseLastErrorMetadata,
  parseRouteProvenance,
} from "../shared/route-metadata";
import {
  isFamilyDisabled,
  resolveKnownFamilyOrFailClosed,
} from "../shared/provider-family";
import {
  SMART_ROUTER_PROVIDER_ID,
  canBurnCreditsForSession,
  type SmartRouterConfig,
} from "../shared/settings";
import type { CooldownStore } from "./cooldown-store";
import { reportBlockedStop } from "./blocked-stop";
import { recoveryPages } from "./recovery-feed";
import { defaultAgentRecoveryLock, inspectStopTurnSafety, stopTurnPosition, type AgentRecoveryLock } from "./recovery-switches";
import { reportRecoveryRejection, type FailureReporter } from "./failure-reporter";
import type { SmartRouterUsageCache } from "./usage-cache";
import { resolveLegacyAskInboxDataDir, resolvePaseoHome, resolvePluginDataDir } from "./paths";
import {
  agentModel,
  applyRecoveryFastTier,
  hasManualUserTakeover,
  isEnded,
  isSameWorkspaceChild,
  recoveryError,
  refreshForRecovery,
  timeMs,
  type AgentHandle,
  type ResumeAgent,
} from "./resume-lifecycle";

type Paseo = PluginHandlerContext["paseo"];

const MAX_HISTORY_ENTRIES = 6;
const DISCONNECT_WINDOW_MS = 10 * 60_000;

type StreamGuardSuppressionCheck = (
  agentId: string,
  turnId: string | null | undefined,
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  referenceMs: number,
  lastUserMessageAt?: string | null,
) => boolean;

function isDisconnectSuppressedByStreamGuard(
  agent: ResumeAgent,
  turnId: string | null | undefined,
  occurredAt: number,
  check?: StreamGuardSuppressionCheck,
): boolean {
  const effectiveTurnId = turnId ?? agent.lastSettledTurnId ?? null;
  if (check?.(agent.id, effectiveTurnId, agent.metadata, occurredAt, agent.lastUserMessageAt)) {
    return true;
  }
  return (
    isTurnSuppressedByStreamGuard(
      agent.metadata,
      effectiveTurnId,
      occurredAt,
      agent.lastUserMessageAt,
    ) ||
    isTurnSuppressedByLocalStreamGuardStore(
      agent.id,
      effectiveTurnId,
      occurredAt,
      agent.lastUserMessageAt,
    )
  );
}

function recentDisconnect(
  agent: ResumeAgent,
  nowMs: number,
  source: "snapshot" | "listing",
  isStreamGuardSuppressed?: StreamGuardSuppressionCheck,
) {
  const job = readAgentErrorRetryState(agent.metadata);
  if (
    agent.background ||
    agent.internal ||
    agent.attentionReason === "finished" ||
    readAgentAutoResumeState(agent.metadata) ||
    (job && (job.status !== "retrying" || !job.lastSentAt))
  )
    return null;
  const error = recoveryError(agent, source);
  if (!error) return null;
  const nativeAt = agent.attentionReason === "error" ? timeMs(agent.attentionTimestamp) : 0;
  const occurredAt = nativeAt || error.occurredAt;
  const stored = parseLastErrorMetadata(agent.metadata?.[LAST_ERROR_METADATA_KEY]);
  const dismissal = dismissedRetry(agent);
  if (
    !occurredAt ||
    occurredAt > nowMs ||
    nowMs - occurredAt > DISCONNECT_WINDOW_MS ||
    occurredAt <= timeMs(agent.lastUserMessageAt) ||
    occurredAt <= timeMs(agent.metadata?.[ERROR_ACK_AT_METADATA_KEY]) ||
    occurredAt <= timeMs(agent.metadata?.[HANDLED_DISCONNECT_AT_METADATA_KEY]) ||
    (job && occurredAt <= timeMs(job.lastSentAt)) ||
    (dismissal && dismissal.at >= occurredAt) ||
    (stored?.retrySummary && timeMs(stored.occurredAt) >= occurredAt) ||
    isDisconnectSuppressedByStreamGuard(agent, error.turnId, occurredAt, isStreamGuardSuppressed)
  )
    return null;
  const outcome = { kind: "failed" as const, error: { message: error.message } };
  const classified = classifyErrorForRetry({
    outcome,
    provider: agent.provider,
    nowMs,
    errorMessages: [],
    noticeMessages: [],
    hasAssistantText: false,
    hasToolResults: false,
  });
  if (classified.category !== "transport_disconnect") return null;
  const retryId = job ? buildErrorRetryMessageId(job.jobId, job.attempts) : null;
  return { outcome, turnId: error.turnId, recovery: { occurredAt, model: agentModel(agent), retryId } };
}

function resolveIndexPath(): string {
  return join(resolvePluginDataDir(), "error-retry-index.json");
}

function resolveLegacyIndexPath(): string {
  return join(resolveLegacyAskInboxDataDir(), "error-retry-index.json");
}

export async function checkFreeDiskBytes(targetPath?: string | null): Promise<number | null> {
  const candidates = [targetPath?.trim(), resolvePaseoHome(), homedir()].filter(
    (p): p is string => Boolean(p),
  );
  for (const path of candidates) {
    try {
      const info = await statfs(path);
      const avail = Number(info.bavail) * Number(info.bsize);
      if (Number.isFinite(avail) && avail >= 0) return avail;
    } catch {
      continue;
    }
  }
  return null;
}

function dismissedRetry(agent: ResumeAgent) {
  const value =
    agent.metadata?.[DISMISSED_RETRY_METADATA_KEY] ??
    agent.metadata?.[LEGACY_DISMISSED_RETRY_METADATA_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  return {
    turnId: typeof obj.turnId === "string" ? obj.turnId : null,
    at: timeMs(obj.at),
    stoppedAt: timeMs(obj.stoppedAt),
    message: typeof obj.message === "string" ? obj.message : "",
    provider: typeof obj.provider === "string" ? obj.provider : "",
    model: obj.model === null || typeof obj.model === "string" ? obj.model : undefined,
  };
}

function extractTurnDetails(
  entries: readonly unknown[],
  turnId: string | null,
  includeSystemErrors: boolean,
): {
  errorMessages: string[];
  noticeMessages: string[];
  closingAssistantText: string;
  hasAssistantText: boolean;
  hasToolResults: boolean;
} {
  const errorMessages: string[] = [];
  const noticeMessages: string[] = [];
  let closingAssistantText = "";
  let hasAssistantText = false;
  let hasToolResults = false;
  const minUntaggedIdx = minUntaggedRowIndex(entries, turnId);

  for (let i = 0; i < entries.length; i += 1) {
    const raw = entries[i];
    if (!raw || typeof raw !== "object") continue;
    const row = raw as { turnId?: string | null; item?: Record<string, unknown> };
    if (turnId && row.turnId && row.turnId !== turnId) continue;
    const item = row.item;
    if (!item || typeof item !== "object") continue;
    if (item.type === "error" && typeof item.message === "string" && item.message.trim()) {
      errorMessages.push(item.message.trim());
    } else if (
      item.type === "notification" &&
      item.level !== "info" &&
      typeof item.message === "string" &&
      item.message.trim()
    ) {
      noticeMessages.push(item.message.trim());
    } else if (
      item.type === "assistant_message" &&
      typeof item.text === "string" &&
      item.text.trim()
    ) {
      if (item.text.trimStart().startsWith("[System Error]")) {
        if (includeSystemErrors && (row.turnId ? row.turnId === turnId : i > minUntaggedIdx)) {
          errorMessages.push(item.text.trim());
        }
      } else {
        closingAssistantText = item.text;
        hasAssistantText = true;
      }
    } else if (item.type === "tool_call") {
      closingAssistantText = "";
      hasToolResults = true;
    } else if (item.type === "user_message") {
      closingAssistantText = "";
    }
  }

  return { errorMessages, noticeMessages, closingAssistantText, hasAssistantText, hasToolResults };
}

function appendHistory(
  prior: readonly ErrorRetryAttemptRecord[],
  attempt: number,
  at: string,
  error: string,
): ErrorRetryAttemptRecord[] {
  const next: ErrorRetryAttemptRecord = {
    attempt,
    at,
    error: error.trim().slice(0, 400) || "执行异常中断",
  };
  return [...prior, next].slice(-MAX_HISTORY_ENTRIES);
}

async function isEligibleForErrorRetry(
  paseo: Paseo,
  agent: ResumeAgent,
  sweeping = false,
): Promise<boolean> {
  if (isEnded(agent)) return false;
  const isBot = residentBot(agent) !== null;
  let workspaceBackground = false;
  if ((!isBot || sweeping) && agent.workspaceId) {
    const workspace = await paseo.workspaces
      .ref(agent.workspaceId)
      .refresh()
      .catch(() => null);
    if (!workspace || (sweeping && workspace.background)) return false;
    workspaceBackground = workspace.background === true;
  }
  const sameWorkspaceChild = await isSameWorkspaceChild(paseo, agent);
  return checkErrorRetryEligibility({
    agent: {
      ...agent,
      parentAgentId: sameWorkspaceChild ? (agent.labels?.["paseo.parent-agent-id"] ?? "child") : null,
    },
    workspaceBackground,
  }).eligible;
}

async function obsoleteRetryJob(
  handle: AgentHandle,
  agent: ResumeAgent,
  job: ErrorRetryState,
): Promise<boolean> {
  if (isEnded(agent) || agent.provider !== job.provider || agentModel(agent) !== job.model) {
    return true;
  }
  if (job.runtimeModel && agent.runtimeInfo?.model && job.runtimeModel !== agent.runtimeInfo.model) {
    return true;
  }
  return hasManualUserTakeover(handle, agent, job, (attempt) => [
    buildErrorRetryMessageId(job.jobId, attempt),
    `${LEGACY_ERROR_RETRY_MESSAGE_PREFIX}${job.jobId}:${attempt}`,
  ]);
}

export interface ErrorRetryCoordinatorDeps {
  recoveryLock?: AgentRecoveryLock;
  indexPath?: string;
  legacyIndexPath?: string;
  now?: () => number;
  isEnabled?: () => boolean;
  checkAntigravityNoCredits?: (providerId: string) => Promise<boolean>;
  isSettingsUsable?: () => boolean;
  handlingFailure?: (agentId: string) => boolean;
  isStreamGuardSuppressed?: StreamGuardSuppressionCheck;
  getConfig?: () => SmartRouterConfig;
  usageCache?: SmartRouterUsageCache;
  cooldownStore?: CooldownStore;
  backoffMs?: readonly number[];
  jitterMaxMs?: number;
  lowDiskThresholdBytes?: number;
  checkDiskFreeBytes?: (targetPath?: string | null) => Promise<number | null>;
  persistentPaseo?: Paseo | null;
}

export class ErrorRetryCoordinator {
  private readonly tracked = new Map<string, TrackedErrorRetryEntry>();
  private readonly listeners = new Set<(snapshot: ErrorRetrySnapshot) => void>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly indexed = new Set<string>();
  private readonly canceling = new Set<string>();
  private readonly indexPath: string;
  private readonly legacyIndexPath: string;
  private persistentPaseo: Paseo | null = null;
  private paseo: Paseo | null = null;
  private loading: Promise<void> | undefined;
  private recovering: Promise<void> | undefined;
  private indexDirty = false;
  private indexWrites: Promise<void> = Promise.resolve();
  private stopWatching: (() => void) | undefined;
  private stopProviders?: () => void;
  private readyTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(
    private readonly reporter: FailureReporter,
    private readonly deps?: ErrorRetryCoordinatorDeps,
  ) {
    this.indexPath = deps?.indexPath ?? resolveIndexPath();
    this.legacyIndexPath = deps?.legacyIndexPath ?? resolveLegacyIndexPath();
    this.persistentPaseo = deps?.persistentPaseo ?? null;
    this.paseo = this.persistentPaseo;
  }

  adoptPaseo(paseo: Paseo): void {
    if (this.disposed) return;
    this.persistentPaseo = paseo;
    this.paseo = paseo;
  }

  private resolveBackgroundPaseo(fallback?: Paseo | null): Paseo | null {
    return this.persistentPaseo ?? this.paseo ?? fallback ?? null;
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.stopWatching?.();
    this.stopProviders?.();
    clearTimeout(this.readyTimer);
    this.listeners.clear();
  }

  snapshot(): ErrorRetrySnapshot {
    return { entries: Array.from(this.tracked.values()) };
  }

  hasActiveWork(matches: (state: ErrorRetryState) => boolean): boolean {
    for (const { state } of this.tracked.values()) {
      if (matches(state)) return true;
    }
    return false;
  }

  subscribe(listener: (snapshot: ErrorRetrySnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.snapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
      }
    }
  }

  private nowMs(): number {
    return this.deps?.now ? this.deps.now() : Date.now();
  }

  private lowDiskThreshold(): number {
    return this.deps?.lowDiskThresholdBytes ?? ERROR_RETRY_LOW_DISK_BYTES;
  }

  private async diskFreeBytes(cwd?: string | null): Promise<number | null> {
    if (this.deps?.checkDiskFreeBytes) return this.deps.checkDiskFreeBytes(cwd);
    return checkFreeDiskBytes(cwd);
  }

  private serialize<T>(agentId: string, work: () => Promise<T>): Promise<T> {
    return (this.deps?.recoveryLock ?? defaultAgentRecoveryLock).run(agentId, work);
  }

  private clearTimer(agentId: string): void {
    const existing = this.timers.get(agentId);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.timers.delete(agentId);
    }
  }

  private armTimer(agentId: string, jobId: string, dueAtIso: string, paseo: Paseo): void {
    this.clearTimer(agentId);
    if (this.disposed) return;
    const timerPaseo = this.resolveBackgroundPaseo(paseo) ?? paseo;
    const dueMs = Date.parse(dueAtIso);
    const delayMs = Number.isFinite(dueMs) ? Math.max(50, dueMs - this.nowMs()) : 50;
    const timer = setTimeout(() => {
      if (this.timers.get(agentId) === timer) this.timers.delete(agentId);
      if (this.disposed) return;
      void this.executeRetry(agentId, jobId, timerPaseo).catch((error) => {
        console.warn("[smart-router:error-retry] retry dispatch failed", agentId, error);
      });
    }, delayMs);
    timer.unref?.();
    this.timers.set(agentId, timer);
  }

  private async ensureAttached(
    paseo: Paseo,
    options?: { readonly persistent?: boolean },
  ): Promise<void> {
    // Foreground RPCs (`cancel`, `triggerNow`) pass short-lived `ctx.paseo` that closes on RPC return;
    // never overwrite the coordinator's persistent background client or bind watchers/timers to it.
    const bgPaseo =
      this.persistentPaseo ??
      (options?.persistent === false ? (this.paseo ?? paseo) : paseo);
    if (options?.persistent !== false || !this.paseo) {
      this.paseo = bgPaseo;
    }
    this.loading ??= this.loadIndex(bgPaseo).catch((error) => {
      this.loading = undefined;
      throw error;
    });
    await this.loading;
  }

  private watchAgents(paseo: Paseo): void {
    if (this.stopWatching || this.disposed || typeof paseo.agents.subscribe !== "function") return;
    this.stopWatching = paseo.agents.subscribe((event) => {
      if (this.disposed) return;
      if (event.kind === "remove") {
        if (this.indexed.has(event.agentId)) {
          void this.untrackAgent(event.agentId);
        }
        return;
      }
      if (event.kind !== "upsert") return;
      const { agent } = event;
      if (
        !this.indexed.has(agent.id) &&
        !readAgentErrorRetryState((agent.metadata as Record<string, unknown> | null) ?? null)
      ) {
        return;
      }
      void this.reconcile(agent.id, paseo).catch(() => {});
    });
  }

  private watchProviders(paseo: Paseo): void {
    if (this.stopProviders || this.disposed || !paseo.providers?.subscribe) return;
    let ready = new Set<string>();
    this.stopProviders = paseo.providers.subscribe(({ cwd, entries }) => {
      if (this.disposed || cwd) return;
      const next = new Set(
        entries
          .filter(
            (entry) =>
              entry.provider !== SMART_ROUTER_PROVIDER_ID &&
              entry.enabled &&
              entry.status === "ready",
          )
          .map((entry) => entry.provider),
      );
      const gained = [...next].some((id) => !ready.has(id));
      ready = next;
      if (!gained || this.readyTimer) return;
      this.readyTimer = setTimeout(async () => {
        await this.recovering?.catch(() => {});
        this.readyTimer = undefined;
        if (!this.disposed)
          await this.recover(paseo).catch((error) => {
            console.warn("[smart-router] provider recovery failed", error);
          });
      }, 200);
      this.readyTimer.unref?.();
    });
  }

  private async saveIndex(): Promise<void> {
    const ids = Array.from(this.indexed).sort();
    const run = this.indexWrites.then(async () => {
      if (ids.length === 0) {
        await rm(this.indexPath, { force: true });
      } else {
        await mkdir(dirname(this.indexPath), { recursive: true });
        const tmp = `${this.indexPath}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(tmp, `${JSON.stringify({ version: 1, agentIds: ids }, null, 2)}\n`, "utf8");
        await rename(tmp, this.indexPath);
      }
      this.indexDirty = false;
    });
    this.indexWrites = run.catch(() => {
      this.indexDirty = true;
    });
    await run;
  }

  private async readAgentIdsFromFile(path: string): Promise<string[]> {
    try {
      const raw = await readFile(path, "utf8");
      const parsed = JSON.parse(raw) as { agentIds?: unknown };
      if (!Array.isArray(parsed.agentIds)) return [];
      return parsed.agentIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
    } catch {
      return [];
    }
  }

  private async loadIndex(paseo: Paseo): Promise<void> {
    this.watchAgents(paseo);
    this.watchProviders(paseo);
    let ids = await this.readAgentIdsFromFile(this.indexPath);
    if (ids.length === 0) {
      ids = await this.readAgentIdsFromFile(this.legacyIndexPath);
    }
    if (ids.length === 0) return;
    for (const id of ids) this.indexed.add(id);
    for (const id of ids) {
      await this.reconcile(id, paseo).catch(() => {});
    }
    if (this.indexed.size > 0) {
      await this.saveIndex().catch(() => {});
    }
  }

  private async scanActiveAgents(paseo: Paseo): Promise<void> {
    for await (const page of recoveryPages(paseo, { includeBackground: true })) {
      for (const { agent } of page.entries) {
        if (this.disposed) return;
        const failure =
          this.deps?.isEnabled?.() === false || this.deps?.handlingFailure?.(agent.id)
            ? null
            : recentDisconnect(agent, this.nowMs(), "listing", this.deps?.isStreamGuardSuppressed);
        if (!failure) {
          if (readAgentErrorRetryState(agent.metadata)) {
            this.indexed.add(agent.id);
            await this.reconcile(agent.id, paseo).catch(() => {});
          }
          continue;
        }
        await this.onTurnAfter(
          {
            agent: {
              ...agent,
              workspaceId: agent.workspaceId ?? null,
              parentAgentId: agent.labels?.["paseo.parent-agent-id"] ?? null,
              background: false,
              metadata: agent.metadata ?? {},
            },
            ...failure,
          },
          paseo,
        ).catch((error) => {
          console.warn("[smart-router] disconnect recovery failed", agent.id, error);
        });
      }
    }
    if (this.indexed.size > 0) {
      await this.saveIndex().catch(() => {});
    }
  }

  private async track(agent: ResumeAgent, state: ErrorRetryState, paseo: Paseo): Promise<void> {
    const title = (agent.title?.trim() || agent.id.slice(0, 8)).slice(0, 160);
    this.tracked.set(agent.id, {
      agentId: agent.id,
      workspaceId: agent.workspaceId ?? null,
      title,
      state,
    });
    const added = !this.indexed.has(agent.id);
    this.indexed.add(agent.id);
    if (state.status === "waiting") {
      this.armTimer(agent.id, state.jobId, state.dueAt, paseo);
    } else {
      this.clearTimer(agent.id);
    }
    this.emit();
    if (added) await this.saveIndex().catch(() => {});
  }

  private async untrackAgent(agentId: string): Promise<void> {
    this.clearTimer(agentId);
    const hadTracked = this.tracked.delete(agentId);
    const hadIndexed = this.indexed.delete(agentId);
    if (hadTracked) this.emit();
    if (hadIndexed) await this.saveIndex().catch(() => {});
  }

  private async retire(
    handle: AgentHandle,
    agent: ResumeAgent,
    job: ErrorRetryState,
    options: { acknowledgeError: boolean },
  ): Promise<boolean> {
    // Retirement only needs the job identity. Provider restoration was already awaited by the caller.
    const live = (await handle.refresh().catch(() => null))?.agent;
    const current = readAgentErrorRetryState(live?.metadata);
    if (!live || this.disposed || this.canceling.has(`${agent.id}/${job.jobId}`) ||
        current?.jobId !== job.jobId || current.status !== job.status || current.attempts !== job.attempts) return false;
    try {
      await handle.setMetadata({
        [ERROR_RETRY_METADATA_KEY]: null,
        [LEGACY_ERROR_RETRY_METADATA_KEY]: null,
        ...(options.acknowledgeError
          ? {
              [LAST_ERROR_METADATA_KEY]: null,
              [ERROR_ACK_AT_METADATA_KEY]: new Date(this.nowMs()).toISOString(),
            }
          : {}),
      });
    } catch {
      return false;
    }
    await this.untrackAgent(agent.id);
    return true;
  }

  private async currentJob(
    paseo: Paseo,
    handle: AgentHandle,
    agent: ResumeAgent,
    settlingTurn = false,
  ): Promise<ErrorRetryState | null> {
    const rawMeta = (agent.metadata as Record<string, unknown> | null | undefined) ?? null;
    const job = readAgentErrorRetryState(rawMeta);
    if (!job) {
      if (this.tracked.has(agent.id) || this.indexed.has(agent.id)) {
        await this.untrackAgent(agent.id);
      }
      return null;
    }
    if ((await obsoleteRetryJob(handle, agent, job)) || !(await isEligibleForErrorRetry(paseo, agent))) {
      await this.retire(handle, agent, job, { acknowledgeError: false });
      return null;
    }
    // Expire abandoned sends, never an active retry or its just-finished turn.
    if (
      !settlingTurn &&
      !agent.activeTurn &&
      agent.status !== "running" &&
      agent.status !== "initializing" &&
      job.status === "retrying" &&
      job.lastSentAt &&
      this.nowMs() - Math.max(timeMs(job.lastSentAt), timeMs(agent.attentionTimestamp)) >= ERROR_RETRY_GRACE_MS &&
      !recentDisconnect(agent, this.nowMs(), "snapshot")
    ) {
      await this.retire(handle, agent, job, { acknowledgeError: false });
      return null;
    }
    if (!rawMeta?.[ERROR_RETRY_METADATA_KEY] && rawMeta?.[LEGACY_ERROR_RETRY_METADATA_KEY]) {
      await handle
        .setMetadata({
          [ERROR_RETRY_METADATA_KEY]: job as unknown as JsonValue,
          [LEGACY_ERROR_RETRY_METADATA_KEY]: null,
        })
        .catch(() => {});
    }
    await this.track(agent, job, paseo);
    return job;
  }

  private async reconcile(agentId: string, paseo: Paseo): Promise<void> {
    await this.serialize(agentId, async () => {
      const handle = paseo.agents.ref(agentId);
      const snapshot = await refreshForRecovery(handle);
      if (snapshot === undefined) return;
      if (!snapshot) return this.untrackAgent(agentId);
      await this.currentJob(paseo, handle, snapshot);
    });
  }

  async recover(paseo: Paseo): Promise<void> {
    if (this.disposed || this.deps?.isEnabled?.() === false) return;
    if (this.recovering) return this.recovering;
    const run = (async () => {
      await this.ensureAttached(paseo);
      await this.scanActiveAgents(paseo);
    })().finally(() => {
      if (this.recovering === run) this.recovering = undefined;
    });
    this.recovering = run;
    return run;
  }

  async onTurnBefore(agent: PluginHookAgent, paseo: Paseo): Promise<void> {
    await this.ensureAttached(paseo);
    if (
      this.indexed.has(agent.id) ||
      readAgentErrorRetryState((agent.metadata as Record<string, unknown> | null) ?? null)
    ) {
      await this.reconcile(agent.id, paseo);
    }
  }

  async onQuotaTakeover(agent: PluginHookAgent, paseo: Paseo): Promise<void> {
    await this.ensureAttached(paseo);
    if (
      !this.indexed.has(agent.id) &&
      !readAgentErrorRetryState((agent.metadata as Record<string, unknown> | null) ?? null)
    ) {
      return;
    }
    await this.serialize(agent.id, async () => {
      const handle = paseo.agents.ref(agent.id);
      const snapshot = (await handle.refresh().catch(() => null))?.agent;
      if (!snapshot) return this.untrackAgent(agent.id);
      const job = readAgentErrorRetryState(
        (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
      );
      if (!job) return this.untrackAgent(agent.id);
      await handle.setMetadata({
        [ERROR_RETRY_METADATA_KEY]: null,
        [LEGACY_ERROR_RETRY_METADATA_KEY]: null,
      });
      await this.untrackAgent(agent.id);
    });
  }

  async onAgentEnded(event: PluginHookAgent, paseo: Paseo): Promise<void> {
    await this.ensureAttached(paseo);
    if (
      this.indexed.has(event.id) ||
      readAgentErrorRetryState((event.metadata as Record<string, unknown> | null) ?? null)
    ) {
      await this.reconcile(event.id, paseo);
    }
  }

  async onWorkspaceArchived(workspaceId: string, paseo: Paseo): Promise<void> {
    await this.ensureAttached(paseo);
    for (const entry of [...this.tracked.values()]) {
      if (entry.workspaceId === workspaceId) {
        await this.reconcile(entry.agentId, paseo);
      }
    }
  }

  async cancel(
    input: { agentId: string; jobId: string; replacementAgentId?: string },
    paseo: Paseo,
  ): Promise<{ canceled: boolean }> {
    const key = `${input.agentId}/${input.jobId}`;
    this.canceling.add(key);
    try {
      await this.ensureAttached(paseo, { persistent: false });
      return await this.serialize(input.agentId, async () => {
        const handle = paseo.agents.ref(input.agentId);
        const snapshot = (await handle.refresh().catch(() => null))?.agent;
        if (!snapshot) {
          await this.untrackAgent(input.agentId);
          return { canceled: false };
        }
        const job = readAgentErrorRetryState(
          (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
        );
        if (!job || job.jobId !== input.jobId) {
          await this.untrackAgent(input.agentId);
          return { canceled: false };
        }
        const nowIso = new Date(this.nowMs()).toISOString();
        await handle.setMetadata({
          [ERROR_RETRY_METADATA_KEY]: null,
          [LEGACY_ERROR_RETRY_METADATA_KEY]: null,
          [DISMISSED_RETRY_METADATA_KEY]: {
            at: nowIso,
            stoppedAt: job.stoppedAt,
            turnId: job.stopTurnId ?? null,
            message: job.reasonMessage.slice(0, 600),
            provider: job.provider,
            model: job.model,
            ...(input.replacementAgentId ? { replacementAgentId: input.replacementAgentId } : {}),
          },
          [LEGACY_DISMISSED_RETRY_METADATA_KEY]: null,
        });
        await this.untrackAgent(input.agentId);
        return { canceled: true };
      });
    } finally {
      this.canceling.delete(key);
    }
  }

  async triggerNow(
    input: { agentId: string; jobId: string },
    paseo: Paseo,
  ): Promise<{ triggered: boolean }> {
    await this.ensureAttached(paseo, { persistent: false });
    this.clearTimer(input.agentId);
    const triggered = await this.executeRetry(input.agentId, input.jobId, paseo, { immediate: true });
    return { triggered };
  }

  async onTurnAfter(
    event: {
      agent: PluginHookAgent;
      outcome: PluginTurnOutcome;
      turnId: string | null;
      recovery?: { occurredAt: number; model: string | null; retryId: string | null };
    },
    paseo: Paseo,
  ): Promise<{ handled: boolean }> {
    await this.ensureAttached(paseo);
    if (this.deps?.isEnabled && !this.deps.isEnabled()) return { handled: false };

    return this.serialize(event.agent.id, async () => {
      const handle = paseo.agents.ref(event.agent.id);
      const snapshot = await refreshForRecovery(handle);
      if (!snapshot || this.disposed) {
        if (snapshot === undefined && !this.disposed) {
          console.warn(
            "[smart-router] recovery snapshot unavailable after settling",
            event.agent.id,
          );
        }
        return { handled: false };
      }

      const sweeping = Boolean(event.recovery);
      const stillCurrent = (agent: ResumeAgent) => {
        if (this.disposed || this.deps?.isEnabled?.() === false) return false;
        if (!event.recovery) return true;
        const current = recentDisconnect(
          agent,
          this.nowMs(),
          "snapshot",
          this.deps?.isStreamGuardSuppressed,
        );
        return (
          !this.deps?.handlingFailure?.(agent.id) &&
          agent.provider === event.agent.provider &&
          current?.recovery.occurredAt === event.recovery.occurredAt &&
          current.recovery.model === event.recovery.model &&
          current.recovery.retryId === event.recovery.retryId &&
          event.outcome.kind === "failed" &&
          current.outcome.error.message === event.outcome.error.message &&
          current.turnId === event.turnId
        );
      };
      if (!stillCurrent(snapshot)) return { handled: false };
      const recordedJob = readAgentErrorRetryState(snapshot.metadata);
      const priorJob = await this.currentJob(paseo, handle, snapshot, true);

      const page = await handle.timeline
        .refetch({ direction: "tail", limit: 1, wholeTurns: true })
        .catch(() => null);
      const entries = Array.isArray(page?.entries) ? page.entries : [];
      const lastUserIndex = entries.findLastIndex((row) => row.item.type === "user_message");
      const lastUser = entries[lastUserIndex];
      // Native system-error rows have no turn ID. The preceding tool can be the
      // only row identifying the interrupted turn.
      const latestTurn = entries.findLast((row) => row.turnId)?.turnId;
      const effectiveTurnId = event.turnId ?? latestTurn ?? snapshot.lastSettledTurnId ?? null;
      if (
        isDisconnectSuppressedByStreamGuard(
          snapshot,
          effectiveTurnId,
          event.recovery?.occurredAt ?? this.nowMs(),
          this.deps?.isStreamGuardSuppressed,
        )
      ) {
        return { handled: false };
      }
      const differentTail = latestTurn && latestTurn !== effectiveTurnId && !isCompactionTurn(entries, latestTurn);
      const retryId = event.recovery?.retryId;
      if (
        retryId &&
        (!priorJob ||
          lastUser?.item.type !== "user_message" ||
          (lastUser.item.clientMessageId !== retryId && lastUser.item.messageId !== retryId))
      )
        return { handled: false };

      const { errorMessages, noticeMessages, closingAssistantText, hasAssistantText, hasToolResults } =
        extractTurnDetails(entries, effectiveTurnId, event.outcome.kind === "failed");
      const nowMs = this.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      const compactionTurn = isCompactionTurn(entries, effectiveTurnId);

      const classified = classifyErrorForRetry({
        outcome: event.outcome,
        provider: snapshot.provider,
        model: agentModel(snapshot),
        errorMessages,
        noticeMessages,
        closingAssistantText,
        hasAssistantText,
        hasToolResults,
        isCompactionTurn: compactionTurn,
        nowMs,
      });

      const transport = classified.category === "transport_disconnect";
      const reported = parseLastErrorMetadata(snapshot.metadata?.[LAST_ERROR_METADATA_KEY]);
      const failedAt =
        event.recovery?.occurredAt ??
        (snapshot.attentionReason === "error" ? timeMs(snapshot.attentionTimestamp) : 0);
      if (sweeping && !transport) return { handled: false };
      if (transport) {
        if (
          (differentTail && entries.some(row => row.turnId === effectiveTurnId)) ||
          (sweeping &&
            entries.some(
              (row) =>
                (row.provider && row.provider !== snapshot.provider) ||
                (row.item.type === "user_message" && !isCompactionUserMessage(row.item) && timeMs(row.timestamp) >= failedAt),
            )) ||
          (failedAt &&
            (timeMs(snapshot.lastUserMessageAt) > failedAt ||
              timeMs(snapshot.metadata?.[ERROR_ACK_AT_METADATA_KEY]) >= failedAt ||
              timeMs(snapshot.metadata?.[HANDLED_DISCONNECT_AT_METADATA_KEY]) >= failedAt)) ||
          (reported?.retrySummary &&
            ((effectiveTurnId && reported.turnId === effectiveTurnId) ||
              (failedAt && timeMs(reported.occurredAt) >= failedAt)))
        )
          return { handled: true };
        if (isEnded(snapshot) && !snapshot.archivedAt) {
          console.warn(
            "[smart-router] disconnect has no resumable session after settling",
            snapshot.id,
          );
          return { handled: false };
        }
      }

      const dismissal = dismissedRetry(snapshot);
      const rowTime = effectiveTurnId
        ? entries.reduce(
            (last, row) =>
              row.turnId === effectiveTurnId ? Math.max(last, timeMs(row.timestamp)) : last,
            0,
          )
        : 0;
      const fromDismissedConfig =
        dismissal &&
        (!dismissal.provider || dismissal.provider === snapshot.provider) &&
        (dismissal.model === undefined || dismissal.model === agentModel(snapshot));
      const dismissedTurn =
        Boolean(fromDismissedConfig) &&
        Boolean(dismissal?.turnId && effectiveTurnId) &&
        effectiveTurnId === dismissal!.turnId &&
        (!rowTime || rowTime <= dismissal!.at) &&
        !(
          dismissal!.stoppedAt &&
          lastUser?.turnId === effectiveTurnId &&
          timeMs(lastUser.timestamp) > dismissal!.stoppedAt
        );

      if (!classified.retryable && classified.ignore) {
        if (compactionTurn) {
          if (priorJob && priorJob.status === "waiting" && !this.timers.has(snapshot.id)) {
            this.armTimer(snapshot.id, priorJob.jobId, priorJob.dueAt, paseo);
          }
          return { handled: Boolean(priorJob) };
        }
        if (priorJob) {
          await this.retire(handle, snapshot, priorJob, { acknowledgeError: true });
        }
        return { handled: false };
      }

      const completed = event.outcome.kind === "completed";
      if (
        completed &&
        effectiveTurnId &&
        reported?.turnId === effectiveTurnId &&
        (reported.retrySummary || reported.failureKind === "rate_limit")
      ) {
        return { handled: true };
      }

      if (
        isEnded(snapshot) ||
        snapshot.provider !== event.agent.provider ||
        (snapshot.activeTurn && snapshot.activeTurn.turnId !== effectiveTurnId) ||
        dismissedTurn ||
        (priorJob &&
          effectiveTurnId !== priorJob.stopTurnId &&
          rowTime &&
          rowTime < timeMs(priorJob.stoppedAt))
      ) {
        return { handled: classified.retryable };
      }

      const position = stopTurnPosition(entries, effectiveTurnId, snapshot);
      if (position === "superseded") return { handled: true };
      const otherTurn = position === "unlocated" || Boolean(transport && differentTail);

      if (
        (recordedJob &&
          !priorJob &&
          effectiveTurnId === recordedJob.stopTurnId &&
          snapshot.provider === recordedJob.provider &&
          agentModel(snapshot) === recordedJob.model &&
          (!rowTime || rowTime <= timeMs(recordedJob.stoppedAt))) ||
        (priorJob && effectiveTurnId && effectiveTurnId === priorJob.stopTurnId)
      ) {
        return { handled: true };
      }

      const notifyDirectly = sweeping || event.outcome.kind !== "failed";
      const sameStop =
        priorJob !== null &&
        priorJob.lastSentAt !== null &&
        (nowMs - timeMs(priorJob.lastSentAt) < ERROR_RETRY_SAME_STOP_MS ||
          (lastUser?.item.type === "user_message" &&
            [lastUser.item.clientMessageId, lastUser.item.messageId].includes(
              buildErrorRetryMessageId(priorJob.jobId, priorJob.attempts),
            )));
      const attempts = sameStop ? priorJob.attempts : 0;
      const priorHistory = sameStop && priorJob ? priorJob.history : [];
      const history = appendHistory(priorHistory, attempts, nowIso, classified.message);

      if (classified.retryable || classified.isRateLimit) {
        const block = await inspectStopTurnSafety({
          handle, stopTurnId: effectiveTurnId, initialPage: page,
          closingWarning: completed ? closingAssistantText : undefined,
        });
        if (otherTurn && (!block.blocked || block.cause === "tool")) return { handled: true };
        if (block.blocked) {
          if (sweeping) {
            const fresh = await refreshForRecovery(handle);
            if (!fresh || !stillCurrent(fresh)) return { handled: false };
          }
          if (priorJob) await this.retire(handle, snapshot, priorJob, { acknowledgeError: false });
          await reportBlockedStop({
            reporter: this.reporter, paseo, snapshot, block, turnId: effectiveTurnId,
            error: classified.message, attempts, maxAttempts: ERROR_RETRY_MAX_ATTEMPTS,
            nowMs: () => this.nowMs(), notifyDirectly, rules: this.deps?.getConfig?.().botHandoff.botRules,
            enabled: () => !this.disposed && this.deps?.isEnabled?.() !== false,
          });
          return { handled: true };
        }
      }
      if (otherTurn && completed) return { handled: true };
      if (!(await isEligibleForErrorRetry(paseo, snapshot, sweeping))) {
        if (priorJob) await this.retire(handle, snapshot, priorJob, { acknowledgeError: true });
        return { handled: false };
      }

      if (!classified.retryable) {
        if (priorJob) await this.retire(handle, snapshot, priorJob, { acknowledgeError: false });
        if (classified.category === "low_disk") {
          const freeBytes = await this.diskFreeBytes(snapshot.cwd);
          const summary: ErrorRetrySummary = {
            disposition: "low_disk",
            category: "low_disk",
            attempts,
            maxAttempts: ERROR_RETRY_MAX_ATTEMPTS,
            diskFreeBytes: freeBytes,
            history,
          };
          await this.reporter.reportFailure(
            event.agent,
            effectiveTurnId,
            classified.message,
            paseo,
            {
              failureKind: "error",
              retrySummary: summary,
              notifyDirectly,
            },
          );
          return { handled: true };
        }
        if (classified.isRateLimit) {
          await this.reporter.reportFailure(
            event.agent,
            effectiveTurnId,
            classified.message,
            paseo,
            {
              failureKind: "rate_limit",
              notifyDirectly,
            },
          );
          return { handled: true };
        }
        if (completed || classified.category === "non_retryable" || attempts > 0) {
          const summary: ErrorRetrySummary = {
            disposition: "non_retryable",
            category: classified.category,
            attempts,
            maxAttempts: ERROR_RETRY_MAX_ATTEMPTS,
            history,
          };
          await this.reporter.reportFailure(
            event.agent,
            effectiveTurnId,
            classified.message,
            paseo,
            {
              failureKind: "error",
              retrySummary: summary,
              notifyDirectly,
            },
          );
          return { handled: true };
        }
        return { handled: false };
      }

      if (this.deps?.getConfig?.().providerControls[snapshot.provider]?.paused) {
        if (priorJob && await this.retire(handle, snapshot, priorJob, { acknowledgeError: false })) {
          await reportRecoveryRejection(this.reporter, paseo, snapshot, priorJob, "Retry blocked by provider policy.");
          return { handled: true };
        }
        return { handled: false };
      }
      if (this.deps?.cooldownStore) {
        const activeCooldowns = await this.deps.cooldownStore.listActive(nowMs).catch(() => []);
        if (activeCooldowns.some((c) => appliesToModel(c, snapshot.provider, agentModel(snapshot)))) {
          if (priorJob && await this.retire(handle, snapshot, priorJob, { acknowledgeError: false })) {
            await reportRecoveryRejection(this.reporter, paseo, snapshot, priorJob, "Retry blocked by an active provider cooldown.");
            return { handled: true };
          }
          return { handled: false };
        }
      }

      const freeBytes = await this.diskFreeBytes(snapshot.cwd);
      if (freeBytes !== null && freeBytes < this.lowDiskThreshold()) {
        if (priorJob) await this.retire(handle, snapshot, priorJob, { acknowledgeError: false });
        const summary: ErrorRetrySummary = {
          disposition: "low_disk",
          category: "low_disk",
          attempts,
          maxAttempts: ERROR_RETRY_MAX_ATTEMPTS,
          diskFreeBytes: freeBytes,
          history,
        };
        await this.reporter.reportFailure(event.agent, effectiveTurnId, classified.message, paseo, {
          failureKind: "error",
          retrySummary: summary,
          notifyDirectly,
        });
        return { handled: true };
      }

      if (attempts >= ERROR_RETRY_MAX_ATTEMPTS) {
        if (priorJob) await this.retire(handle, snapshot, priorJob, { acknowledgeError: false });
        const summary: ErrorRetrySummary = {
          disposition: "exhausted",
          category: classified.category,
          attempts,
          maxAttempts: ERROR_RETRY_MAX_ATTEMPTS,
          ...(freeBytes !== null && freeBytes < ERROR_RETRY_WARN_DISK_BYTES
            ? { diskFreeBytes: freeBytes }
            : {}),
          history,
        };
        await this.reporter.reportFailure(event.agent, effectiveTurnId, classified.message, paseo, {
          failureKind: "error",
          retrySummary: summary,
          notifyDirectly,
        });
        return { handled: true };
      }

      if (transport) {
        const fresh = await refreshForRecovery(handle);
        if (
          !fresh ||
          !stillCurrent(fresh) ||
          isEnded(fresh) ||
          fresh.provider !== snapshot.provider ||
          agentModel(fresh) !== agentModel(snapshot) ||
          fresh.lastUserMessageAt !== snapshot.lastUserMessageAt ||
          (fresh.activeTurn && fresh.activeTurn.turnId !== effectiveTurnId) ||
          !(await isEligibleForErrorRetry(paseo, fresh, sweeping))
        )
          return { handled: false };
      }

      const dueAtMs = computeErrorRetryDueAtMs({
        attempts,
        agentId: snapshot.id,
        nowMs,
        backoffMs: this.deps?.backoffMs,
        jitterMaxMs: this.deps?.jitterMaxMs,
      });

      const nextState: ErrorRetryState = {
        ...(effectiveTurnId ? { stopTurnId: effectiveTurnId } : {}),
        runtimeModel: snapshot.runtimeInfo?.model ?? null,
        jobId: sameStop && priorJob ? priorJob.jobId : randomUUID().slice(0, 12),
        provider: snapshot.provider,
        model: agentModel(snapshot),
        category: classified.category,
        reasonMessage: classified.message,
        stoppedAt: sameStop && priorJob ? priorJob.stoppedAt : nowIso,
        dueAt: new Date(dueAtMs).toISOString(),
        baseline: snapshot.lastUserMessageAt ?? nowIso,
        attempts,
        maxAttempts: ERROR_RETRY_MAX_ATTEMPTS,
        lastSentAt: sameStop && priorJob ? priorJob.lastSentAt : null,
        status: "waiting",
        statusNote: `${formatErrorRetryCategoryLabel(classified.category)}，等待第 ${attempts + 1}/${ERROR_RETRY_MAX_ATTEMPTS} 次自动重试`,
        history,
      };

      await handle.setMetadata({
        [ERROR_RETRY_METADATA_KEY]: nextState as unknown as JsonValue,
        ...(transport ? { [HANDLED_DISCONNECT_AT_METADATA_KEY]: nowIso } : {}),
        [LEGACY_ERROR_RETRY_METADATA_KEY]: null,
        [LAST_ERROR_METADATA_KEY]: null,
      });
      await this.track(snapshot, nextState, paseo);
      return { handled: true };
    });
  }

  private async executeRetry(
    agentId: string,
    jobId: string,
    paseo: Paseo,
    options?: { immediate?: boolean },
  ): Promise<boolean> {
    return this.serialize(agentId, async () => {
      const stopped = () =>
        this.disposed ||
        this.canceling.has(`${agentId}/${jobId}`) ||
        this.deps?.isEnabled?.() === false;
      if (stopped()) return false;
      const handle = paseo.agents.ref(agentId);
      // The one-shot dispatch timer has fired. A missed ready event must not
      // strand this job. After the window only an observed recovery can wake it.
      const waitForProvider = () => {
        const job = this.tracked.get(agentId)?.state;
        if (stopped() || job?.jobId !== jobId || job.status !== "waiting") return;
        this.clearTimer(agentId);
        const now = this.nowMs();
        const due = timeMs(job.dueAt);
        if (now - due >= DISCONNECT_WINDOW_MS) return;
        this.armTimer(agentId, jobId, new Date(Math.max(due, now + 1_000)).toISOString(), paseo);
      };
      const snapshot = await refreshForRecovery(handle);
      if (stopped()) return false;
      if (snapshot === undefined) {
        waitForProvider();
        return false;
      }
      if (!snapshot) {
        await this.untrackAgent(agentId);
        return false;
      }
      const job = await this.currentJob(paseo, handle, snapshot);
      if (!job || job.jobId !== jobId || job.status !== "waiting") return false;
      if (
        snapshot.activeTurn ||
        snapshot.status === "running" ||
        snapshot.status === "initializing"
      ) {
        return false;
      }

      const nowMs = this.nowMs();
      if (!options?.immediate && timeMs(job.dueAt) > nowMs + 50) {
        this.armTimer(agentId, job.jobId, job.dueAt, paseo);
        return false;
      }

      const noCreditsBurn = hasNoCreditsBurnOptOut(
        (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
        (snapshot as { labels?: Readonly<Record<string, string>> | null }).labels ?? null,
      );

      const checkRetryPolicy = async (providerId: string): Promise<
        { blocked: string } | "allowed" | { report: NormalizedUsageReport; usingCreditsBurn: boolean }
      > => {
        if (noCreditsBurn) {
          const check = await verifyStrictSlotAdmission(
            snapshot, { provider: providerId, model: agentModel(snapshot) }, this.deps, { refresh: paseo },
          );
          if (!check.admitted || !check.report) return { blocked: check.reason };
          return { report: check.report, usingCreditsBurn: check.usingCreditsBurn };
        }
        const checkNowMs = this.nowMs();
        const retryConfig = this.deps?.getConfig?.();
        if (retryConfig?.providerControls[providerId]?.paused) return { blocked: "Provider paused before retry." };
        const disabledFamilies = retryConfig?.cluster.disabledFamilies ?? [];
        if (this.deps?.usageCache) {
          const retryCreditsProviders = retryConfig
            ? Object.entries(retryConfig.providerControls)
                .filter(([, ctrl]) => ctrl?.allowCreditsBurn === true || ctrl?.creditsKind === "expiring_free")
                .map(([id]) => id)
            : [];
          await this.deps.usageCache
            .refreshDefaultHomeApiKeys({ creditsProviders: retryCreditsProviders })
            .catch(() => {});
        }
        const providerMeta = this.deps?.usageCache
          ? await this.deps.usageCache.getProviderMeta().catch(() => [])
          : [];
        const metaUnavailable = this.deps?.usageCache?.peekProviderMetaUnavailable() ?? false;
        const family = resolveKnownFamilyOrFailClosed(providerId, providerMeta, metaUnavailable);
        if (disabledFamilies.length > 0 && (family === null || isFamilyDisabled(family, disabledFamilies))) {
          return { blocked: "Provider family disabled or unverifiable." };
        }
        // Guard against conflicting duplicate reports (any family), unauthorized metered API retries,
        // AND Codex free/credits spillover before auto-retrying so transient retries cannot spend
        // metered API money or burn protected credits above subscription cutoff (#1, #4, #7).
        if (this.deps?.usageCache && retryConfig) {
          const targetMeta = providerMeta.find((m) => m.id === providerId);
          if (targetMeta?.authStatus === "unauthenticated") return { blocked: "Provider is signed out." };
          const isRealMetered =
            targetMeta?.hasApiKeyEnv === true || targetMeta?.billingMode === "metered";
          if (isRealMetered) {
            if (retryConfig.policy.exhaustionBehavior !== "allow_fallback_tier") {
              return { blocked: "Metered retry is disabled." };
            }
            const provenance = parseRouteProvenance(
              snapshot.metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY],
            );
            if (provenance && provenance.tier !== "fallback") {
              return { blocked: "Route does not authorize metered fallback." };
            }
            const [knownProtected, knownCredits] = await Promise.all([
              this.deps.usageCache.getKnownProtectedProviders().catch(() => new Set<string>()),
              this.deps.usageCache.getKnownCreditsProviders().catch(() => new Set<string>()),
            ]);
            if (knownProtected.has(providerId) || knownCredits.has(providerId)) {
              return { blocked: "Protected subscription cannot retry on a metered slot." };
            }
          }
          let reports = this.deps.usageCache.peekReports();
          const initialMatching = reports.filter(r => matchesUsage(r, providerId, agentModel(snapshot)));
          if (hasConflictingUsageReports(initialMatching)) return { blocked: "Conflicting provider usage readings." };

          const retryAcctKey = this.deps.usageCache.getStableAccountKey(
            providerId,
            agentModel(snapshot),
          );
          const retryRevoked = this.deps.usageCache.peekRevokedCreditsBurnProviders();

          if (family === "codex" && !isRealMetered) {
            const allowBurnPre = canBurnCreditsForSession(
              retryConfig.providerControls[providerId],
              false,
              {
                nowMs: checkNowMs,
                accountKey: retryAcctKey,
                providerId,
                revokedProviders: retryRevoked,
              },
            );
            const hasReport = initialMatching.length > 0;
            const observedStalePre =
              allowBurnPre && initialMatching.some((r) => isReportObservedAtStale(r, checkNowMs, 60_000));
            if (!hasReport || this.deps.usageCache.isStale() || observedStalePre) {
              reports = await this.deps.usageCache
                .refreshUsage(paseo, { forceRefresh: allowBurnPre })
                .catch(() => reports);
            }
            const retrySnap = this.deps.usageCache.peekUsageSnapshot();
            reports = retrySnap.reports;
            const [knownProtected, knownCredits] = await Promise.all([
              this.deps.usageCache.getKnownProtectedProviders().catch(() => new Set<string>()),
              this.deps.usageCache.getKnownCreditsProviders().catch(() => new Set<string>()),
            ]);
            const matching = reports.filter((r) => r.sourceId === providerId);
            if (hasConflictingUsageReports(matching)) return { blocked: "Conflicting subscription usage readings." };
            if (
              retryConfig.policy.excludeFreePlans !== false &&
              (knownProtected.has(providerId) ||
                matching.some((r) => isProtectedPaidCreditsReport(r)))
            ) {
              return { blocked: "Protected account excluded by billing policy." };
            }
            const postRefreshNowMs = this.nowMs();
            const postRefreshAcctKey = this.deps.usageCache.getStableAccountKey(
              providerId,
              agentModel(snapshot),
            );
            const allowBurn = canBurnCreditsForSession(
              retryConfig.providerControls[providerId],
              false,
              {
                nowMs: postRefreshNowMs,
                accountKey: postRefreshAcctKey,
                providerId,
                revokedProviders: this.deps.usageCache.peekRevokedCreditsBurnProviders(),
              },
            );
            const hasCredits =
              knownCredits.has(providerId) ||
              matching.some(
                (r) =>
                  hasPaidSubscriptionCredits(r) ||
                  r.balances.some((b) => b.id.toLowerCase().includes("credit")),
              );
            if (
              hasCredits ||
              allowBurn ||
              retryConfig.providerControls[providerId]?.allowCreditsBurn === true
            ) {
              const readiness = evaluateUsageReadiness({
                provider: providerId,
                model: (snapshot as { model?: string | null }).model ?? null,
                reports,
                nowMs: postRefreshNowMs,
                providerMeta,
                weeklyCutoffPct: retryConfig.policy.weeklyCutoffPct,
                sessionCutoffPct: retryConfig.policy.sessionCutoffPct,
                excludeFreePlans: retryConfig.policy.excludeFreePlans,
                allowCreditsBurn: allowBurn,
                knownProtectedProviders: knownProtected,
                knownCreditsProviders: knownCredits,
                snapshotFetchedAtMs: retrySnap.fetchedAtMs > 0 ? retrySnap.fetchedAtMs : null,
                creditsBurnFreshTtlMs: 60_000,
              });
              if (readiness.status !== "ready" || !matching[0]) return { blocked: "Credits or subscription capacity could not be confirmed." };
              return { report: matching[0], usingCreditsBurn: readiness.usingCreditsBurn === true };
            }
          }
        }
        return "allowed";
      };

      const dispatchable = async (expected: ErrorRetryState, strict = true) => {
        const live = await refreshForRecovery(handle);
        if (stopped()) return false;
        if (live === undefined && expected.status === "waiting") waitForProvider();
        if (!live || live.activeTurn || live.status === "running" || live.status === "initializing") return false;
        const current = readAgentErrorRetryState(live.metadata);
        if (current?.jobId !== jobId || current.status !== expected.status ||
            current.attempts !== expected.attempts) return false;
        if (await obsoleteRetryJob(handle, live, current) || !(await isEligibleForErrorRetry(paseo, live))) {
          if (!stopped()) await this.retire(handle, live, current, { acknowledgeError: false });
          return false;
        }
        if (!strict && hasNoCreditsBurnOptOut(live.metadata, live.labels)) {
          if (!stopped() && await this.retire(handle, live, expected, { acknowledgeError: false }) && !stopped()) {
            await reportRecoveryRejection(this.reporter, paseo, live, job, "Credits authorization changed before retry.");
          }
          return false;
        }
        return !stopped();
      };
      const rejectPolicy = async (expected: ErrorRetryState, reason: string) => {
        if (!(await dispatchable(expected))) return;
        if (await this.retire(handle, snapshot, expected, { acknowledgeError: false }) && !stopped()) {
          await reportRecoveryRejection(this.reporter, paseo, snapshot, job, reason);
        }
      };
      const initialPolicy = await checkRetryPolicy(snapshot.provider);
      if (stopped()) return false;
      if (initialPolicy !== "allowed" && "blocked" in initialPolicy) {
        await rejectPolicy(job, initialPolicy.blocked);
        return false;
      }
      if (this.deps?.cooldownStore) {
        const activeCooldowns = await this.deps.cooldownStore.listActive(nowMs).catch(() => []);
        if (stopped()) return false;
        if (activeCooldowns.some((c) => appliesToModel(c, snapshot.provider, agentModel(snapshot)))) {
          await rejectPolicy(job, "Retry blocked by an active provider cooldown.");
          return false;
        }
      }

      const freeBytes = await this.diskFreeBytes(snapshot.cwd);
      if (stopped()) return false;
      if (freeBytes !== null && freeBytes < this.lowDiskThreshold()) {
        if (!(await this.retire(handle, snapshot, job, { acknowledgeError: false })) || stopped()) return false;
        const summary: ErrorRetrySummary = {
          disposition: "low_disk",
          category: "low_disk",
          attempts: job.attempts,
          maxAttempts: job.maxAttempts,
          diskFreeBytes: freeBytes,
          history: job.history,
        };
        await this.reporter.reportFailure(
          {
            id: snapshot.id,
            workspaceId: snapshot.workspaceId,
            title: snapshot.title,
            cwd: snapshot.cwd,
            archivedAt: snapshot.archivedAt,
            labels: snapshot.labels,
            metadata: (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
          },
          job.stopTurnId ?? null,
          job.reasonMessage,
          paseo,
          { failureKind: "error", retrySummary: summary, notifyDirectly: true },
        );
        return false;
      }

      const policyCheck = await checkRetryPolicy(snapshot.provider);
      if (stopped()) return false;
      if (policyCheck !== "allowed" && "blocked" in policyCheck) {
        await rejectPolicy(job, policyCheck.blocked);
        return false;
      }
      if (!(await dispatchable(job, noCreditsBurn))) return false;
      const sendNowMs = this.nowMs();
      const nextAttempts = job.attempts + 1;
      const nowIso = new Date(sendNowMs).toISOString();
      const retryingState: ErrorRetryState = {
        ...job,
        attempts: nextAttempts,
        lastSentAt: nowIso,
        status: "retrying",
        statusNote: `正在发起第 ${nextAttempts}/${job.maxAttempts} 次自动重试（防重续跑）`,
      };
      await handle.setMetadata({
        [ERROR_RETRY_METADATA_KEY]: retryingState as unknown as JsonValue,
      });
      if (stopped()) return false;
      await this.track(snapshot, retryingState, paseo);
      if (stopped()) return false;

      // Re-verify live cache, credits authorization, and cooldowns AFTER async metadata writes
      // right before invoking `handle.send()` so concurrent invalidations or cutoff crossings block cleanly.
      const finalSendNowMs = this.nowMs();
      if (
        this.deps?.cooldownStore
          ?.peekActive(finalSendNowMs)
          .some((c) => appliesToModel(c, snapshot.provider, agentModel(snapshot)))
      ) {
        await rejectPolicy(retryingState, "Retry blocked by an active provider cooldown.");
        return false;
      }
      const finalPolicyCheck = await checkRetryPolicy(snapshot.provider);
      if (stopped()) return false;
      if (finalPolicyCheck !== "allowed" && "blocked" in finalPolicyCheck) {
        await rejectPolicy(retryingState, finalPolicyCheck.blocked);
        return false;
      }

      if (!(await dispatchable(retryingState, noCreditsBurn))) return false;
      try {
        const config = this.deps?.getConfig?.();
        if (config && finalPolicyCheck !== "allowed") {
          await applyRecoveryFastTier({
            handle,
            agent: snapshot,
            config,
            cache: this.deps?.usageCache,
            noCreditsBurn,
            accountKey: this.deps?.usageCache?.getStableAccountKey(
              snapshot.provider,
              agentModel(snapshot),
            ),
            nowMs: this.nowMs(),
            ...finalPolicyCheck,
          });
        }
        if (stopped()) return false;
        const finalStrict = await verifyStrictSlotAdmission(
          snapshot, { provider: snapshot.provider, model: agentModel(snapshot) }, this.deps,
          { handle, required: noCreditsBurn },
        );
        if (stopped() || !(await dispatchable(retryingState, finalStrict.strict)) || stopped()) return false;
        if (!finalStrict.admitted || finalStrict.stillAdmitted?.() === false) {
          await rejectPolicy(retryingState, "Retry no longer meets subscription admission requirements.");
          return false;
        }
        const sendCheckNowMs = this.nowMs();
        const sendCheckCfg = this.deps?.getConfig?.();
        if (sendCheckCfg?.providerControls[snapshot.provider]?.paused ||
            this.deps?.cooldownStore?.peekActive(sendCheckNowMs).some((c) =>
              appliesToModel(c, snapshot.provider, agentModel(snapshot)))) {
          await rejectPolicy(retryingState, "Provider paused or entered cooldown before retry.");
          return false;
        }
        const sendAcctKey =
          this.deps?.usageCache?.getStableAccountKey(snapshot.provider, agentModel(snapshot)) ??
          null;
        if (!finalStrict.strict && finalPolicyCheck !== "allowed" && finalPolicyCheck.usingCreditsBurn) {
          const sendSnap = this.deps?.usageCache?.peekUsageSnapshot();
          const sendMatching =
            sendSnap?.reports.filter((r) => matchesUsage(r, snapshot.provider, agentModel(snapshot))) ?? [];
          const sendReport = sendMatching.length === 1 ? sendMatching[0] : undefined;
          const sendCredits = sendReport ? getCodexCreditsRemaining(sendReport) : null;
          const stillAllowedBurn = canBurnCreditsForSession(
            sendCheckCfg?.providerControls[snapshot.provider],
            false,
            {
              nowMs: sendCheckNowMs,
              accountKey: sendAcctKey,
              providerId: snapshot.provider,
              revokedProviders: this.deps?.usageCache?.peekRevokedCreditsBurnProviders(),
            },
          );
          const stillFresh =
            sendReport !== undefined &&
            isCreditsBurnReportFresh({
              report: sendReport,
              nowMs: sendCheckNowMs,
              snapshotFetchedAtMs:
                sendSnap && sendSnap.fetchedAtMs > 0 ? sendSnap.fetchedAtMs : null,
              freshTtlMs: 60_000,
            });
          if (!stillAllowedBurn || !stillFresh || sendCredits === null || sendCredits <= 0) {
            await rejectPolicy(retryingState, "Credits authorization or balance expired before retry.");
            return false;
          }
        }
        if (stopped()) return false;
        await handle.send(selectRetryPrompt(job.category), {
          messageId: buildErrorRetryMessageId(job.jobId, nextAttempts),
          activeTurnBehavior: "queue",
        });
        return true;
      } catch (error) {
        if (stopped()) return false;
        const errMsg = error instanceof Error ? error.message : "自动重试发送失败";
        const nextHistory = appendHistory(job.history, nextAttempts, nowIso, errMsg);
        if (nextAttempts >= job.maxAttempts) {
          await this.retire(handle, snapshot, retryingState, { acknowledgeError: false });
          const summary: ErrorRetrySummary = {
            disposition: "exhausted",
            category: job.category,
            attempts: nextAttempts,
            maxAttempts: job.maxAttempts,
            ...(freeBytes !== null && freeBytes < ERROR_RETRY_WARN_DISK_BYTES
              ? { diskFreeBytes: freeBytes }
              : {}),
            history: nextHistory,
          };
          await this.reporter.reportFailure(
            {
              id: snapshot.id,
              workspaceId: snapshot.workspaceId,
              title: snapshot.title,
              cwd: snapshot.cwd,
              archivedAt: snapshot.archivedAt,
              labels: snapshot.labels,
              metadata: (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
            },
            job.stopTurnId ?? null,
            errMsg,
            paseo,
            { failureKind: "error", retrySummary: summary, notifyDirectly: true },
          );
          return false;
        }

        const retryDueMs = computeErrorRetryDueAtMs({
          attempts: nextAttempts,
          agentId: snapshot.id,
          nowMs: this.nowMs(),
          backoffMs: this.deps?.backoffMs,
          jitterMaxMs: this.deps?.jitterMaxMs,
        });
        const rescheduled: ErrorRetryState = {
          ...retryingState,
          status: "waiting",
          dueAt: new Date(retryDueMs).toISOString(),
          statusNote: `第 ${nextAttempts} 次发送失败，准备第 ${nextAttempts + 1}/${job.maxAttempts} 次自动重试`,
          history: nextHistory,
        };
        await handle.setMetadata({
          [ERROR_RETRY_METADATA_KEY]: rescheduled as unknown as JsonValue,
        });
        await this.track(snapshot, rescheduled, paseo);
        return false;
      }
    });
  }
}
