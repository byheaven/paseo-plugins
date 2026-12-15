import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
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
    .describe("Bypass the 15s health cache and sample every online host immediately."),
});

export function createClusterRoutingTool(deps: {
  getConfig: () => SmartRouterConfig;
  usageCache: SmartRouterUsageCache;
  cooldownStore: CooldownStore;
  clusterHealth: ClusterHealthCollector;
  stateEpoch?: { instanceId: string; currentEpoch: () => number };
}): AgentToolDefinition {
  return defineAgentTool({
    name: "get_cluster_routing_status",
    title: "Inspect multi-host capacity, CI busy state, and recommended execution host",
    description:
      "On-demand read-only cluster probe across connected Paseo hosts: returns live CPU, available memory, free disk, running agents, configured busy-process/CI status, ready providers, and the recommended destination serverId with automatic fallback.",
    input: clusterRoutingToolInputSchema,
    async execute(input, { paseo }) {
      const status = await deps.clusterHealth.collectClusterStatus({
        paseo,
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
          typeof h.runningAgents === "number" ? `running ${h.runningAgents}/${h.maxRunningAgents}` : "running ?";
        const providers =
          h.availableProviders.length > 0 ? h.availableProviders.join(", ") : "none";
        return `- ${h.label} (${h.serverId}${h.isSelf ? ", self" : ""}): ${h.state} — ${h.reason} | ${cpu}, ${mem}, ${agents} | providers: ${providers}`;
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
