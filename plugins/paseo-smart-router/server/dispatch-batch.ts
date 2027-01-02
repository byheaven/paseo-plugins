import { defineAgentTool, type AgentToolContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { isHiddenHelperAgent } from "../shared/bot-identity";
import type { HostHealthSnapshot } from "../shared/cluster";
import type { SmartRouterConfig } from "../shared/settings";
import type { ClusterHealthCollector } from "./cluster-health";
import type { CooldownStore } from "./cooldown-store";
import { resolveHostRoute } from "./omp-auth";
import type { ProviderStatusCollector } from "./provider-status";
import { hasBatchAccess } from "./session-adapters";
import type { SmartRouterUsageCache } from "./usage-cache";
import { buildSmartRouterCatalogInput } from "./virtual-provider";

const batchItem = z.strictObject({
  provider: z.string().min(1),
  serverId: z.string().min(1).optional(),
  detached: z.boolean().optional(),
  foreground: z.boolean().optional().describe("Only an explicitly interactive task can request foreground execution."),
  unattended: z.boolean().optional().describe("Defaults to true regardless of parent attachment."),
  title: z.string().optional(),
  initialPrompt: z.string().optional(),
});

const inputSchema = z.strictObject({
  mode: z.enum(["preflight", "dispatch"]),
  includeAgents: z.boolean().optional().describe("Include active agents in this workspace."),
  agentProvider: z.string().min(1).optional().describe("Include active agents matching this exact provider ID."),
  items: z.array(batchItem).min(1).max(8).optional(),
}).refine(input => (input.mode === "dispatch") === Boolean(input.items), {
  message: "Only dispatch requires items (1–8).",
});

interface Dependencies {
  getConfig: () => SmartRouterConfig;
  isSettingsUsable: () => boolean;
  usageCache: SmartRouterUsageCache;
  cooldownStore: CooldownStore;
  providerStatus: ProviderStatusCollector;
  clusterHealth: ClusterHealthCollector;
}

function routeWinners(deps: Dependencies, config: SmartRouterConfig) {
  const { usageSnapshot, displayCredits } = deps.usageCache.peekUsageForDisplay();
  const { hostProviders, ...catalog } = buildSmartRouterCatalogInput({ ...deps, config, nowMs: Date.now() });
  if (usageSnapshot.isExpired || !hostProviders.snapshotLoaded || catalog.providerMetaUnavailable) return null;
  return config.routes.flatMap(route => {
    const result = resolveHostRoute({
      ...catalog,
      ...displayCredits,
      route,
      reports: usageSnapshot.reports,
      catalog: hostProviders.catalog,
      policy: config.policy,
      providerControls: config.providerControls,
      availableProviders: hostProviders.availableProviders,
      disabledProviders: hostProviders.disabledProviders,
      disabledFamilies: config.cluster.disabledFamilies,
      requireHealthy: true,
      strictNoCreditsBurn: true,
    });
    if (!result.ok) return [];
    const { provider, model } = result.winner;
    return [{ id: route.id, provider, model }];
  });
}

async function activeAgents(ctx: AgentToolContext, workspaceId: string, provider?: string) {
  const page = await ctx.paseo.agents.list({
    scope: "active", includeBackground: false, filter: { workspaceId, includeArchived: false },
    page: { limit: 200 }, signal: ctx.signal, timeout: 3_000,
  });
  const agents = page.entries.flatMap(({ agent }) => {
    if (agent.workspaceId !== workspaceId || agent.archivedAt || agent.background || isHiddenHelperAgent(agent)) return [];
    if (provider && agent.provider !== provider) return [];
    if (agent.status !== "running" && agent.status !== "initializing" && !agent.activeTurn) return [];
    return [{ id: agent.id, provider: agent.provider, status: agent.status }];
  });
  return { agents, more: page.pageInfo?.hasMore === true };
}

function compactSnapshot(
  hosts: HostHealthSnapshot[],
  routes: ReturnType<typeof routeWinners>,
  page: Awaited<ReturnType<typeof activeAgents>> | null | undefined,
) {
  const pools = hosts.map(host =>
    host.state === "ready" && host.eligibleForOffload && (!host.isSelf || routes !== null)
      ? host.readySubscriptionPools.map(pool => pool.provider) : [],
  );
  const summary = hosts.map((host, index) => ({
    serverId: host.serverId,
    self: host.isSelf || undefined,
    state: host.state,
    cpuCores: host.headroom ? Math.floor(host.headroom.cpuCores * 10) / 10 : null,
    memoryGiB: host.headroom ? Math.floor(host.headroom.memoryGiB * 10) / 10 : null,
    worktree: host.worktree?.status,
    running: host.runningAgents,
    pools: pools[index].slice(0, 1),
  }));
  const snapshot = {
    hosts: [] as typeof summary,
    routes: routes ? [] as typeof routes : null,
    agents: page === null ? null : page && [] as typeof page.agents,
    truncated: page?.more ?? false,
  };
  // Interleave sections so a long agent list cannot crowd out route winners or host readings.
  let bytes = Buffer.byteLength(JSON.stringify(snapshot));
  function append<T>(list: T[] | null | undefined, entry: T | undefined) {
    if (!list || !entry) return;
    const extra = Buffer.byteLength(JSON.stringify(entry)) + Number(list.length > 0);
    if (bytes + extra >= 2_000) {
      snapshot.truncated = true;
      return;
    }
    list.push(entry);
    bytes += extra;
  }
  const rows = Math.max(summary.length, routes?.length ?? 0, page?.agents.length ?? 0);
  for (let i = 0; i < rows; i++) {
    append(snapshot.hosts, summary[i]);
    append(snapshot.routes, routes?.[i]);
    append(snapshot.agents, page?.agents[i]);
  }
  for (const [i, providers] of pools.entries()) {
    if (!snapshot.hosts.includes(summary[i])) continue;
    for (const provider of providers.slice(1)) append(summary[i].pools, provider);
  }
  return JSON.stringify(snapshot);
}

const DENIED = "[SR:DISPATCH_UNAUTHORIZED]";

export function createDispatchBatchTool(deps: Dependencies) {
  return defineAgentTool({
    name: "dispatch_batch",
    title: "Check capacity and routing before delegating work",
    description:
      "Use mode preflight for a single read-only snapshot of live host headroom, healthy subscription pools, " +
      "local route winners and optional active agents in your workspace. Null means unavailable. " +
      "For a detailed host report use get_cluster_routing_status. Dispatch is unavailable on this SDK.",
    input: inputSchema,
    async execute(input, ctx) {
      // AgentToolContext uses the plugin service client. Plugin tools require workspace.write, but
      // workspaces.create needs workspace.manage. Neither a parent ID nor a stamp grants that scope.
      if (input.mode === "dispatch") {
        return {
          isError: true,
          structuredContent: {
            items: input.items!.map(item => {
              const kind = item.foreground === true && item.unattended !== true ? "foreground" : "unattended";
              return {
                status: "rejected",
                error: `${DENIED} Paseo 0.23.3 cannot verify caller workspace.manage scope for ${kind} batch creation. Nothing launched.`,
              };
            }),
          },
        };
      }
      const { agent, paseo, signal } = ctx;
      const denied = { isError: true, text: `${DENIED} Preflight requires a live, eligible caller in its own workspace.` };
      if (!agent.id || !agent.workspaceId || agent.parentAgentId !== null || !hasBatchAccess(agent) || signal.aborted) {
        return denied;
      }
      const workspaceId = agent.workspaceId;
      const unavailable = { isError: true, text: "Preflight unavailable. Recheck caller and host connectivity." };
      let timedOut = false;
      const read = async () => {
        const live = (await paseo.agents.ref(agent.id).refresh())?.agent;
        if (!live || live.id !== agent.id || live.workspaceId !== workspaceId || live.archivedAt ||
            live.status === "closed" || !hasBatchAccess(live) || !deps.isSettingsUsable()) return denied;
        if (signal.aborted || timedOut) return unavailable;
        const config = deps.getConfig();
        const [{ hosts }, page] = await Promise.all([
          deps.clusterHealth.sampleHosts({
            paseo, config, usageCache: deps.usageCache, cooldownStore: deps.cooldownStore,
            refresh: true, nowMs: Date.now(),
          }),
          input.includeAgents || input.agentProvider
            ? activeAgents(ctx, workspaceId, input.agentProvider).catch(() => null) : undefined,
        ]);
        if (signal.aborted || timedOut || !deps.isSettingsUsable()) return unavailable;
        return { text: compactSnapshot(hosts, routeWinners(deps, deps.getConfig()), page) };
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          read().catch(() => unavailable),
          new Promise<typeof unavailable>(resolve => {
            timer = setTimeout(() => {
              timedOut = true;
              resolve(unavailable);
            }, 12_000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  });
}
