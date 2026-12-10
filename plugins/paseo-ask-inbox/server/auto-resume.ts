import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { PluginHandlerContext, PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import { ERROR_ACK_AT_METADATA_KEY, LAST_ERROR_METADATA_KEY, parseLastErrorMetadata } from "../shared/ask-card";
import { isCompactionTurn } from "../shared/compaction";
import {
  AUTO_RESUME_DEFAULT_PROMPT,
  AUTO_RESUME_DELEGATE_TIMEOUT_MS,
  AUTO_RESUME_MAX_ATTEMPTS,
  AUTO_RESUME_MAX_VERIFY_CHECKS,
  AUTO_RESUME_METADATA_KEY,
  AUTO_RESUME_SAME_STOP_MS,
  buildAutoResumeMessageId,
  AUTO_RESUME_GRACE_MS,
  computeDueAtMs,
  detectRateLimitStop,
  evaluateUsageReadiness,
  formatAutoResumeCountdown,
  formatUsageSummaryLines,
  formatWallClock,
  parseAutoResumeState,
  shouldWaitForReset,
  type AutoResumeSnapshot,
  type AutoResumeState,
  type NormalizedUsageReport,
  type TrackedAutoResumeEntry,
} from "../shared/auto-resume";
import { DEFAULT_ASK_INBOX_CONFIG, type AskInboxConfig } from "../shared/settings";
import { deliverPromptToOwningBot } from "./bot-handoff";
import type { AskNotifier } from "./notifier";
import {
  agentModel, dismissedStop, DISMISSED_STOP_KEY, isEligible, isEnded, isSameWorkspaceChild,
  liveDelegation, obsoleteJob, recoveryError, timeMs, type AgentHandle, type ResumeAgent,
} from "./resume-lifecycle";
import { probeLiveUsage } from "./usage-probe";

type Paseo = PluginHandlerContext["paseo"];

const TICK_INTERVAL_MS = 30_000;
const MAX_RESUMES_PER_PROVIDER_PER_TICK = 2;

export interface BotHandoffParams {
  agentId: string;
  serverId: string | null;
  workspaceId: string | null;
  title: string;
  cwd: string | null;
  provider: string;
  model: string | null;
  currentModeId: string | null;
  parentAgentId: string | null;
  parentServerId: string | null;
  windowLabel: string | null;
  resetAtIso: string | null;
  resetCountdown: string | null;
  reasonMessage: string;
  usageSummaryLines: string[];
  jobId: string;
}

export interface BotHandoffResult {
  botName: string;
  botAgentId: string;
}

function resolveIndexPath(): string {
  const paseoHome = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  return join(paseoHome, "plugin-data", "paseo-ask-inbox", "auto-resume-index.json");
}

function extractTurnTexts(entries: readonly unknown[], turnId: string | null): {
  errorMessages: string[];
  closingAssistantText: string;
} {
  const errorMessages: string[] = [];
  let closingAssistantText = "";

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
      errorMessages.push(item.message.trim());
    } else if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
      closingAssistantText = item.text.trim();
    }
  }

  return { errorMessages, closingAssistantText };
}

function formatBotHandoffPrompt(params: BotHandoffParams, handoffGuidance?: string): string {
  const hostLine = params.serverId ? `主机：\`${params.serverId}\`` : "主机：本机";
  const resetLine = params.resetAtIso
    ? `${params.resetAtIso}${params.resetCountdown ? `（${params.resetCountdown}）` : ""}`
    : "未知（超过 5 小时或未提供）";
  const lines = [
    "[限额切模交办] 以下会话触及模型配额限制且重置时间 ≥ 5 小时，请结合当前模型路由策略与实时余量自行判断是否需要原地切换模型并继续执行。",
    "",
    `- 会话标题：${params.title}`,
    `- agentId：\`${params.agentId}\``,
    `- ${hostLine}`,
    ...(params.workspaceId ? [`- workspaceId：\`${params.workspaceId}\``] : []),
    ...(params.cwd ? [`- cwd：\`${params.cwd}\``] : []),
    `- 当前配置：\`${params.provider}\` / \`${params.model ?? "default"}\`${params.currentModeId ? `（mode: \`${params.currentModeId}\`）` : ""}`,
    `- 耗尽窗口：${params.windowLabel ?? "未标注"}；预计重置：${resetLine}`,
    `- 限额原文：${params.reasonMessage}`,
  ];
  const guidance = handoffGuidance?.trim();
  if (guidance) {
    lines.push("", `附加指引：${guidance}`);
  }
  if (params.usageSummaryLines.length > 0) {
    lines.push("", "当前主机实时配额快照：", ...params.usageSummaryLines);
  }
  lines.push(
    "",
    `- expectedJobId：\`${params.jobId}\`（切换前核对本次等待是否仍然有效）`,
    "如需原地切换并续跑，请直接调用工具 `switch_agent_provider`（显式传入上述 `expectedJobId`、`agentId`、`provider`、`model`、`modeId`、`thinkingOptionId`、`prompt`，跨主机时传 `serverId`）；如决定等待或改派请直接处理，无需向用户转述此条内部通知。",
  );
  return lines.join("\n");
}

