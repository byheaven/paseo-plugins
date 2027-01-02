import type { PluginAgentSnapshot, PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import { useAgents, useWorkspaces, type AgentRef } from "@getpaseo/plugin/client";
import { useCallback, useMemo } from "react";
import {
  buildWorkspaceOwnershipIndex,
  resolveAgentOwnerBotKey,
  resolveWorkspaceOwnerBot,
  type AgentOwnershipHint,
} from "../shared/bot-ownership";
import type { BotClientSummary } from "../shared/bots";
import {
  isVisibleSidebarWorkspace,
  resolveWorkspaceWork,
  type WorkspaceActivityByHost,
  type WorkspaceWork,
} from "../shared/workspace-sidebar-groups";
import { cycleNextBot, selectBotSlot, type BotNavigationSurface } from "./bot-navigation";
import type { DerivedCrossHostBots } from "./bot-store";
import { visibleMember } from "./engine-icon";
import { ASK_INBOX_ACTIONS, BOT_SLOTS, useOptionalActionHandler } from "./inbox-actions";

/** The host looks agents up by `hostId` and `id`, so an agent it has not listed yet has a ref too. */
export function agentRefFor(serverId: string, agentId: string): AgentRef {
  return { kind: "agent", key: JSON.stringify([serverId, agentId]), hostId: serverId, id: agentId };
}

export type BotThreadKind = "main" | "topic" | "history";

export function botThreadKind(
  bot: Pick<BotClientSummary, "mainAgentId" | "sideTopicAgentIds" | "historyAgentIds">,
  agentId: string,
): BotThreadKind | null {
  if (bot.mainAgentId === agentId) return "main";
  if (bot.sideTopicAgentIds.includes(agentId)) return "topic";
  return bot.historyAgentIds.includes(agentId) ? "history" : null;
}

const RUNNING_AGENTS_QUERY = {
  where: (agent: PluginAgentSnapshot) =>
    agent.status === "running" || agent.status === "initializing",
};

export function useRunningAgentKeys(): ReadonlySet<string> {
  const running = useAgents(RUNNING_AGENTS_QUERY);
  return useMemo(() => new Set(running.map((ref) => `${ref.hostId}:${ref.id}`)), [running]);
}

const IDENTITY_KEY = /^(ask-inbox\.bot|personal-assistants\.|bot-identity\.|paseo-bots\.|paseo\.parent-)/;

function identityEntries<Value>(record: Readonly<Record<string, Value>> | null | undefined) {
  return Object.fromEntries(
    Object.entries(record ?? {}).filter(([key]) => IDENTITY_KEY.test(key)),
  );
}

// A collection query returns refs only. The group key carries the few fields that decide
// ownership, so status and usage updates leave the result identical.
function ownershipGroupKey(agent: PluginAgentSnapshot): string {
  const hint: AgentOwnershipHint = {
    hostId: agent.hostId,
    id: agent.id,
    workspaceId: agent.workspaceId,
    parentAgentId: agent.parentAgentId,
    labels: identityEntries(agent.labels),
    metadata: identityEntries(agent.metadata),
  };
  return JSON.stringify(hint);
}

const AGENT_HINTS_QUERY = { groupBy: ownershipGroupKey };
const NO_AGENT_HINTS_QUERY = { where: () => false, groupBy: ownershipGroupKey };

export interface ActiveBotOwnerDetail {
  readonly botKey: string | null;
  readonly isFallback: boolean;
}

export interface BotOwnership {
  /** The owner of a workspace, or null for a Bot's own workspace and for one not synced yet. */
  taskWorkspaceOwner(hostId: string, workspaceId: string): string | null;
  /** The Bot to select when this agent or workspace is shown. Null while neither is synced. */
  activeOwner(input: {
    readonly hostId: string;
    readonly agentId?: string | null;
    readonly workspaceId?: string | null;
  }): string | null;
  /** Same as activeOwner, also indicating whether ownership came only from the primary-Bot fallback. */
  activeOwnerDetail(input: {
    readonly hostId: string;
    readonly agentId?: string | null;
    readonly workspaceId?: string | null;
  }): ActiveBotOwnerDetail;
}

const EMPTY_GROUPS: readonly { key: string; items: readonly { hostId: string; id: string }[] }[] = [];

export function useBotOwnership(bots: DerivedCrossHostBots): BotOwnership {
  const hintGroups =
    typeof useAgents === "function"
      ? // oxlint-disable-next-line react/rules-of-hooks -- the app either has this hook or not
        useAgents(bots.hasAnyBot ? AGENT_HINTS_QUERY : NO_AGENT_HINTS_QUERY)
      : EMPTY_GROUPS;
  const index = useMemo(
    () =>
      buildWorkspaceOwnershipIndex({
        bots: bots.bots,
        agents: hintGroups.map((group) => JSON.parse(group.key) as AgentOwnershipHint),
        rulesByHost: bots.rulesByHost,
      }),
    [bots.bots, bots.rulesByHost, hintGroups],
  );
  const ownersQuery = useMemo(
    () => ({
      groupBy: (workspace: PluginWorkspaceSnapshot) => {
        const owner = resolveWorkspaceOwnerBot(workspace, index);
        return JSON.stringify([
          owner.ownerBotKey,
          owner.isContainerWorkspace,
          owner.reason === "primary-fallback",
        ]);
      },
    }),
    [index],
  );
  const ownerGroups =
    // oxlint-disable-next-line react/rules-of-hooks -- the app either has this hook or not
    typeof useWorkspaces === "function" ? useWorkspaces(ownersQuery) : EMPTY_GROUPS;

  return useMemo(() => {
    const owners = new Map<string, { botKey: string | null; container: boolean; fallback: boolean }>();
    for (const group of ownerGroups) {
      const [botKey, container, fallback] = JSON.parse(group.key) as [
        string | null,
        boolean,
        boolean,
      ];
      for (const ref of group.items) {
        owners.set(`${ref.hostId}:${ref.id}`, { botKey, container, fallback });
      }
    }
    const resolveDetail = ({
      hostId,
      agentId,
      workspaceId,
    }: {
      readonly hostId: string;
      readonly agentId?: string | null;
      readonly workspaceId?: string | null;
    }): ActiveBotOwnerDetail => {
      const agent = agentId ? index.agentByKey.get(`${hostId}:${agentId}`) : undefined;
      const direct = agentId ? index.botKeyByAgentKey.get(`${hostId}:${agentId}`) : undefined;
      if (direct) return { botKey: direct, isFallback: false };
      const knownWorkspaceId = workspaceId ?? agent?.workspaceId;
      const fromWorkspace = knownWorkspaceId
        ? owners.get(`${hostId}:${knownWorkspaceId}`)
        : undefined;
      if (fromWorkspace?.botKey) {
        return { botKey: fromWorkspace.botKey, isFallback: fromWorkspace.fallback };
      }
      if (!agent) return { botKey: null, isFallback: false };
      const resolved = resolveAgentOwnerBotKey(agent, null, index);
      return {
        botKey: resolved,
        isFallback: Boolean(resolved && resolved === index.primaryBotKey),
      };
    };
    return {
      taskWorkspaceOwner(hostId, workspaceId) {
        const owner = owners.get(`${hostId}:${workspaceId}`);
        return owner && !owner.container ? owner.botKey : null;
      },
      activeOwner(input) {
        return resolveDetail(input).botKey;
      },
      activeOwnerDetail: resolveDetail,
    };
  }, [index, ownerGroups]);
}

export function useMemberWorkByWorkspace(): ReadonlyMap<string, WorkspaceWork> {
  // A plain collection of refs stays identical across status-only changes.
  const running = useAgents({
    where: agent => (agent.status === "running" || agent.status === "initializing") && visibleMember(agent),
    groupBy: agent => agent.workspace.key,
  });
  const waiting = useAgents({
    where: agent => agent.backgroundWork?.count > 0 && visibleMember(agent),
    groupBy: agent => agent.workspace.key,
  });
  return useMemo(() => {
    const work = new Map<string, WorkspaceWork>();
    for (const group of waiting) work.set(group.key, "waiting");
    for (const group of running) work.set(group.key, "running");
    return work;
  }, [running, waiting]);
}

/** Running workspaces by owning Bot, counted like the selected Bot's own 运行中 section. */
export function useRunningWorkspaceCounts(
  ownership: BotOwnership,
  memberWork: ReadonlyMap<string, WorkspaceWork>,
  activity: WorkspaceActivityByHost,
): ReadonlyMap<string, number> {
  const query = useMemo(() => {
    const owner = (workspace: PluginWorkspaceSnapshot) =>
      ownership.taskWorkspaceOwner(workspace.hostId, workspace.id);
    return {
      where: (workspace: PluginWorkspaceSnapshot) =>
        isVisibleSidebarWorkspace(workspace) &&
        owner(workspace) !== null &&
        resolveWorkspaceWork(
          { ...workspace, memberWork: memberWork.get(workspace.ref.key) },
          activity,
        ) !== null,
      groupBy: (workspace: PluginWorkspaceSnapshot) => owner(workspace) ?? "",
    };
  }, [ownership, memberWork, activity]);
  const groups = useWorkspaces(query);
  return useMemo(() => new Map(groups.map((group) => [group.key, group.items.length])), [groups]);
}

/** Runs the Bot shortcuts with this surface's own tab navigation while it is mounted. */
export function useBotShortcuts(surface: BotNavigationSurface, enabled: boolean): void {
  const next = useCallback(async () => {
    await cycleNextBot(surface);
  }, [surface]);
  useOptionalActionHandler(ASK_INBOX_ACTIONS.botNext, next, { enabled });
  for (const slot of BOT_SLOTS) {
    // oxlint-disable-next-line react/rules-of-hooks -- BOT_SLOTS is a constant tuple
    useOptionalActionHandler(
      ASK_INBOX_ACTIONS[`botSlot${slot}`],
      async () => {
        await selectBotSlot(slot, surface);
      },
      { enabled },
    );
  }
}
