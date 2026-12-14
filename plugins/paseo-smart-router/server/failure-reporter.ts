import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { isHiddenHelperAgent } from "../shared/agent-helpers";
import { formatDiskBytes, type ErrorRetrySummary } from "../shared/error-retry";
import { LAST_ERROR_METADATA_KEY } from "../shared/route-metadata";
import { isSameWorkspaceChild } from "./resume-lifecycle";

type Paseo = PluginHandlerContext["paseo"];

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
    options?: { retrySummary?: ErrorRetrySummary; notifyDirectly?: boolean },
  ): Promise<void>;
}

export function createFailureReporter(server: PluginServerContext): FailureReporter {
  return {
    async reportFailure(agent, turnId, errorMessage, paseo, options) {
      if (Boolean(agent.archivedAt) || isHiddenHelperAgent(agent)) return;
      if (await isSameWorkspaceChild(paseo, agent)) return;
      const cleaned = errorMessage.trim() || "执行异常中断";
      const occurredAt = new Date().toISOString();
      const retrySummary = options?.retrySummary;

      await paseo.agents
        .ref(agent.id)
        .setMetadata({
          [LAST_ERROR_METADATA_KEY]: {
            turnId,
            message: cleaned.slice(0, 600),
            occurredAt,
            ...(retrySummary ? { retrySummary: retrySummary as unknown as JsonValue } : {}),
          },
        })
        .catch(() => {});

      // In-turn escalations are picked up by paseo-ask-inbox after its short settle check;
      // asynchronous delayed escalations (timer exhaustion / 15m bot handoff timeout) notify
      // directly so alerts still reach the user without another turn.after event.
      if (!options?.notifyDirectly) return;

      const title = agent.title?.trim() || "智能路由 · 恢复中断";
      let prefix = "恢复中断";
      if (retrySummary?.disposition === "exhausted") {
        prefix = `自动重试 ${retrySummary.attempts}/${retrySummary.maxAttempts} 次仍失败`;
      } else if (retrySummary?.disposition === "low_disk") {
        const freeText =
          typeof retrySummary.diskFreeBytes === "number"
            ? `（仅剩 ${formatDiskBytes(retrySummary.diskFreeBytes)}）`
            : "";
        prefix = `磁盘空间不足${freeText}`;
      } else if (retrySummary?.disposition === "side_effect_blocked") {
        prefix = "含未落盘高风险操作，已暂停自动重试";
      }

      const body = `${prefix} · ${cleaned.slice(0, 120)}`;
      const key = `smart-router:fail:${agent.id}:${turnId ?? occurredAt}`.slice(0, 128);
      await server.notifications
        .send({
          title,
          body,
          key,
          open: { type: "agent", agentId: agent.id },
          data: { agentId: agent.id },
        })
        .catch(() => {});
    },
  };
}
