import {
  defineAgentTool,
  type AgentToolDefinition,
  type PluginHandlerContext,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import { clusterWorkloadSchema, recommendClusterHost } from "../shared/cluster";
import { providerBaseFamilySchema } from "../shared/provider-family";
import type { SmartRouterConfig } from "../shared/settings";
import type { ClusterHealthCollector } from "./cluster-health";
import type { CooldownStore } from "./cooldown-store";
import type { SmartRouterUsageCache } from "./usage-cache";

const clusterRoutingToolInputSchema = z.object({
  workload: clusterWorkloadSchema
    .default("heavy_non_claude")
    .describe(
      "Workload class: 'heavy_non_claude' (builds, simulators, parallel exploration, cross-family reviews), 'lightweight' (vault/docs/quick triage), or 'claude_only'.",
    ),
  requiredBaseFamily: providerBaseFamilySchema
    .optional()
    .describe("Optional required provider family (e.g. 'codex', 'claude', 'better-paseo-antigravity')."),
  requiredProvider: z
    .string()
    .min(1)
    .max(96)
    .optional()
    .describe("Optional exact provider ID required on the destination host."),
  refresh: z
    .boolean()
    .optional()
    .describe("Also refresh provider metadata. Hardware and worktree status are always sampled live."),
});

export function createClusterRoutingTool(deps: {
  getConfig: () => SmartRouterConfig;
  usageCache: SmartRouterUsageCache;
  cooldownStore: CooldownStore;
  clusterHealth: ClusterHealthCollector;
  stateEpoch?: { instanceId: string; currentEpoch: () => number };
  wrapRemoteHosts?: (paseo: PluginHandlerContext["paseo"]) => PluginHandlerContext["paseo"];
}): AgentToolDefinition {
  return defineAgentTool({
    name: "get_cluster_routing_status",
    title: "Inspect host headroom, worktree readiness and recommended execution host",
    description:
      "On-demand read-only cluster probe across connected Paseo hosts: returns live CPU, available memory, disk and worktree readiness, running agents, measured CI usage and headroom, optional local resource lock states, ready providers, and the recommended destination serverId with automatic fallback.",
    input: clusterRoutingToolInputSchema,
    async execute(input, { paseo }) {
      const api = deps.wrapRemoteHosts ? deps.wrapRemoteHosts(paseo) : paseo;
      const status = await deps.clusterHealth.collectClusterStatus({
        paseo: api,
        config: deps.getConfig(),
        usageCache: deps.usageCache,
        cooldownStore: deps.cooldownStore,
        refresh: input.refresh ?? true,
        stateEpoch: deps.stateEpoch,
      });

      const recommendation = recommendClusterHost({
        hosts: status.hosts,
        selfServerId: status.selfServerId,
        workload: input.workload,
        requiredBaseFamily: input.requiredBaseFamily ?? null,
        requiredProvider: input.requiredProvider ?? null,
      });

      const hostLines = status.hosts.map((h) => {
        const mem =
          typeof h.availableMemoryGiB === "number"
            ? `${h.availableMemoryGiB.toFixed(1)}/${h.totalMemoryGiB?.toFixed(0) ?? "?"}GiB free`
            : "mem ?";
        const cpu = typeof h.cpuBusyPct === "number" ? `CPU ${h.cpuBusyPct}%` : "CPU ?";
        const agents =
          typeof h.runningAgents === "number" ? `running ${h.runningAgents}` : "running ?";
        const tree = h.worktree;
        const storage = `worktree ${tree?.status ?? "unknown"}` +
          (tree?.freeDiskGiB != null ? ` (${tree.freeDiskGiB}GiB free)` : "");
        const room = h.headroom;
        const jobs = room?.processCpuCores == null || room.processRssGiB == null
          ? "process load unknown"
          : `matched jobs ${room.processCpuCores.toFixed(1)} cores, ${room.processRssGiB.toFixed(1)}GiB RSS`;
        const providers =
          h.availableProviders.length > 0 ? h.availableProviders.join(", ") : "none";
        const notableLocks = (h.resourceLocks ?? [])
          .filter((lock) => lock.state === "busy" || lock.state === "unreadable")
          .map((lock) =>
            lock.state === "busy"
              ? `${lock.name} (busy${lock.ageSeconds !== null ? `, ${lock.ageSeconds}s` : ""})`
              : `${lock.name} (unreadable)`,
          );
        const locksSegment = notableLocks.length > 0 ? ` | locks: ${notableLocks.join(", ")}` : "";
        return `- ${h.label} (${h.serverId}${h.isSelf ? ", self" : ""}): ${h.state} — ${h.reason} | ${cpu}, ${mem}, ${agents} | ${jobs} | ${storage}${locksSegment} | providers: ${providers}`;
      });

      const text = [
        `Recommended host for ${input.workload}: ${recommendation.recommendedLabel ?? "none"} (${recommendation.recommendedServerId ?? "n/a"}) — ${recommendation.reason}`,
        ...hostLines,
      ].join("\n");

      return {
        text,
        structuredContent: {
          generatedAt: status.generatedAt,
          selfServerId: status.selfServerId,
          recommendation,
          hosts: status.hosts,
        },
      };
    },
  });
}
