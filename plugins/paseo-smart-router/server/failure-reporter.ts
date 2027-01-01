import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { extractParentAgentLink } from "../shared/agent-helpers";
import { isHiddenHelperAgent } from "../shared/bot-identity";
import { formatDiskBytes, readAgentErrorRetryState, type ErrorRetrySummary } from "../shared/error-retry";
import { readAgentAutoResumeState } from "../shared/auto-resume";
import { resolveFailureKind, type FailureKind } from "../shared/rate-limit";
import {
  ERROR_ACK_AT_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  parseLastErrorMetadata,
} from "../shared/route-metadata";
import { createAgentRecoveryLock } from "./recovery-switches";
import { isSameWorkspaceChild } from "./resume-lifecycle";

type Paseo = PluginHandlerContext["paseo"];

const DIRECT_NOTIFY_RETRY_DELAY_MS = 6_000;
const DIRECT_NOTIFY_MAX_RETRIES = 3;

export interface EscalatedAgentLike {
  id: string;
  workspaceId?: string | null;
  parentAgentId?: string | null;
  title?: string | null;
  cwd?: string | null;
  background?: boolean;
  archivedAt?: string | null;
  labels?: Readonly<Record<string, string>> | null;
  metadata?: Record<string, unknown> | null;
}

export interface FailureReporter {
  reportFailure(
    agent: EscalatedAgentLike,
    turnId: string | null,
    errorMessage: string,
    paseo: Paseo,
    options?: { retrySummary?: ErrorRetrySummary; notifyDirectly?: boolean; failureKind?: FailureKind; eventId?: string; isCurrent?: () => Promise<boolean> },
  ): Promise<boolean | void>;
  dispose?: () => void;
}

export async function reportRecoveryRejection(
  reporter: FailureReporter,
  paseo: Paseo,
  agent: EscalatedAgentLike,
  job: { jobId: string; stopTurnId?: string; attempts: number; maxAttempts: number; history?: ErrorRetrySummary["history"] },
  policyReason: string,
): Promise<void> {
  const original = parseLastErrorMetadata(agent.metadata?.[LAST_ERROR_METADATA_KEY]);
  const isCurrent = async () => {
    const live = (await paseo.agents.ref(agent.id).refresh().catch(() => null))?.agent;
    return Boolean(live && !live.archivedAt && !live.activeTurn &&
      !readAgentErrorRetryState(live.metadata) && !readAgentAutoResumeState(live.metadata) &&
      parseLastErrorMetadata(live.metadata?.[LAST_ERROR_METADATA_KEY])?.occurredAt === original?.occurredAt);
  };
  if (!(await isCurrent())) return;
  await reporter.reportFailure(agent, job.stopTurnId ?? null, policyReason, paseo, {
    eventId: job.jobId, failureKind: "error", notifyDirectly: true, isCurrent,
    retrySummary: {
      disposition: "non_retryable", category: "non_retryable", policyReason,
      attempts: job.attempts, maxAttempts: job.maxAttempts, history: job.history ?? [],
    },
  });
}

export interface FailureReporterOptions {
  retryDelayMs?: number;
  maxRetries?: number;
}

function isRateLimitedDelivery(result: unknown): boolean {
  return Boolean(
    result &&
      typeof result === "object" &&
      (result as { status?: unknown }).status === "rate_limited",
  );
}

