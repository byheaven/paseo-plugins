import { randomBytes } from "node:crypto";
import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import { BOT_SWITCH_MESSAGE_PREFIX } from "../shared/auto-resume";
import { hostHealthSnapshotSchema, type HostHealthSnapshot } from "../shared/cluster";
import {
  inferBaseFamilyFromId,
  isFamilyDisabled,
  resolveKnownFamilyOrFailClosed,
} from "../shared/provider-family";
import type { SmartRouterConfig } from "../shared/settings";
import { invokePluginRpc } from "./host-rpc";
import { switchAgentProviderInPlace } from "./provider-switch";
import { liveDelegation } from "./resume-lifecycle";
import type { SmartRouterUsageCache } from "./usage-cache";

const switchAgentProviderInputSchema = z.object({
  agentId: z.string().min(1).max(128).describe("Target agent ID to switch in-place."),
  expectedJobId: z
    .string()
    .min(1)
    .max(96)
    .optional()
    .describe("For a quota handoff, copy the expectedJobId from the handoff. A retired stop skips the switch."),
  provider: z
    .string()
    .min(1)
    .max(96)
    .describe("Destination provider ID (for example claude, codex, or better-paseo-antigravity)."),
  model: z.string().min(1).max(128).describe("Destination model ID supported by the provider."),
  modeId: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe("Optional session mode ID for the destination provider."),
  thinkingOptionId: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe("Optional thinking/effort option ID for the destination provider."),
  providerOptions: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Optional provider-specific feature values (for example { service_tier: 'priority' })."),
  prompt: z
    .string()
    .trim()
    .min(1)
    .max(64000)
    .describe("Message queued on the target conversation right after switching providers."),
  serverId: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("Optional linked host serverId when switching an agent hosted on another machine."),
});

export function createSwitchAgentProviderTool(deps?: {
  getConfig?: () => SmartRouterConfig;
  ensureSettingsReady?: () => Promise<boolean>;
  usageCache?: SmartRouterUsageCache;
  fetchRemoteHostHealth?: (serverId: string) => Promise<HostHealthSnapshot | null>;
}): AgentToolDefinition {
  const fetchRemoteHealth =
    deps?.fetchRemoteHostHealth ??
    (async (serverId: string): Promise<HostHealthSnapshot | null> => {
      try {
        const raw = await invokePluginRpc<unknown>({
          serverId,
          pluginId: "paseo-smart-router",
          method: "smart-router.host-health",
          input: { refresh: false },
          timeoutMs: 4_000,
        });
        const parsed = hostHealthSnapshotSchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
      } catch {
        return null;
      }
    });

  return defineAgentTool({
    name: "switch_agent_provider",
    title: "Switch an agent's provider and model in-place",
    description:
      "Execute an in-place provider/model switch on an existing conversation and queue a continuation prompt. Pure execution tool: pass the exact destination provider, model, optional modeId/thinkingOptionId/providerOptions, and prompt.",
    input: switchAgentProviderInputSchema,
    async execute(input, { paseo }) {
      if (deps?.ensureSettingsReady) {
        const ready = await deps.ensureSettingsReady();
        if (!ready) {
          throw new Error("本机智能路由配置尚未就绪，暂不允许执行跨引擎切换。");
        }
      }

      const targetServerId = input.serverId?.trim() || null;
      const messageId = `${BOT_SWITCH_MESSAGE_PREFIX}${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;

      const selfServerId = await paseo.hosts
        .list()
        .then((directory) => directory.self?.serverId ?? null)
        .catch(() => null);

      const enforceLocalPolicy = async () => {
        const disabledFamilies = deps?.getConfig?.().cluster.disabledFamilies;
        if (!disabledFamilies || disabledFamilies.length === 0) return;
        const meta = deps?.usageCache
          ? await deps.usageCache.getProviderMeta().catch(() => [])
          : [];
        const metaUnavailable = deps?.usageCache?.peekProviderMetaUnavailable() ?? false;
        const targetFamily = resolveKnownFamilyOrFailClosed(
          input.provider,
          meta,
          metaUnavailable,
        );
        if (targetFamily === null) {
          throw new Error(
            `本机配置元数据暂不可读，无法确认目标槽位「${input.provider}」是否属于禁用引擎族，已拒绝切换。`,
          );
        }
        if (isFamilyDisabled(targetFamily, disabledFamilies)) {
          throw new Error(
            `本机策略已禁用 ${targetFamily} 引擎族，拒绝将对话切换至「${input.provider}」。`,
          );
        }
      };

      if (!targetServerId || (selfServerId !== null && targetServerId === selfServerId)) {
        await enforceLocalPolicy();
      } else {
        // Check target host's authoritative policy for cross-host switches (or when selfServerId is unknown).
        if (selfServerId === null) {
          await enforceLocalPolicy();
        }
        const remoteHealth = await fetchRemoteHealth(targetServerId);
        if (!remoteHealth) {
          throw new Error(
            `无法确认目标主机「${targetServerId}」的权威策略与能力状态，已拒绝切换至「${input.provider}」。`,
          );
        }
        if (remoteHealth.disabledFamilies.length > 0) {
          const remoteFamily =
            remoteHealth.providerFamilies[input.provider] ?? inferBaseFamilyFromId(input.provider);
          if (
            isFamilyDisabled(remoteFamily, remoteHealth.disabledFamilies) ||
            (remoteFamily === "other" && !remoteHealth.availableProviders.includes(input.provider))
          ) {
            throw new Error(
              `目标主机「${remoteHealth.label}」策略已禁用 ${remoteFamily} 引擎族，拒绝切换至「${input.provider}」。`,
            );
          }
        }
      }
      if (input.expectedJobId) {
        const remote =
          targetServerId && targetServerId !== selfServerId
            ? await paseo.hosts.client(targetServerId)
            : null;
        try {
          if (!(await liveDelegation(remote ?? paseo, input.agentId, input.expectedJobId, Date.now()))) {
            return {
              text: "The quota handoff has ended.",
              structuredContent: { ok: false, skipped: true },
            };
          }
        } finally {
          if (remote) await remote.dispose();
        }
      }
      await switchAgentProviderInPlace({
        agentId: input.agentId,
        provider: input.provider,
        model: input.model,
        modeId: input.modeId ?? null,
        thinkingOptionId: input.thinkingOptionId ?? null,
        providerOptions: input.providerOptions ?? null,
        text: input.prompt,
        messageId,
        serverId: targetServerId,
      });

      return {
        text: `Switched agent ${input.agentId}${targetServerId ? ` on ${targetServerId}` : ""} in-place to ${input.provider}/${input.model} and queued continuation prompt.`,
        structuredContent: {
          ok: true,
          agentId: input.agentId,
          serverId: targetServerId ?? selfServerId,
          provider: input.provider,
          model: input.model,
          messageId,
        },
      };
    },
  });
}