async function deliverBotHandoff(
  paseo: Paseo,
  params: BotHandoffParams,
  canSend: () => Promise<boolean>,
  config: AskInboxConfig,
): Promise<BotHandoffResult> {
  return deliverPromptToOwningBot({
    paseo,
    cwd: params.cwd,
    title: params.title,
    parentAgentId: params.parentAgentId,
    parentServerId: params.parentServerId,
    prompt: formatBotHandoffPrompt(params, config.handoffGuidance),
    messageId: `ask-inbox:bot-handoff:${params.jobId}`,
    projectRules: config.projectRules,
    canSend,
    abortedMessage: "这次限额等待已结束",
  });
}

export class AutoResumeCoordinator {
  private readonly tracked = new Map<string, TrackedAutoResumeEntry>();
  private readonly listeners = new Set<(snapshot: AutoResumeSnapshot) => void>();
  private readonly agentLocks = new Map<string, Promise<void>>();
  private readonly indexPath: string;
  private paseo: Paseo | null = null;
  private readonly indexed = new Set<string>();
  private readonly canceling = new Set<string>();
  private loading: Promise<void> | undefined;
  private recovering: Promise<void> | undefined;
  private indexDirty = false;
  private indexWrites: Promise<void> = Promise.resolve();
  private stopWatching: (() => void) | undefined;
  private disposed = false;
  private ticking = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly notifier: AskNotifier,
    private readonly deps?: {
      indexPath?: string;
      now?: () => number;
      getConfig?: () => AskInboxConfig;
      probeUsage?: (paseo: Paseo, options?: { forceRefresh?: boolean }) => Promise<NormalizedUsageReport[]>;
      handoffToBot?: (paseo: Paseo, params: BotHandoffParams) => Promise<BotHandoffResult>;
    },
  ) {
    this.indexPath = deps?.indexPath ?? resolveIndexPath();
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (!this.paseo || (!this.indexed.size && !this.indexDirty)) return;
      void this.tick(this.paseo).catch((error) => {
        console.warn("[ask-inbox:auto-resume] tick failed", error);
      });
    }, TICK_INTERVAL_MS);
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.disposed = true;
    this.stopWatching?.();
    this.listeners.clear();
  }

  snapshot(): AutoResumeSnapshot {
    return { entries: Array.from(this.tracked.values()) };
  }

  subscribe(listener: (snapshot: AutoResumeSnapshot) => void): () => void {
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

  private async runProbe(paseo: Paseo, forceRefresh: boolean): Promise<NormalizedUsageReport[]> {
    if (this.deps?.probeUsage) {
      return this.deps.probeUsage(paseo, { forceRefresh });
    }
    return probeLiveUsage(paseo, { forceRefresh });
  }

  private async runHandoff(paseo: Paseo, params: BotHandoffParams): Promise<BotHandoffResult> {
    if (this.deps?.handoffToBot) {
      return this.deps.handoffToBot(paseo, params);
    }
    const config = this.deps?.getConfig?.() ?? DEFAULT_ASK_INBOX_CONFIG;
    return deliverBotHandoff(
      paseo,
      params,
      () => this.canDelegate(paseo, params.agentId, params.jobId),
      config,
    );
  }

  private async canDelegate(paseo: Paseo, agentId: string, jobId: string) {
    return !this.disposed && !this.canceling.has(agentId + "/" + jobId) &&
      await liveDelegation(paseo, agentId, jobId, this.nowMs());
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

  private async ensureAttached(paseo: Paseo): Promise<void> {
    this.paseo = paseo;
    this.loading ??= this.loadIndex(paseo).catch(error => {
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
      console.warn("[ask-inbox:auto-resume] rebuilding invalid index", error);
    }
    for (const id of Array.isArray(ids) ? ids : []) {
      if (typeof id === "string" && id.trim()) this.indexed.add(id.trim());
    }
    for (const id of [...this.indexed]) {
      await this.reconcile(id, paseo);
    }
  }

  private saveIndex(): Promise<void> {
    const write = this.indexWrites.catch(() => {}).then(async () => {
      await mkdir(dirname(this.indexPath), { recursive: true });
      const tmp = this.indexPath + "." + randomUUID() + ".tmp";
      try {
        await writeFile(tmp, JSON.stringify({ agentIds: [...this.indexed].sort() }, null, 2), { mode: 0o600 });
        await rename(tmp, this.indexPath);
      } finally {
        await rm(tmp, { force: true });
      }
    });
    this.indexWrites = write.then(
      () => { this.indexDirty = false; },
      error => { this.indexDirty = true; throw error; },
    );
    return this.indexWrites;
  }

  private async setTracked(entry: TrackedAutoResumeEntry): Promise<void> {
    const old = this.tracked.get(entry.agentId);
    if (JSON.stringify(old) !== JSON.stringify(entry)) {
      this.tracked.set(entry.agentId, entry);
      this.emit();
    }
    if (!this.indexed.has(entry.agentId)) {
      this.indexed.add(entry.agentId);
      await this.saveIndex();
    }
  }

  private async untrackAgent(id: string): Promise<void> {
    if (this.tracked.delete(id)) this.emit();
    if (this.indexed.delete(id)) await this.saveIndex();
  }

  private track(agent: ResumeAgent, state: AutoResumeState): Promise<void> {
    return this.setTracked({
      agentId: agent.id,
      workspaceId: agent.workspaceId ?? null,
      title: (agent.title?.trim() || agent.id.slice(0, 8)).slice(0, 160),
      state,
    });
  }

  private async retire(handle: AgentHandle, agent: ResumeAgent, job: AutoResumeState): Promise<void> {
    const at = new Date(this.nowMs()).toISOString();
    const error = parseLastErrorMetadata(agent.metadata?.[LAST_ERROR_METADATA_KEY]);
    const stopMessage = (message: string) => message.trim().slice(0, 600) === job.reasonMessage;
    const nativeStop = agent.attentionReason === "error" && agent.lastError && stopMessage(agent.lastError);
    const ownError = error
      ? stopMessage(error.message) && (!job.stopTurnId || !error.turnId || error.turnId === job.stopTurnId)
      : agent.attentionReason !== "error" || !agent.lastError || nativeStop;
    const acknowledgedAt = Math.max(
      timeMs(agent.metadata?.[ERROR_ACK_AT_METADATA_KEY]), timeMs(job.stoppedAt),
      timeMs(error?.occurredAt), nativeStop ? timeMs(agent.attentionTimestamp) : 0,
    );
    await handle.setMetadata({
      [AUTO_RESUME_METADATA_KEY]: null,
      [DISMISSED_STOP_KEY]: { at, stoppedAt: job.stoppedAt, turnId: job.stopTurnId ?? null, message: job.reasonMessage, provider: job.provider, model: job.model },
      ...(ownError ? { [ERROR_ACK_AT_METADATA_KEY]: new Date(acknowledgedAt).toISOString(), [LAST_ERROR_METADATA_KEY]: null } : {}),
    });
    await this.untrackAgent(agent.id);
  }

  private async currentJob(paseo: Paseo, handle: AgentHandle, agent: ResumeAgent) {
    const job = parseAutoResumeState(agent.metadata?.[AUTO_RESUME_METADATA_KEY]);
    if (!job) {
      await this.untrackAgent(agent.id);
      return null;
    }
    if (await obsoleteJob(handle, agent, job) || !(await isEligible(paseo, agent))) {
      await this.retire(handle, agent, job);
      return null;
    }
    return job;
  }

  private async reconcile(id: string, paseo: Paseo): Promise<void> {
    await this.serialize(id, async () => {
      const handle = paseo.agents.ref(id);
      const agent = (await handle.refresh())?.agent;
      if (!agent) return this.untrackAgent(id);
      const job = await this.currentJob(paseo, handle, agent);
      if (job) await this.track(agent, job);
    });
  }

  async cancel(input: { agentId: string; jobId: string; replacementAgentId?: string }, paseo: Paseo) {
    await this.ensureAttached(paseo);
    const handle = paseo.agents.ref(input.agentId);
    if (input.replacementAgentId) {
      const source = (await handle.refresh())?.agent;
      const target = (await paseo.agents.ref(input.replacementAgentId).refresh())?.agent;
      if (!source?.workspaceId || !target || target.id === source.id || target.workspaceId !== source.workspaceId ||
          target.background || target.internal || target.status === "closed" || isEnded(target) || await isSameWorkspaceChild(paseo, target)) {
        throw new Error("请选择同一工作区中实际接手的会话");
      }
    }
    const key = input.agentId + "/" + input.jobId;
    this.canceling.add(key);
    try {
      return await this.serialize(input.agentId, async () => {
        const agent = (await handle.refresh())?.agent;
        const job = parseAutoResumeState(agent?.metadata?.[AUTO_RESUME_METADATA_KEY]);
        if (!agent || job?.jobId !== input.jobId) return { canceled: false };
        await this.retire(handle, agent, job);
        return { canceled: true };
      });
    } finally {
      this.canceling.delete(key);
    }
  }

  async onAgentEnded(event: PluginHookAgent, paseo: Paseo): Promise<void> {
    await this.ensureAttached(paseo);
    await this.reconcile(event.id, paseo);
  }

  async onWorkspaceArchived(id: string, paseo: Paseo): Promise<void> {
    await this.ensureAttached(paseo);
    for (const entry of this.tracked.values()) {
      if (entry.workspaceId === id) await this.reconcile(entry.agentId, paseo);
    }
  }

  async recover(paseo: Paseo): Promise<void> {
    await this.ensureAttached(paseo);
    this.recovering ??= this.scan(paseo).catch(error => {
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
        includeBackground: false, page: { limit: 200, ...(cursor ? { cursor } : {}) },
        ...(watch ? { subscribe: {} } : {}),
      });
      if (watch && result.subscription) {
        const subscription = result.subscription;
        const stop = paseo.agents.subscribe(update => {
          const id = update.kind === "upsert" ? update.agent.id : update.agentId;
          if (!this.indexed.has(id)) return;
          void this.reconcile(id, paseo).catch(error => console.warn("[ask-inbox:auto-resume] agent refresh failed", id, error));
        });
        this.stopWatching = () => { stop(); void subscription.release().catch(() => {}); };
        if (this.disposed) { this.stopWatching(); return; }
      }
      for (const { agent } of result.entries) {
        if (agent.metadata?.[AUTO_RESUME_METADATA_KEY] || this.indexed.has(agent.id)) {
          await this.reconcile(agent.id, paseo);
          continue;
        }
        const stop = recoveryError(agent);
        if (!stop || !detectRateLimitStop({
          outcome: { kind: "failed", error: { message: stop.message } },
          errorMessages: [], closingAssistantText: "", nowMs: this.nowMs(),
        })) continue;
        await this.onTurnAfter({
          agent: agent as unknown as PluginHookAgent, turnId: stop.turnId,
          outcome: { kind: "failed", error: { message: stop.message } }, recovering: true,
        }, paseo);
      }
      cursor = result.pageInfo.hasMore ? result.pageInfo.nextCursor ?? undefined : undefined;
    } while (cursor);
    await this.saveIndex();
  }

  async onTurnBefore(agent: PluginHookAgent, paseo: Paseo): Promise<void> {
    await this.ensureAttached(paseo);
    if (agent.metadata?.[AUTO_RESUME_METADATA_KEY] || this.indexed.has(agent.id)) await this.reconcile(agent.id, paseo);
  }

  async onTurnAfter(
    event: { agent: PluginHookAgent; outcome: PluginTurnOutcome; turnId: string | null; recovering?: boolean },
    paseo: Paseo,
  ): Promise<{ handled: boolean }> {
    await this.ensureAttached(paseo);

    return this.serialize(event.agent.id, async () => {
      const handle = paseo.agents.ref(event.agent.id);
      const refreshed = await handle.refresh();
      const snapshot = refreshed?.agent;
      if (!snapshot) return { handled: false };

      const recordedJob = parseAutoResumeState(snapshot.metadata?.[AUTO_RESUME_METADATA_KEY]);
      const priorJob = await this.currentJob(paseo, handle, snapshot);
      if (event.recovering && (!recoveryError(snapshot) || priorJob)) return { handled: true };

      const page = await handle.timeline
        .refetch({ direction: "tail", limit: 1, wholeTurns: true })
        .catch(() => null);
      const entries = Array.isArray(page?.entries) ? page.entries : [];
      const lastUserIndex = entries.findLastIndex(row => row.item.type === "user_message");
      const lastUser = entries[lastUserIndex];
      if (!event.recovering && !event.turnId && lastUser?.turnId) event = { ...event, turnId: lastUser.turnId };
      if (!event.recovering && isCompactionTurn(entries, event.turnId)) {
        return { handled: Boolean(priorJob) };
      }
      const { errorMessages, closingAssistantText } = extractTurnTexts(entries, event.turnId);
      if (event.recovering) {
        const acknowledgedAt = Math.max(timeMs(snapshot.metadata?.[ERROR_ACK_AT_METADATA_KEY]), dismissedStop(snapshot)?.at ?? 0);
        if (acknowledgedAt) {
          const persisted = parseLastErrorMetadata(snapshot.metadata?.[LAST_ERROR_METADATA_KEY]);
          const storedNewStop = persisted && persisted.message === snapshot.lastError && timeMs(persisted.occurredAt) > acknowledgedAt;
          const failedRow = entries.findLast(row => {
            if (row.provider !== snapshot.provider || timeMs(row.timestamp) <= acknowledgedAt) return false;
            const item = row.item;
            if (item.type === "error" || (item.type === "notification" && item.level !== "info")) {
              return item.message.trim() === snapshot.lastError?.trim();
            }
            return item.type === "assistant_message" && item.text.trim().startsWith("[System Error]") &&
              Boolean(snapshot.lastError && item.text.includes(snapshot.lastError.trim()));
          });
          if (!storedNewStop && !failedRow) return { handled: true };
          if (failedRow && !event.turnId) {
            const user = entries.findLast(row => row.item.type === "user_message" && row.seqEnd <= failedRow.seqEnd);
            event = { ...event, turnId: failedRow.turnId ?? user?.turnId ?? null };
          }
        }
      }
      const nowMs = this.nowMs();

      const detected = detectRateLimitStop({
        outcome: event.outcome,
        errorMessages,
        closingAssistantText,
        nowMs,
      });

      const dismissal = dismissedStop(snapshot);
      const rowTime = event.turnId ? entries.reduce((last, row) =>
        row.turnId === event.turnId ? Math.max(last, timeMs(row.timestamp)) : last, 0) : 0;
      const fromDismissedConfiguration = dismissal && (!dismissal.provider || dismissal.provider === snapshot.provider) &&
        (dismissal.model === undefined || dismissal.model === agentModel(snapshot));
      const knownTurn = Boolean(dismissal?.turnId && event.turnId);
      const dismissedTurn = fromDismissedConfiguration && (knownTurn
        ? event.turnId === dismissal.turnId && (!rowTime || rowTime <= dismissal.at) &&
          !(dismissal.stoppedAt && lastUser?.turnId === event.turnId && timeMs(lastUser.timestamp) > dismissal.stoppedAt)
        : Boolean(rowTime && rowTime <= dismissal.stoppedAt));
      if (isEnded(snapshot) || snapshot.provider !== event.agent.provider ||
          (snapshot.activeTurn && snapshot.activeTurn.turnId !== event.turnId) ||
          dismissedTurn ||
          (priorJob && event.turnId !== priorJob.stopTurnId && rowTime && rowTime < timeMs(priorJob.stoppedAt))) {
        return { handled: Boolean(detected) };
      }
      const lastTurnIndex = event.turnId ? entries.findLastIndex(row => row.turnId === event.turnId) : -1;
      const lastUserTurn = entries[lastUserIndex]?.turnId;
      if (detected && event.turnId && lastUserIndex > lastTurnIndex &&
          (lastTurnIndex >= 0 || (lastUserTurn && lastUserTurn !== event.turnId))) {
        return { handled: true };
      }
      if (!detected || event.outcome.kind === "canceled") {
        if (priorJob && (event.outcome.kind !== "failed" || priorJob.status === "resuming")) {
          await this.retire(handle, snapshot, priorJob);
        }
        return { handled: false };
      }
      if ((recordedJob && !priorJob && event.turnId === recordedJob.stopTurnId &&
          snapshot.provider === recordedJob.provider && agentModel(snapshot) === recordedJob.model &&
          (!rowTime || rowTime <= timeMs(recordedJob.stoppedAt))) ||
          (priorJob && event.turnId && event.turnId === priorJob.stopTurnId)) {
        return { handled: true };
      }
      if (!(await isEligible(paseo, snapshot))) {
        if (priorJob) await this.retire(handle, snapshot, priorJob);
        return { handled: false };
      }

      const sameStop =
        priorJob !== null &&
        priorJob.lastSentAt !== null &&
        nowMs - timeMs(priorJob.lastSentAt) < AUTO_RESUME_SAME_STOP_MS;
      const attempts = sameStop ? priorJob.attempts : 0;

      if (attempts >= AUTO_RESUME_MAX_ATTEMPTS) {
        if (priorJob) await this.retire(handle, snapshot, priorJob);
        const exhaustedMsg = `自动续跑已达 ${AUTO_RESUME_MAX_ATTEMPTS} 次上限，仍触发配额限制：${detected.message}`;
        await this.notifier.onTurnFailed(event.agent, event.turnId, exhaustedMsg, paseo);
        return { handled: true };
      }

      const model = agentModel(snapshot);

      const reports = await this.runProbe(paseo, true);
      const stillStopped = async () => {
        const fresh = (await handle.refresh())?.agent;
        const liveJob = parseAutoResumeState(fresh?.metadata?.[AUTO_RESUME_METADATA_KEY]);
        return fresh && !this.disposed && !isEnded(fresh) && fresh.provider === snapshot.provider &&
          agentModel(fresh) === model && fresh.lastUserMessageAt === snapshot.lastUserMessageAt &&
          (!fresh.activeTurn || fresh.activeTurn.turnId === event.turnId) && liveJob?.jobId === priorJob?.jobId &&
          !(liveJob && this.canceling.has(fresh.id + "/" + liveJob.jobId)) &&
          (!event.recovering || Boolean(recoveryError(fresh))) && await isEligible(paseo, fresh);
      };
      if (!(await stillStopped())) return { handled: true };
      const readiness = evaluateUsageReadiness({
        provider: snapshot.provider,
        model,
        reports,
        nowMs,
      });

      if (readiness.status === "blocked") {
        if (priorJob) {
          await this.retire(handle, snapshot, priorJob);
        }
        return { handled: false };
      }

      const resetAtMs =
        readiness.status === "exhausted"
          ? readiness.resetsAtMs ?? detected.resetAtMs
          : detected.resetAtMs;

      const needsBotHandoff =
        readiness.status === "exhausted" && !shouldWaitForReset(resetAtMs, nowMs);

      if (needsBotHandoff) {
        if (
          priorJob?.mode === "delegated" &&
          nowMs - timeMs(priorJob.stoppedAt) < AUTO_RESUME_SAME_STOP_MS
        ) {
          return { handled: true };
        }

        const jobId = randomUUID().slice(0, 12);
        const nowIso = new Date(nowMs).toISOString();
        const selfServerId = await paseo.hosts
          .list()
          .then((res) => res.self?.serverId ?? null)
          .catch(() => null);
        const labels = (snapshot.labels as Record<string, string> | null | undefined) ?? {};
        const title = (snapshot.title?.trim() || snapshot.id.slice(0, 8)).slice(0, 160);

        if (!(await stillStopped())) return { handled: true };
        const delegatedState: AutoResumeState = {
          ...(event.turnId ? { stopTurnId: event.turnId } : {}),
          runtimeModel: snapshot.runtimeInfo?.model ?? null,
          jobId,
          mode: "delegated",
          provider: snapshot.provider,
          model,
          windowId: readiness.windowId,
          windowLabel: readiness.windowLabel,
          reasonMessage: detected.message,
          stoppedAt: nowIso,
          dueAt: new Date(nowMs + AUTO_RESUME_DELEGATE_TIMEOUT_MS).toISOString(),
          resetAt: resetAtMs !== null ? new Date(resetAtMs).toISOString() : null,
          baseline: snapshot.lastUserMessageAt ?? nowIso,
          attempts: 0,
          maxAttempts: AUTO_RESUME_MAX_ATTEMPTS,
          verifyChecks: 0,
          lastSentAt: nowIso,
          status: "waiting",
          statusNote: "正在通知归属 Bot 处理本次限额",
          delegatedBot: null,
        };
        await handle.setMetadata({
          [AUTO_RESUME_METADATA_KEY]: delegatedState,
          [LAST_ERROR_METADATA_KEY]: null,
          [ERROR_ACK_AT_METADATA_KEY]: nowIso,
        });
        await this.track(snapshot, delegatedState);

        let handoff: BotHandoffResult;
        try {
          if (!(await this.canDelegate(paseo, snapshot.id, jobId))) return { handled: true };
          handoff = await this.runHandoff(paseo, {
            agentId: snapshot.id,
            serverId: selfServerId,
            workspaceId: snapshot.workspaceId ?? null,
            title,
            cwd: snapshot.cwd ?? null,
            provider: snapshot.provider,
            model,
            currentModeId: (snapshot as { currentModeId?: string | null }).currentModeId ?? null,
            parentAgentId: labels["paseo.parent-agent-id"] ?? null,
            parentServerId: labels["paseo.parent-server-id"] ?? null,
            windowLabel: readiness.windowLabel,
            resetAtIso: resetAtMs !== null ? new Date(resetAtMs).toISOString() : null,
            resetCountdown: resetAtMs !== null ? formatAutoResumeCountdown(resetAtMs, nowMs) : null,
            reasonMessage: detected.message,
            usageSummaryLines: formatUsageSummaryLines(reports),
            jobId,
          });
        } catch (error) {
          if (!(await this.canDelegate(paseo, snapshot.id, jobId))) return { handled: true };
          await this.retire(handle, snapshot, delegatedState);
          const reason = error instanceof Error ? error.message : "通知归属 Bot 失败";
          await this.notifier.onTurnFailed(event.agent, event.turnId, `配额重置超过 5 小时，交回 Bot 处理失败（${reason}）：${detected.message}`, paseo);
          return { handled: true };
        }
        if (await this.canDelegate(paseo, snapshot.id, jobId)) {
          const delivered = { ...delegatedState, delegatedBot: handoff.botName, statusNote: `重置超过 5 小时，已交由 ${handoff.botName} 判断并切换模型` };
          await handle.setMetadata({ [AUTO_RESUME_METADATA_KEY]: delivered });
          await this.track(snapshot, delivered);
        }
        return { handled: true };
      }

      const verifying = readiness.status === "unverifiable";
      const dueAtMs = computeDueAtMs({
        resetAtMs,
        transient: detected.transient && readiness.status === "ready",
        attempts,
        verifyChecks: 0,
        verifying,
        agentId: snapshot.id,
        nowMs,
      });

      const nextState: AutoResumeState = {
        ...(event.turnId ? { stopTurnId: event.turnId } : {}),
        runtimeModel: snapshot.runtimeInfo?.model ?? null,
        jobId: sameStop && priorJob ? priorJob.jobId : randomUUID().slice(0, 12),
        mode: "wait",
        provider: snapshot.provider,
        model,
        windowId: readiness.status === "exhausted" ? readiness.windowId : null,
        windowLabel:
          readiness.status === "exhausted" || readiness.status === "ready"
            ? readiness.windowLabel
            : null,
        reasonMessage: detected.message,
        stoppedAt: sameStop && priorJob ? priorJob.stoppedAt : new Date(nowMs).toISOString(),
        dueAt: new Date(dueAtMs).toISOString(),
        resetAt: resetAtMs !== null ? new Date(resetAtMs).toISOString() : null,
        baseline: snapshot.lastUserMessageAt ?? new Date(nowMs).toISOString(),
        attempts,
        maxAttempts: AUTO_RESUME_MAX_ATTEMPTS,
        verifyChecks: 0,
        lastSentAt: sameStop && priorJob ? priorJob.lastSentAt : null,
        status: verifying ? "verifying" : "waiting",
        statusNote:
          readiness.status === "unverifiable"
            ? "配额暂不可读，将在核验余量后自动续跑"
            : readiness.status === "exhausted"
              ? `${readiness.windowLabel} 已用满，等待重置后自动续跑`
              : "瞬时限流，冷却后核验余量续跑",
        delegatedBot: null,
      };

      await handle
        .setMetadata({
          [AUTO_RESUME_METADATA_KEY]: nextState,
          [LAST_ERROR_METADATA_KEY]: null,
        });
      await this.track(snapshot, nextState);
      return { handled: true };
    });
  }

  async tick(paseo: Paseo): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.ensureAttached(paseo);
      if (this.indexDirty) await this.saveIndex();
      if (!this.indexed.size) return;

      const sentPerProvider = new Map<string, number>();
      let cachedReports: NormalizedUsageReport[] | null = null;
      const agentIds = Array.from(this.indexed);

      for (const agentId of agentIds) {
        await this.serialize(agentId, async () => {
          const handle = paseo.agents.ref(agentId);
          const refreshed = await handle.refresh();
          const snapshot = refreshed?.agent;
          if (!snapshot) return this.untrackAgent(agentId);
          const job = await this.currentJob(paseo, handle, snapshot);
          if (!job || this.canceling.has(agentId + "/" + job.jobId)) return;
          if (snapshot.activeTurn || snapshot.status === "running" || snapshot.status === "initializing") return;
          const nowMs = this.nowMs();
          if (job.status === "resuming") {
            if (nowMs - timeMs(job.lastSentAt) >= AUTO_RESUME_GRACE_MS) await this.retire(handle, snapshot, job);
            return;
          }
          if (timeMs(job.dueAt) > nowMs) return;
          if (job.mode === "delegated") {
            await this.retire(handle, snapshot, job);
            await this.notifier.onTurnFailed(
              {
                id: snapshot.id,
                title: snapshot.title,
                cwd: snapshot.cwd,
                archivedAt: snapshot.archivedAt,
                metadata: (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
              },
              null,
              `已通知 ${job.delegatedBot ?? "归属 Bot"} 处理限额切换，但超时未恢复，请手动查看：${job.reasonMessage}`,
              paseo,
            );
            return;
          }

          if ((sentPerProvider.get(snapshot.provider) ?? 0) >= MAX_RESUMES_PER_PROVIDER_PER_TICK) {
            return;
          }

          if (cachedReports === null) {
            cachedReports = await this.runProbe(paseo, true);
          }

          const dispatchable = async () => {
            const fresh = (await handle.refresh())?.agent;
            if (!fresh || this.disposed || this.canceling.has(agentId + "/" + job.jobId)) return false;
            const liveJob = await this.currentJob(paseo, handle, fresh);
            return liveJob?.jobId === job.jobId && !fresh.activeTurn &&
              fresh.status !== "running" && fresh.status !== "initializing";
          };
          if (!(await dispatchable())) return;
          const model = agentModel(snapshot);
          const readiness = evaluateUsageReadiness({
            provider: snapshot.provider,
            model,
            reports: cachedReports,
            nowMs,
          });

          if (readiness.status === "blocked") {
            await this.retire(handle, snapshot, job);
            await this.notifier.onTurnFailed(
              {
                id: snapshot.id,
                title: snapshot.title,
                cwd: snapshot.cwd,
                archivedAt: snapshot.archivedAt,
                metadata: (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
              },
              null,
              readiness.detail,
              paseo,
            );
            return;
          }

          if (readiness.status === "exhausted") {
            const nextDueMs = computeDueAtMs({
              resetAtMs: readiness.resetsAtMs,
              transient: false,
              attempts: job.attempts,
              verifyChecks: job.verifyChecks,
              verifying: readiness.resetsAtMs === null,
              agentId: snapshot.id,
              nowMs,
            });
            const updated: AutoResumeState = {
              ...job,
              windowId: readiness.windowId,
              windowLabel: readiness.windowLabel,
              resetAt: readiness.resetsAtMs !== null ? new Date(readiness.resetsAtMs).toISOString() : job.resetAt,
              dueAt: new Date(nextDueMs).toISOString(),
              status: "waiting",
              statusNote:
                readiness.resetsAtMs !== null
                  ? `${readiness.windowLabel} 仍已用满，顺延至 ${formatWallClock(nextDueMs)} 复查`
                  : `${readiness.windowLabel} 仍已用满，稍后复查`,
            };
            await handle.setMetadata({ [AUTO_RESUME_METADATA_KEY]: updated });
            await this.track(snapshot, updated);
            return;
          }

          if (readiness.status === "unverifiable") {
            const nextChecks = job.verifyChecks + 1;
            if (nextChecks >= AUTO_RESUME_MAX_VERIFY_CHECKS) {
              await this.retire(handle, snapshot, job);
              await this.notifier.onTurnFailed(
                {
                  id: snapshot.id,
                  title: snapshot.title,
                  cwd: snapshot.cwd,
                  archivedAt: snapshot.archivedAt,
                  metadata: (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
                },
                null,
                `连续 ${AUTO_RESUME_MAX_VERIFY_CHECKS} 次无法核验 ${snapshot.provider} 实时配额余量，已停止自动续跑：${job.reasonMessage}`,
                paseo,
              );
              return;
            }
            const nextDueMs = computeDueAtMs({
              resetAtMs: null,
              transient: false,
              attempts: job.attempts,
              verifyChecks: nextChecks,
              verifying: true,
              agentId: snapshot.id,
              nowMs,
            });
            const updated: AutoResumeState = {
              ...job,
              verifyChecks: nextChecks,
              dueAt: new Date(nextDueMs).toISOString(),
              status: "verifying",
              statusNote: `配额核验暂不可用（${nextChecks}/${AUTO_RESUME_MAX_VERIFY_CHECKS}），稍后复查`,
            };
            await handle.setMetadata({ [AUTO_RESUME_METADATA_KEY]: updated });
            await this.track(snapshot, updated);
            return;
          }

          const nextAttempts = job.attempts + 1;
          const nowIso = new Date(nowMs).toISOString();
          const resumingState: AutoResumeState = {
            ...job,
            attempts: nextAttempts,
            lastSentAt: nowIso,
            status: "resuming",
            statusNote: `实测余量已恢复，正在发起第 ${nextAttempts}/${job.maxAttempts} 次续跑`,
          };
          await handle.setMetadata({ [AUTO_RESUME_METADATA_KEY]: resumingState });
          await this.track(snapshot, resumingState);

          if (!(await dispatchable())) return;
          try {
            await handle.send(AUTO_RESUME_DEFAULT_PROMPT, {
              messageId: buildAutoResumeMessageId(job.jobId, nextAttempts),
              activeTurnBehavior: "queue",
            });
            sentPerProvider.set(snapshot.provider, (sentPerProvider.get(snapshot.provider) ?? 0) + 1);
          } catch (error) {
            const errMsg = error instanceof Error ? error.message : "续跑发送失败";
            if (nextAttempts >= job.maxAttempts) {
              await this.retire(handle, snapshot, job);
              await this.notifier.onTurnFailed(
                {
                  id: snapshot.id,
                  title: snapshot.title,
                  cwd: snapshot.cwd,
                  archivedAt: snapshot.archivedAt,
                  metadata: (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null,
                },
                null,
                `自动续跑发送失败（已达 ${job.maxAttempts} 次上限）：${errMsg}`,
                paseo,
              );
            } else {
              const retryMs = computeDueAtMs({
                resetAtMs: null,
                transient: true,
                attempts: nextAttempts,
                verifyChecks: job.verifyChecks,
                verifying: false,
                agentId: snapshot.id,
                nowMs,
              });
              const retryState: AutoResumeState = {
                ...resumingState,
                status: "waiting",
                dueAt: new Date(retryMs).toISOString(),
                statusNote: "上次续跑发送失败，已安排退避重试",
              };
              await handle.setMetadata({ [AUTO_RESUME_METADATA_KEY]: retryState });
              await this.track(snapshot, retryState);
            }
          }
        }).catch(error => console.warn("[ask-inbox:auto-resume] could not reconcile", agentId, error));
      }
    } finally {
      this.ticking = false;
    }
  }
}
