import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, statfs, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { PluginHandlerContext, PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import {
  ERROR_ACK_AT_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  parseLastErrorMetadata,
} from "../shared/ask-card";
import { isCompactionTurn } from "../shared/compaction";
import {
  formatUsageSummaryLines,
  type NormalizedUsageReport,
} from "../shared/auto-resume";
import {
  ERROR_RETRY_GRACE_MS,
  ERROR_RETRY_LOW_DISK_BYTES,
  ERROR_RETRY_MAX_ATTEMPTS,
  ERROR_RETRY_METADATA_KEY,
  ERROR_RETRY_SAME_STOP_MS,
  ERROR_RETRY_WARN_DISK_BYTES,
  buildErrorRetryMessageId,
  checkErrorRetryEligibility,
  classifyErrorForRetry,
  computeErrorRetryDueAtMs,
  detectUnsettledHighRiskTool,
  formatDiskBytes,
  formatErrorRetryCategoryLabel,
  parseErrorRetryState,
  parseErrorRetrySummary,
  selectRetryPrompt,
  type ErrorRetryAttemptRecord,
  type ErrorRetrySnapshot,
  type ErrorRetryState,
  type ErrorRetrySummary,
  type TimelineToolRowLike,
  type TrackedErrorRetryEntry,
} from "../shared/error-retry";
import {
  classifyBusinessProject,
  extractBotId,
  extractScheduleId,
  isHiddenHelperAgent,
} from "../shared/project-classifier";
import { HISTORY_METADATA_KEY } from "../shared/types";
import { DEFAULT_ASK_INBOX_CONFIG, type AskInboxConfig } from "../shared/settings";
import { deliverPromptToOwningBot } from "./bot-handoff";
import type { AskNotifier } from "./notifier";
import {
  agentModel,
  hasManualUserTakeover,
  isEnded,
  isSameWorkspaceChild,
  timeMs,
  type AgentHandle,
  type ResumeAgent,
} from "./resume-lifecycle";
import { probeLiveUsage } from "./usage-probe";

type Paseo = PluginHandlerContext["paseo"];

const DISMISSED_RETRY_KEY = "ask-inbox.dismissedErrorRetry";
const MAX_HISTORY_ENTRIES = 6;

function resolvePaseoHome(): string {
  return process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
}

function resolveIndexPath(): string {
  return join(resolvePaseoHome(), "plugin-data", "paseo-ask-inbox", "error-retry-index.json");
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
  const value = agent.metadata?.[DISMISSED_RETRY_KEY];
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

function extractTurnDetails(entries: readonly unknown[], turnId: string | null): {
  errorMessages: string[];
  noticeMessages: string[];
  hasAssistantText: boolean;
  hasToolResults: boolean;
} {
  const errorMessages: string[] = [];
  const noticeMessages: string[] = [];
  let hasAssistantText = false;
  let hasToolResults = false;

  for (const raw of entries) {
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
      item.text.trim() &&
      !item.text.trim().startsWith("[System Error]")
    ) {
      hasAssistantText = true;
    } else if (item.type === "tool_call") {
      hasToolResults = true;
    }
  }

  return { errorMessages, noticeMessages, hasAssistantText, hasToolResults };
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

async function isEligibleForErrorRetry(paseo: Paseo, agent: ResumeAgent): Promise<boolean> {
  if (isEnded(agent)) return false;
  const isBot = extractBotId({ metadata: agent.metadata, cwd: agent.cwd }) !== null;
  let workspaceBackground = false;
  if (!isBot && agent.workspaceId) {
    const workspace = await paseo.workspaces.ref(agent.workspaceId).refresh().catch(() => null);
    if (!workspace) return false;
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
  return hasManualUserTakeover(handle, agent, job, (attempt) =>
    buildErrorRetryMessageId(job.jobId, attempt),
  );
}

export interface ErrorRetryCoordinatorDeps {
  indexPath?: string;
  now?: () => number;
  backoffMs?: readonly number[];
  jitterMaxMs?: number;
  lowDiskThresholdBytes?: number;
  checkDiskFreeBytes?: (targetPath?: string | null) => Promise<number | null>;
  onStateChanged?: (agentId: string, paseo: Paseo) => void;
}

export class ErrorRetryCoordinator {
  private readonly tracked = new Map<string, TrackedErrorRetryEntry>();
  private readonly listeners = new Set<(snapshot: ErrorRetrySnapshot) => void>();
  private readonly agentLocks = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly indexed = new Set<string>();
  private readonly canceling = new Set<string>();
  private readonly indexPath: string;
  private paseo: Paseo | null = null;
  private loading: Promise<void> | undefined;
  private recovering: Promise<void> | undefined;
  private indexDirty = false;
  private indexWrites: Promise<void> = Promise.resolve();
  private stopWatching: (() => void) | undefined;
  private disposed = false;

  constructor(
    private readonly notifier: AskNotifier,
    private readonly deps?: ErrorRetryCoordinatorDeps,
  ) {
    this.indexPath = deps?.indexPath ?? resolveIndexPath();
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.stopWatching?.();
    this.listeners.clear();
  }

  snapshot(): ErrorRetrySnapshot {
    return { entries: Array.from(this.tracked.values()) };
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
    const result = (this.agentLocks.get(agentId) ?? Promise.resolve()).then(work);
    const tail = result.then(
      () => {},
      () => {},
    );
    this.agentLocks.set(agentId, tail);
    void tail.then(() => {
      if (this.agentLocks.get(agentId) === tail) this.agentLocks.delete(agentId);
    });
    return result;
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
    const dueMs = Date.parse(dueAtIso);
    const delayMs = Number.isFinite(dueMs) ? Math.max(50, dueMs - this.nowMs()) : 50;
    const timer = setTimeout(() => {
      if (this.timers.get(agentId) === timer) this.timers.delete(agentId);
      if (this.disposed) return;
      void this.executeRetry(agentId, jobId, paseo).catch((error) => {
        console.warn("[ask-inbox:error-retry] retry dispatch failed", agentId, error);
      });
    }, delayMs);
    timer.unref?.();
    this.timers.set(agentId, timer);
  }

  private async ensureAttached(paseo: Paseo): Promise<void> {
    this.paseo = paseo;
    this.loading ??= this.loadIndex(paseo).catch((error) => {
      this.loading = undefined;
      throw error;
    });
    await this.loading;
  }

  private async loadIndex(paseo: Paseo): Promise<void> {
    let ids: unknown;
    try {
      ids = JSON.parse(await readFile(this.indexPath, "utf8")).agentIds;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      if (!(error instanceof SyntaxError)) throw error;
      console.warn("[ask-inbox:error-retry] rebuilding invalid index", error);
    }
    for (const id of Array.isArray(ids) ? ids : []) {
      if (typeof id === "string" && id.trim()) this.indexed.add(id.trim());
    }
    for (const id of [...this.indexed]) {
      await this.reconcile(id, paseo);
    }
  }

  private saveIndex(): Promise<void> {
    const write = this.indexWrites
      .catch(() => {})
      .then(async () => {
        await mkdir(dirname(this.indexPath), { recursive: true });
        const tmp = `${this.indexPath}.${randomUUID()}.tmp`;
        try {
          await writeFile(
            tmp,
            JSON.stringify({ agentIds: [...this.indexed].sort() }, null, 2),
            { mode: 0o600 },
          );
          await rename(tmp, this.indexPath);
        } finally {
          await rm(tmp, { force: true });
        }
      });
    this.indexWrites = write.then(
      () => {
        this.indexDirty = false;
      },
      (error) => {
        this.indexDirty = true;
        throw error;
      },
    );
    return this.indexWrites;
  }

  private async setTracked(entry: TrackedErrorRetryEntry, paseo: Paseo): Promise<void> {
    const old = this.tracked.get(entry.agentId);
    if (JSON.stringify(old) !== JSON.stringify(entry)) {
      this.tracked.set(entry.agentId, entry);
      this.emit();
      this.deps?.onStateChanged?.(entry.agentId, paseo);
    }
    if (!this.indexed.has(entry.agentId)) {
      this.indexed.add(entry.agentId);
      await this.saveIndex();
    }
    if (entry.state.status === "waiting") {
      this.armTimer(entry.agentId, entry.state.jobId, entry.state.dueAt, paseo);
    } else {
      this.clearTimer(entry.agentId);
    }
  }

  private async untrackAgent(id: string, paseo?: Paseo): Promise<void> {
    this.clearTimer(id);
    const removed = this.tracked.delete(id);
    if (removed) {
      this.emit();
      if (paseo) this.deps?.onStateChanged?.(id, paseo);
    }
    if (this.indexed.delete(id)) await this.saveIndex();
  }

  private track(agent: ResumeAgent, state: ErrorRetryState, paseo: Paseo): Promise<void> {
    return this.setTracked(
      {
        agentId: agent.id,
        workspaceId: agent.workspaceId ?? null,
        title: (agent.title?.trim() || agent.id.slice(0, 8)).slice(0, 160),
        state,
      },
      paseo,
    );
  }

  private async retire(
    handle: AgentHandle,
    agent: ResumeAgent,
    job: ErrorRetryState,
    paseo: Paseo,
    options: { acknowledgeError: boolean },
  ): Promise<void> {
    const at = new Date(this.nowMs()).toISOString();
    const error = parseLastErrorMetadata(agent.metadata?.[LAST_ERROR_METADATA_KEY]);
    const stopMessage = (message: string) => message.trim().slice(0, 600) === job.reasonMessage;
    const nativeStop =
      agent.attentionReason === "error" && Boolean(agent.lastError) && stopMessage(String(agent.lastError));
    const ownError = error
      ? stopMessage(error.message) && (!job.stopTurnId || !error.turnId || error.turnId === job.stopTurnId)
      : agent.attentionReason !== "error" || !agent.lastError || nativeStop;
    const acknowledgedAt = Math.max(
      timeMs(agent.metadata?.[ERROR_ACK_AT_METADATA_KEY]),
      timeMs(job.stoppedAt),
      timeMs(error?.occurredAt),
      nativeStop ? timeMs(agent.attentionTimestamp) : 0,
    );

    await handle.setMetadata({
      [ERROR_RETRY_METADATA_KEY]: null,
      [DISMISSED_RETRY_KEY]: {
        at,
        stoppedAt: job.stoppedAt,
        turnId: job.stopTurnId ?? null,
        message: job.reasonMessage,
        provider: job.provider,
        model: job.model,
      },
      ...(options.acknowledgeError && ownError
        ? {
            [ERROR_ACK_AT_METADATA_KEY]: new Date(acknowledgedAt || this.nowMs()).toISOString(),
            [LAST_ERROR_METADATA_KEY]: null,
          }
        : {}),
    });
    await this.untrackAgent(agent.id, paseo);
  }

  private async currentJob(paseo: Paseo, handle: AgentHandle, agent: ResumeAgent) {
    const job = parseErrorRetryState(agent.metadata?.[ERROR_RETRY_METADATA_KEY]);
    if (!job) {
      await this.untrackAgent(agent.id, paseo);
      return null;
    }
    if (
      (await obsoleteRetryJob(handle, agent, job)) ||
      !(await isEligibleForErrorRetry(paseo, agent))
    ) {
      await this.retire(handle, agent, job, paseo, { acknowledgeError: true });
      return null;
    }
    if (
      job.status === "retrying" &&
      !agent.activeTurn &&
      agent.status !== "running" &&
      agent.status !== "initializing" &&
      job.lastSentAt &&
      this.nowMs() - timeMs(job.lastSentAt) >= ERROR_RETRY_GRACE_MS
    ) {
      await this.retire(handle, agent, job, paseo, { acknowledgeError: true });
      return null;
    }
    return job;
  }

  private async reconcile(id: string, paseo: Paseo): Promise<void> {
    await this.serialize(id, async () => {
      const handle = paseo.agents.ref(id);
      const agent = (await handle.refresh())?.agent;
      if (!agent) return this.untrackAgent(id, paseo);
      const job = await this.currentJob(paseo, handle, agent);
      if (job) await this.track(agent, job, paseo);
    });
  }

  async recover(paseo: Paseo): Promise<void> {
    await this.ensureAttached(paseo);
    this.recovering ??= this.scan(paseo).catch((error) => {
      this.recovering = undefined;
      throw error;
    });
    await this.recovering;
  }

  private async scan(paseo: Paseo): Promise<void> {
    let cursor: string | undefined;
    do {
      const watch = !cursor && !this.stopWatching && typeof paseo.agents.subscribe === "function";
      const result = await paseo.agents.list({
        includeBackground: true,
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
        ...(watch ? { subscribe: {} } : {}),
      });
      if (watch && result.subscription) {
        const subscription = result.subscription;
        const stop = paseo.agents.subscribe((update) => {
          const id = update.kind === "upsert" ? update.agent.id : update.agentId;
          if (!this.indexed.has(id)) return;
          void this.reconcile(id, paseo).catch((error) =>
            console.warn("[ask-inbox:error-retry] agent refresh failed", id, error),
          );
        });
        this.stopWatching = () => {
          stop();
          void subscription.release().catch(() => {});
        };
        if (this.disposed) {
          this.stopWatching();
          return;
        }
      }
      for (const { agent } of result.entries) {
        if (agent.metadata?.[ERROR_RETRY_METADATA_KEY] || this.indexed.has(agent.id)) {
          await this.reconcile(agent.id, paseo);
        }
      }
      cursor = result.pageInfo.hasMore ? (result.pageInfo.nextCursor ?? undefined) : undefined;
    } while (cursor);
    if (this.indexDirty) await this.saveIndex();
  }

  async cancel(
    input: { agentId: string; jobId: string; replacementAgentId?: string },
    paseo: Paseo,
  ): Promise<{ canceled: boolean }> {
    await this.ensureAttached(paseo);
    const handle = paseo.agents.ref(input.agentId);
    if (input.replacementAgentId) {
      const source = (await handle.refresh())?.agent;
      const target = (await paseo.agents.ref(input.replacementAgentId).refresh())?.agent;
      if (
        !source?.workspaceId ||
        !target ||
        target.id === source.id ||
        target.workspaceId !== source.workspaceId ||
        target.background ||
        target.internal ||
        target.status === "closed" ||
        isEnded(target) ||
        (await isSameWorkspaceChild(paseo, target))
      ) {
        throw new Error("请选择同一工作区中实际接手的会话");
      }
    }
    const key = `${input.agentId}/${input.jobId}`;
    this.canceling.add(key);
    try {
      return await this.serialize(input.agentId, async () => {
        const agent = (await handle.refresh())?.agent;
        const job = parseErrorRetryState(agent?.metadata?.[ERROR_RETRY_METADATA_KEY]);
        if (!agent || job?.jobId !== input.jobId) return { canceled: false };
        await this.retire(handle, agent, job, paseo, { acknowledgeError: true });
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
    await this.ensureAttached(paseo);
    this.clearTimer(input.agentId);
    const dispatched = await this.executeRetry(input.agentId, input.jobId, paseo, { immediate: true });
    return { triggered: dispatched };
  }

  async onTurnBefore(agent: PluginHookAgent, paseo: Paseo): Promise<void> {
    await this.ensureAttached(paseo);
    if (agent.metadata?.[ERROR_RETRY_METADATA_KEY] || this.indexed.has(agent.id)) {
      await this.reconcile(agent.id, paseo);
    }
  }

  async onQuotaTakeover(agent: PluginHookAgent, paseo: Paseo): Promise<void> {
    await this.ensureAttached(paseo);
    if (!agent.metadata?.[ERROR_RETRY_METADATA_KEY] && !this.indexed.has(agent.id)) return;
    await this.serialize(agent.id, async () => {
      const handle = paseo.agents.ref(agent.id);
      const snapshot = (await handle.refresh())?.agent;
      if (!snapshot) return this.untrackAgent(agent.id, paseo);
      const job = parseErrorRetryState(snapshot.metadata?.[ERROR_RETRY_METADATA_KEY]);
      if (!job) return this.untrackAgent(agent.id, paseo);
      await handle.setMetadata({ [ERROR_RETRY_METADATA_KEY]: null });
      await this.untrackAgent(agent.id, paseo);
    });
  }

  async onAgentEnded(event: PluginHookAgent, paseo: Paseo): Promise<void> {
    await this.ensureAttached(paseo);
    if (event.metadata?.[ERROR_RETRY_METADATA_KEY] || this.indexed.has(event.id)) {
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

  async onTurnAfter(
    event: { agent: PluginHookAgent; outcome: PluginTurnOutcome; turnId: string | null },
    paseo: Paseo,
  ): Promise<{ handled: boolean }> {
    await this.ensureAttached(paseo);

    return this.serialize(event.agent.id, async () => {
      const handle = paseo.agents.ref(event.agent.id);
      const snapshot = (await handle.refresh())?.agent;
      if (!snapshot) return { handled: false };

      const recordedJob = parseErrorRetryState(snapshot.metadata?.[ERROR_RETRY_METADATA_KEY]);
      const priorJob = await this.currentJob(paseo, handle, snapshot);

      const page = await handle.timeline
        .refetch({ direction: "tail", limit: 1, wholeTurns: true })
        .catch(() => null);
      const entries = Array.isArray(page?.entries) ? page.entries : [];
      const lastUserIndex = entries.findLastIndex((row) => row.item.type === "user_message");
      const lastUser = entries[lastUserIndex];
      const effectiveTurnId = event.turnId ?? lastUser?.turnId ?? null;

      const { errorMessages, noticeMessages, hasAssistantText, hasToolResults } = extractTurnDetails(
        entries,
        effectiveTurnId,
      );
      const nowMs = this.nowMs();
      const nowIso = new Date(nowMs).toISOString();

      const compactionTurn = isCompactionTurn(entries, effectiveTurnId);

      const classified = classifyErrorForRetry({
        outcome: event.outcome,
        provider: snapshot.provider,
        errorMessages,
        noticeMessages,
        hasAssistantText,
        hasToolResults,
        isCompactionTurn: compactionTurn,
        nowMs,
      });

      const dismissal = dismissedRetry(snapshot);
      const rowTime = effectiveTurnId
        ? entries.reduce(
            (last, row) => (row.turnId === effectiveTurnId ? Math.max(last, timeMs(row.timestamp)) : last),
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
          await this.retire(handle, snapshot, priorJob, paseo, { acknowledgeError: true });
        }
        return { handled: false };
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

      const lastTurnIndex = effectiveTurnId
        ? entries.findLastIndex((row) => row.turnId === effectiveTurnId)
        : -1;
      const lastUserTurn = entries[lastUserIndex]?.turnId;
      if (
        classified.retryable &&
        effectiveTurnId &&
        lastUserIndex > lastTurnIndex &&
        (lastTurnIndex >= 0 || (lastUserTurn && lastUserTurn !== effectiveTurnId))
      ) {
        return { handled: true };
      }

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

      if (!(await isEligibleForErrorRetry(paseo, snapshot))) {
        if (priorJob) await this.retire(handle, snapshot, priorJob, paseo, { acknowledgeError: true });
        return { handled: false };
      }

      const sameStop =
        priorJob !== null &&
        priorJob.lastSentAt !== null &&
        nowMs - timeMs(priorJob.lastSentAt) < ERROR_RETRY_SAME_STOP_MS;
      const attempts = sameStop ? priorJob.attempts : 0;
      const priorHistory = sameStop && priorJob ? priorJob.history : [];
      const history = appendHistory(priorHistory, attempts, nowIso, classified.message);

      if (!classified.retryable) {
        if (priorJob) {
          await this.retire(handle, snapshot, priorJob, paseo, { acknowledgeError: false });
        }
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
          await this.notifier.onTurnFailed(event.agent, effectiveTurnId, classified.message, paseo, {
            retrySummary: summary,
          });
          return { handled: true };
        }
        if (classified.category === "non_retryable" || attempts > 0) {
          const summary: ErrorRetrySummary = {
            disposition: "non_retryable",
            category: classified.category,
            attempts,
            maxAttempts: ERROR_RETRY_MAX_ATTEMPTS,
            history,
          };
          await this.notifier.onTurnFailed(event.agent, effectiveTurnId, classified.message, paseo, {
            retrySummary: summary,
          });
          return { handled: true };
        }
        return { handled: false };
      }

      const sideEffect = detectUnsettledHighRiskTool(
        entries as unknown as readonly TimelineToolRowLike[],
        effectiveTurnId,
      );
      if (sideEffect.blocked) {
        if (priorJob) {
          await this.retire(handle, snapshot, priorJob, paseo, { acknowledgeError: false });
        }
        const summary: ErrorRetrySummary = {
          disposition: "side_effect_blocked",
          category: "side_effect_blocked",
          attempts,
          maxAttempts: ERROR_RETRY_MAX_ATTEMPTS,
          blockedTool: sideEffect.toolLabel,
          history,
        };
        await this.notifier.onTurnFailed(event.agent, effectiveTurnId, classified.message, paseo, {
          retrySummary: summary,
        });
        return { handled: true };
      }

      const freeBytes = await this.diskFreeBytes(snapshot.cwd);
      if (freeBytes !== null && freeBytes < this.lowDiskThreshold()) {
        if (priorJob) {
          await this.retire(handle, snapshot, priorJob, paseo, { acknowledgeError: false });
        }
        const summary: ErrorRetrySummary = {
          disposition: "low_disk",
          category: "low_disk",
          attempts,
          maxAttempts: ERROR_RETRY_MAX_ATTEMPTS,
          diskFreeBytes: freeBytes,
          history,
        };
        await this.notifier.onTurnFailed(event.agent, effectiveTurnId, classified.message, paseo, {
          retrySummary: summary,
        });
        return { handled: true };
      }

      if (attempts >= ERROR_RETRY_MAX_ATTEMPTS) {
        if (priorJob) {
          await this.retire(handle, snapshot, priorJob, paseo, { acknowledgeError: false });
        }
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
        await this.notifier.onTurnFailed(event.agent, effectiveTurnId, classified.message, paseo, {
          retrySummary: summary,
        });
        return { handled: true };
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
        [ERROR_RETRY_METADATA_KEY]: nextState,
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
      if (this.disposed || this.canceling.has(`${agentId}/${jobId}`)) return false;
      const handle = paseo.agents.ref(agentId);
      const snapshot = (await handle.refresh())?.agent;
      if (!snapshot) {
        await this.untrackAgent(agentId, paseo);
        return false;
      }
      const job = await this.currentJob(paseo, handle, snapshot);
      if (!job || job.jobId !== jobId || job.status !== "waiting") return false;
      if (snapshot.activeTurn || snapshot.status === "running" || snapshot.status === "initializing") {
        return false;
      }

      const nowMs = this.nowMs();
      if (!options?.immediate && timeMs(job.dueAt) > nowMs + 50) {
        this.armTimer(agentId, job.jobId, job.dueAt, paseo);
        return false;
      }

      const freeBytes = await this.diskFreeBytes(snapshot.cwd);
      if (freeBytes !== null && freeBytes < this.lowDiskThreshold()) {
        await this.retire(handle, snapshot, job, paseo, { acknowledgeError: false });
        const summary: ErrorRetrySummary = {
          disposition: "low_disk",
          category: "low_disk",
          attempts: job.attempts,
          maxAttempts: job.maxAttempts,
          diskFreeBytes: freeBytes,
          history: job.history,
        };
        await this.notifier.onTurnFailed(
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
          { retrySummary: summary },
        );
        return false;
      }

      const nextAttempts = job.attempts + 1;
      const nowIso = new Date(nowMs).toISOString();
      const retryingState: ErrorRetryState = {
        ...job,
        attempts: nextAttempts,
        lastSentAt: nowIso,
        status: "retrying",
        statusNote: `正在发起第 ${nextAttempts}/${job.maxAttempts} 次自动重试（防重续跑）`,
      };
      await handle.setMetadata({ [ERROR_RETRY_METADATA_KEY]: retryingState });
      await this.track(snapshot, retryingState, paseo);

      try {
        await handle.send(selectRetryPrompt(job.category), {
          messageId: buildErrorRetryMessageId(job.jobId, nextAttempts),
          activeTurnBehavior: "queue",
        });
        return true;
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : "自动重试发送失败";
        const nextHistory = appendHistory(job.history, nextAttempts, nowIso, errMsg);
        if (nextAttempts >= job.maxAttempts) {
          await this.retire(handle, snapshot, retryingState, paseo, { acknowledgeError: false });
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
          await this.notifier.onTurnFailed(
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
            { retrySummary: summary },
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
        await handle.setMetadata({ [ERROR_RETRY_METADATA_KEY]: rescheduled });
        await this.track(snapshot, rescheduled, paseo);
        return false;
      }
    });
  }
}

export async function handoffErroredAgentToBot(
  input: {
    agentId: string;
    errorMessage: string;
    occurredAtIso?: string;
    turnId?: string | null;
    note?: string;
  },
  paseo: Paseo,
  deps?: {
    probeUsage?: (p: Paseo, options?: { forceRefresh?: boolean }) => Promise<NormalizedUsageReport[]>;
    checkDiskFreeBytes?: (targetPath?: string | null) => Promise<number | null>;
    deliverToBot?: typeof deliverPromptToOwningBot;
    getConfig?: () => AskInboxConfig;
    now?: () => number;
  },
): Promise<{ ok: true; botName: string; botAgentId: string }> {
  const handle = paseo.agents.ref(input.agentId);
  const snapshot = (await handle.refresh())?.agent;
  if (!snapshot) throw new Error("目标会话暂时不可用");
  if (snapshot.archivedAt || isHiddenHelperAgent(snapshot)) {
    throw new Error("此会话当前不支持交办切模");
  }
  const botId = extractBotId({
    metadata: (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
    cwd: snapshot.cwd,
  });
  if (botId !== null) {
    throw new Error("Bot 会话本身不支持再次交办给 Bot");
  }
  if (snapshot.activeTurn || snapshot.status === "running" || snapshot.status === "initializing") {
    throw new Error("该会话正在运行中，无需交办切模");
  }

  const nowMs = deps?.now ? deps.now() : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const [selfServerId, reports, freeBytes] = await Promise.all([
    paseo.hosts
      .list()
      .then((res) => res.self?.serverId ?? null)
      .catch(() => null),
    (deps?.probeUsage ?? probeLiveUsage)(paseo, { forceRefresh: true }).catch(
      () => [] as NormalizedUsageReport[],
    ),
    (deps?.checkDiskFreeBytes ?? checkFreeDiskBytes)(snapshot.cwd),
  ]);

  const labels = (snapshot.labels as Record<string, string> | null | undefined) ?? {};
  const title = (snapshot.title?.trim() || snapshot.id.slice(0, 8)).slice(0, 160);
  const model = agentModel(snapshot);
  const storedErr = parseLastErrorMetadata(snapshot.metadata?.[LAST_ERROR_METADATA_KEY]);
  const retrySummary = parseErrorRetrySummary(storedErr?.retrySummary);
  const usageLines = formatUsageSummaryLines(reports);

  const config = deps?.getConfig?.() ?? DEFAULT_ASK_INBOX_CONFIG;
  const lines = [
    "[执行出错切模交办] 以下会话执行失败（经收件箱一键交办），请结合当前模型路由策略与实时余量决定是否原地切换模型/引擎继续完成原任务，或给出排查处理方案。",
    "",
    `- 会话标题：${title}`,
    `- agentId：\`${snapshot.id}\``,
    `- 主机：${selfServerId ? `\`${selfServerId}\`` : "本机"}`,
    ...(snapshot.workspaceId ? [`- workspaceId：\`${snapshot.workspaceId}\``] : []),
    ...(snapshot.cwd ? [`- cwd：\`${snapshot.cwd}\``] : []),
    `- 当前配置：\`${snapshot.provider}\` / \`${model ?? "default"}\`${(snapshot as { currentModeId?: string | null }).currentModeId ? `（mode: \`${(snapshot as { currentModeId?: string | null }).currentModeId}\`）` : ""}`,
    `- 报错原文：${input.errorMessage.trim().slice(0, 800)}`,
  ];
  const guidance = config.handoffGuidance.trim();
  if (guidance) {
    lines.push("", `附加指引：${guidance}`);
  }

  if (retrySummary) {
    lines.push(
      `- 自动重试摘要：${formatErrorRetryCategoryLabel(retrySummary.category)}，已自动重试 ${retrySummary.attempts}/${retrySummary.maxAttempts} 次（disposition: ${retrySummary.disposition}）`,
    );
    if (retrySummary.blockedTool) {
      lines.push(`- 拦截的高风险工具：\`${retrySummary.blockedTool}\``);
    }
    if (retrySummary.history.length > 0) {
      lines.push(
        "- 历次报错：",
        ...retrySummary.history.map(
          (entry) => `  - 第 ${entry.attempt} 轮（${entry.at}）：${entry.error}`,
        ),
      );
    }
  }

  if (freeBytes !== null && freeBytes < ERROR_RETRY_WARN_DISK_BYTES) {
    lines.push(`- 宿主机磁盘预警：目标路径所在分区仅剩 ${formatDiskBytes(freeBytes)} 可用空间`);
  }

  if (input.note?.trim()) {
    lines.push(`- 用户补充说明：${input.note.trim()}`);
  }

  if (usageLines.length > 0) {
    lines.push("", "当前主机实时配额快照：", ...usageLines);
  }

  lines.push(
    "",
    "如需原地切换并续跑，请直接调用工具 `switch_agent_provider`（显式传入 `agentId`、`provider`、`model`、`modeId`、`thinkingOptionId`、`prompt`，跨主机时传 `serverId`，切模续跑提示请要求先核对磁盘与已完成工具再继续、勿重复外部副作用）；如因磁盘空间或环境故障需先处理或改派，请直接推进或给出精炼结论。",
  );

  const deliver = deps?.deliverToBot ?? deliverPromptToOwningBot;
  const handoff = await deliver({
    paseo,
    cwd: snapshot.cwd ?? null,
    title,
    parentAgentId: labels["paseo.parent-agent-id"] ?? null,
    parentServerId: labels["paseo.parent-server-id"] ?? null,
    prompt: lines.join("\n"),
    messageId: `ask-inbox:error-handoff:${snapshot.id}:${nowMs.toString(36)}`,
    projectRules: config.projectRules,
  });

  const project = classifyBusinessProject({
    cwd: snapshot.cwd,
    agentTitle: title,
    rules: config.projectRules,
    promptTitlePathMarkers: config.promptTitlePathMarkers,
  });
  const ackMs = Math.max(
    nowMs,
    Date.parse(input.occurredAtIso ?? "") || 0,
    timeMs(storedErr?.occurredAt),
    timeMs(snapshot.attentionTimestamp),
  );

  await handle.setMetadata({
    [ERROR_RETRY_METADATA_KEY]: null,
    [LAST_ERROR_METADATA_KEY]: null,
    [ERROR_ACK_AT_METADATA_KEY]: new Date(ackMs).toISOString(),
    [HISTORY_METADATA_KEY]: {
      kind: "error",
      action: "delegated",
      handledAt: nowIso,
      replyAtIso: input.occurredAtIso || storedErr?.occurredAt || nowIso,
      title: title.slice(0, 120),
      projectKey: project.key,
      projectLabel: project.label,
      isBot: false,
      scheduleId: extractScheduleId(snapshot.labels),
      summary: input.errorMessage.trim().slice(0, 140),
      responsePreview: `已交由 ${handoff.botName} 评估切模接管${input.note?.trim() ? `：${input.note.trim().slice(0, 160)}` : ""}`,
      askedPromptText: `**执行出错**\n\n${input.errorMessage.trim()}`,
    },
  });

  return { ok: true, botName: handoff.botName, botAgentId: handoff.botAgentId };
}