function parseIsoMs(raw: unknown): number {
  if (typeof raw !== "string") return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

export function createFailureReporter(
  server: PluginServerContext,
  reporterOptions?: FailureReporterOptions,
): FailureReporter {
  const retryDelayMs = reporterOptions?.retryDelayMs ?? DIRECT_NOTIFY_RETRY_DELAY_MS;
  const maxRetries = reporterOptions?.maxRetries ?? DIRECT_NOTIFY_MAX_RETRIES;
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const activeTokens = new Map<string, string>();
  const writes = createAgentRecoveryLock();
  const deliveredWithoutRecord = new Map<string, number>();
  let disposed = false;

  const cancelPendingRetry = (agentId: string) => {
    const existing = retryTimers.get(agentId);
    if (existing !== undefined) {
      clearTimeout(existing);
      retryTimers.delete(agentId);
    }
    activeTokens.delete(agentId);
  };

  const markNotifiedDirectly = async (
    agentId: string,
    occurredAt: string,
    baseRecord: Record<string, JsonValue>,
    paseo: Paseo,
  ): Promise<void> => {
    const handle = paseo.agents.ref(agentId);
    if (typeof handle.refresh === "function") {
      const live = (await handle.refresh().catch(() => null))?.agent;
      if (live) {
        const currentStored = parseLastErrorMetadata(
          (live.metadata as Record<string, unknown> | null | undefined)?.[LAST_ERROR_METADATA_KEY],
        );
        if (currentStored && currentStored.occurredAt !== occurredAt) {
          return;
        }
      }
    }
    await handle
      .setMetadata({
        [LAST_ERROR_METADATA_KEY]: {
          ...baseRecord,
          notifiedDirectly: true,
        },
      })
      .catch(() => {});
  };

  const trySendDirect = async (payload: {
    title: string;
    body: string;
    key: string;
    open: { type: "agent"; agentId: string };
    data: { agentId: string };
  }): Promise<boolean> => {
    try {
      const result = await server.notifications.send(payload);
      return !isRateLimitedDelivery(result);
    } catch {
      return false;
    }
  };

  const scheduleDirectRetry = (params: {
    agentId: string;
    occurredAt: string;
    occurredAtMs: number;
    baseRecord: Record<string, JsonValue>;
    payload: {
      title: string;
      body: string;
      key: string;
      open: { type: "agent"; agentId: string };
      data: { agentId: string };
    };
    paseo: Paseo;
    attempt: number;
  }) => {
    if (disposed || params.attempt > maxRetries) return;
    if (activeTokens.get(params.agentId) !== params.occurredAt) return;
    const timer = setTimeout(() => {
      retryTimers.delete(params.agentId);
      if (disposed || activeTokens.get(params.agentId) !== params.occurredAt) return;
      void writes.run(params.agentId, async () => {
        if (disposed || activeTokens.get(params.agentId) !== params.occurredAt) return;
        const handle = params.paseo.agents.ref(params.agentId);
        if (typeof handle.refresh === "function") {
          const live = (await handle.refresh().catch(() => null))?.agent;
          if (!live || live.archivedAt) {
            cancelPendingRetry(params.agentId);
            return;
          }
          if (live.activeTurn || live.status === "running" || live.status === "initializing") {
            cancelPendingRetry(params.agentId);
            return;
          }
          const meta = (live.metadata as Record<string, unknown> | null | undefined) ?? null;
          if (readAgentAutoResumeState(meta) || readAgentErrorRetryState(meta)) {
            cancelPendingRetry(params.agentId);
            return;
          }
          const ackMs = parseIsoMs(meta?.[ERROR_ACK_AT_METADATA_KEY]);
          if (ackMs > 0 && ackMs >= params.occurredAtMs) {
            cancelPendingRetry(params.agentId);
            return;
          }
          const currentStored = parseLastErrorMetadata(meta?.[LAST_ERROR_METADATA_KEY]);
          if (
            !currentStored ||
            currentStored.occurredAt !== params.occurredAt ||
            currentStored.notifiedDirectly
          ) {
            cancelPendingRetry(params.agentId);
            return;
          }
        }
        const delivered = await trySendDirect(params.payload);
        if (disposed || activeTokens.get(params.agentId) !== params.occurredAt) return;
        if (delivered) {
          activeTokens.delete(params.agentId);
          await markNotifiedDirectly(
            params.agentId,
            params.occurredAt,
            params.baseRecord,
            params.paseo,
          );
          return;
        }
        scheduleDirectRetry({ ...params, attempt: params.attempt + 1 });
      });
    }, retryDelayMs);
    (timer as { unref?: () => void }).unref?.();
    retryTimers.set(params.agentId, timer);
  };

  const report: FailureReporter["reportFailure"] = async (agent, turnId, errorMessage, paseo, options) => {
    if (disposed) return false;
    if (agent.archivedAt) return false;
    const blocked = options?.retrySummary?.disposition === "side_effect_blocked";
    const hidden = isHiddenHelperAgent(agent) || await isSameWorkspaceChild(paseo, agent).catch(() => true);
    const policyBlocked = Boolean(options?.retrySummary?.policyReason) ||
      options?.retrySummary?.disposition === "non_retryable";
    let parent = extractParentAgentLink(agent);
    if (!parent && hidden) {
      const handle = paseo.agents.ref(agent.id);
      const live = await handle.refresh?.().catch(() => null);
      if (live) parent = extractParentAgentLink(live.agent);
    }
    if (options?.isCurrent && !(await options.isCurrent())) return false;
    cancelPendingRetry(agent.id);

    const cleaned = errorMessage.trim() || "执行异常中断";
    const occurredAtMs = Date.now();
    const occurredAt = new Date(occurredAtMs).toISOString();
    // Ask Inbox renders every side_effect_blocked badge as a confirmed high-risk tool.
    // Keep the diagnosis in the message when only the history is missing.
    const retrySummary = blocked && options?.retrySummary && !options.retrySummary.blockedTool
      ? { ...options.retrySummary, disposition: "non_retryable" as const }
      : options?.retrySummary;
    const failureKind = resolveFailureKind({
      explicit: options?.failureKind,
      message: cleaned,
      retrySummary,
    });

    const persistFailureKind =
      failureKind === "rate_limit" || options?.failureKind === "error"
        ? failureKind
        : undefined;

    const baseRecord: Record<string, JsonValue> = {
      turnId,
      message: cleaned.slice(0, 600),
      occurredAt,
      ...(persistFailureKind ? { failureKind: persistFailureKind } : {}),
      ...(retrySummary ? { retrySummary: retrySummary as unknown as JsonValue } : {}),
    };

    if (hidden && !blocked && !policyBlocked && !parent) {
      await paseo.agents
        .ref(agent.id)
        .setMetadata({
          [LAST_ERROR_METADATA_KEY]: baseRecord,
        })
        .catch(() => {});
      return false;
    }

    // In-turn escalations are picked up by paseo-ask-inbox after its short settle check;
    // asynchronous delayed escalations (timer exhaustion / 15m bot handoff timeout) notify
    // directly so alerts still reach the user without another turn.after event.
    if (!options?.notifyDirectly && !hidden && !(parent && policyBlocked)) {
      let persisted = true;
      await paseo.agents
        .ref(agent.id)
        .setMetadata({
          [LAST_ERROR_METADATA_KEY]: baseRecord,
        })
        .catch(() => {
          persisted = false;
        });
      if (persisted || (!blocked && !policyBlocked)) return persisted;
    }

    const isRateLimit = failureKind === "rate_limit";
    const title =
      agent.title?.trim() || (isRateLimit ? "智能路由 · 额度受限" : "智能路由 · 恢复中断");
    let prefix = isRateLimit ? "额度受限待切换" : "恢复中断";
    if (!isRateLimit) {
      if (retrySummary?.disposition === "exhausted") {
        prefix = `自动重试 ${retrySummary.attempts}/${retrySummary.maxAttempts} 次仍失败`;
      } else if (retrySummary?.disposition === "low_disk") {
        const freeText =
          typeof retrySummary.diskFreeBytes === "number"
            ? `（仅剩 ${formatDiskBytes(retrySummary.diskFreeBytes)}）`
            : "";
        prefix = `磁盘空间不足${freeText}`;
      }
    }

    const body = blocked ? cleaned.slice(0, 200) : `${prefix} · ${cleaned.slice(0, 120)}`;
    const key = `smart-router:fail:${agent.id}:${turnId ?? occurredAt}`.slice(0, 128);
    const fingerprint = JSON.stringify([agent.id, options?.eventId ?? turnId, failureKind, baseRecord.message]);
    for (const [key, expires] of deliveredWithoutRecord) {
      if (expires <= occurredAtMs) deliveredWithoutRecord.delete(key);
    }
    let ownerId = agent.id;
    let sentToParent = false;
    if (parent && (hidden || policyBlocked) && parent.parentAgentId !== agent.id && !deliveredWithoutRecord.has(fingerprint)) {
      const { parentAgentId, parentServerId } = parent;
      try {
        const isRemote = parentServerId && parentServerId !== (await paseo.hosts.list()).self?.serverId;
        const remote = isRemote ? await paseo.hosts.client(parentServerId) : null;
        if (isRemote && !remote) throw new Error("Parent host unavailable");
        try {
          const owner = (remote ?? paseo).agents.ref(parentAgentId);
          const live = (await owner.refresh())?.agent;
          if (live?.id === parentAgentId && !live.archivedAt) {
            if (!remote) ownerId = parentAgentId;
            if (options?.isCurrent && !(await options.isCurrent())) return false;
            const detailHint = policyBlocked ? "错误及模型家族约束" : "错误";
            const result = await owner.send(
              `[子任务中断] ${agent.id} 已停止自动恢复。请核查子任务${detailHint}，再决定后续处理。`,
              { messageId: key, activeTurnBehavior: "queue" },
            );
            sentToParent = !isRateLimitedDelivery(result);
          }
        } finally {
          await remote?.dispose().catch(() => {});
        }
      } catch {
        console.warn("[smart-router] Parent delivery unavailable. Falling back to a direct failure notification.");
      }
    }
    const payload = {
      title,
      body,
      key,
      open: { type: "agent" as const, agentId: ownerId },
      data: { agentId: ownerId },
    };

    // Send before persisting notifiedDirectly so a rate-limited or thrown direct push never
    // silences fallback delivery or retries, while keeping the happy path a single metadata write.
    activeTokens.set(agent.id, occurredAt);
    const delivered = sentToParent || deliveredWithoutRecord.has(fingerprint) || await trySendDirect(payload);
    if (delivered) {
      if (activeTokens.get(agent.id) === occurredAt) {
        activeTokens.delete(agent.id);
      }
    }

    if (options?.isCurrent && !(await options.isCurrent())) {
      activeTokens.delete(agent.id);
      return false;
    }
    let persisted = true;
    await paseo.agents
      .ref(agent.id)
      .setMetadata({
        [LAST_ERROR_METADATA_KEY]: delivered
          ? { ...baseRecord, notifiedDirectly: true }
          : baseRecord,
      })
      .catch(() => {
        persisted = false;
      });

    if (delivered) {
      if (persisted) deliveredWithoutRecord.delete(fingerprint);
      else if (!deliveredWithoutRecord.has(fingerprint)) {
        deliveredWithoutRecord.set(fingerprint, occurredAtMs + 30 * 60_000);
      }
    } else {
      scheduleDirectRetry({
        agentId: agent.id,
        occurredAt,
        occurredAtMs,
        baseRecord,
        payload,
        paseo,
        attempt: 1,
      });
    }
    return hidden || (parent && policyBlocked) ? delivered : persisted;
  };

  return {
    reportFailure(...args) {
      return writes.run(args[0].id, () => report(...args));
    },
    dispose() {
      deliveredWithoutRecord.clear();
      disposed = true;
      for (const timer of retryTimers.values()) clearTimeout(timer);
      retryTimers.clear();
      activeTokens.clear();
    },
  };
}
