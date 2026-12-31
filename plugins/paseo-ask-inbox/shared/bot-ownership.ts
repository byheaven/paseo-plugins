import {
  botIdentityValue,
  botRefKey,
  type BotClientSummary,
  type HostBotsSnapshot,
} from "./bots";
import { identifyBot } from "./bot-identity";
import {
  extractParentAgentLink,
  findMatchingProjectRule,
} from "./project-classifier";
import type { ProjectGroupRule } from "./settings";

export interface ResolvedCrossHostBot {
  readonly key: string;
  readonly serverId: string;
  readonly hostLabel: string;
  readonly bot: BotClientSummary;
  readonly online: boolean;
  readonly canMutate: boolean;
}

export interface WorkspaceOwnershipSubject {
  readonly hostId: string;
  readonly id: string;
  readonly directory?: string | null;
  readonly projectRootPath?: string | null;
  readonly projectDisplayName?: string | null;
  readonly title?: string | null;
  readonly name?: string | null;
  readonly parentAgent?: { readonly hostId: string; readonly id: string } | null;
}

export interface AgentOwnershipHint {
  readonly hostId: string;
  readonly id: string;
  readonly workspaceId?: string | null;
  readonly parentAgentId?: string | null;
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly title?: string | null;
  readonly cwd?: string | null;
}

export interface WorkspaceOwnershipIndex {
  readonly bots: readonly ResolvedCrossHostBot[];
  readonly primaryBotKey: string | null;
  readonly botKeyByAgentKey: ReadonlyMap<string, string>;
  readonly botKeyByIdentityKey: ReadonlyMap<string, string>;
  readonly containerBotKeyByWorkspaceKey: ReadonlyMap<string, string>;
  readonly agentByKey: ReadonlyMap<string, AgentOwnershipHint>;
  readonly agentsByWorkspaceKey: ReadonlyMap<string, readonly AgentOwnershipHint[]>;
  readonly rulesByHost: ReadonlyMap<string, readonly ProjectGroupRule[]>;
  readonly allRules: readonly ProjectGroupRule[];
}

export interface WorkspaceOwnershipResult {
  readonly ownerBotKey: string | null;
  readonly isContainerWorkspace: boolean;
  readonly reason:
    | "container"
    | "parent-lineage"
    | "project-rule"
    | "bot-directory"
    | "repo-name"
    | "primary-fallback"
    | "no-bots";
}

function normalizePathForMatch(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function isInternalPluginDataDir(normalizedPath: string): boolean {
  return (
    normalizedPath.includes("/plugin-data/") ||
    normalizedPath.endsWith("/plugin-data") ||
    normalizedPath.includes("/.paseo/")
  );
}

function pathMatchesDirectory(candidate: string, root: string): boolean {
  if (!candidate || !root) return false;
  if (candidate === root) return true;
  return candidate.startsWith(`${root}/`);
}

function basenameLower(raw: string | null | undefined): string {
  const normalized = normalizePathForMatch(raw);
  if (!normalized) return "";
  const parts = normalized.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

export function buildCrossHostBotList(
  hosts: ReadonlyArray<{
    readonly serverId: string;
    readonly hostLabel: string;
    readonly online: boolean;
    readonly canMutate: boolean;
    readonly snapshot: HostBotsSnapshot | null;
  }>,
): ResolvedCrossHostBot[] {
  const seen = new Set<string>();
  const list: ResolvedCrossHostBot[] = [];

  for (const host of hosts) {
    const bots = host.snapshot?.bots ?? [];
    for (const bot of bots) {
      if (bot.archivedAtMs !== null) continue;
      const key = botRefKey(host.serverId, bot.id);
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({
        key,
        serverId: host.serverId,
        hostLabel: host.hostLabel || host.snapshot?.hostLabel || host.serverId,
        bot,
        online: host.online,
        canMutate: host.canMutate,
      });
    }
  }

  list.sort((a, b) => {
    if (a.bot.primary !== b.bot.primary) return a.bot.primary ? -1 : 1;
    if (a.bot.order !== b.bot.order) return a.bot.order - b.bot.order;
    if (a.bot.createdAtMs !== b.bot.createdAtMs) return a.bot.createdAtMs - b.bot.createdAtMs;
    const nameCmp = a.bot.name.localeCompare(b.bot.name, "zh-CN");
    if (nameCmp !== 0) return nameCmp;
    return a.key.localeCompare(b.key);
  });

  return list;
}

export function pickPrimaryBotKey(bots: readonly ResolvedCrossHostBot[]): string | null {
  if (bots.length === 0) return null;
  const onlinePrimary = bots.find((entry) => entry.bot.primary && entry.online);
  if (onlinePrimary) return onlinePrimary.key;
  const anyPrimary = bots.find((entry) => entry.bot.primary);
  if (anyPrimary) return anyPrimary.key;
  return bots[0]!.key;
}

export function buildWorkspaceOwnershipIndex(params: {
  readonly bots: readonly ResolvedCrossHostBot[];
  readonly agents: readonly AgentOwnershipHint[];
  readonly rulesByHost?: ReadonlyMap<string, readonly ProjectGroupRule[]>;
}): WorkspaceOwnershipIndex {
  const botKeyByAgentKey = new Map<string, string>();
  const botKeyByIdentityKey = new Map<string, string>();
  const containerBotKeyByWorkspaceKey = new Map<string, string>();

  for (const entry of params.bots) {
    const { serverId, bot, key } = entry;
    botKeyByIdentityKey.set(`${serverId}:${botIdentityValue(bot.id)}`, key);
    if (bot.workspaceId) {
      containerBotKeyByWorkspaceKey.set(`${serverId}:${bot.workspaceId}`, key);
    }
    if (bot.mainAgentId) {
      botKeyByAgentKey.set(`${serverId}:${bot.mainAgentId}`, key);
    }
    for (const topicId of bot.sideTopicAgentIds) {
      botKeyByAgentKey.set(`${serverId}:${topicId}`, key);
    }
    for (const histId of bot.historyAgentIds) {
      if (!botKeyByAgentKey.has(`${serverId}:${histId}`)) {
        botKeyByAgentKey.set(`${serverId}:${histId}`, key);
      }
    }
  }

  const agentByKey = new Map<string, AgentOwnershipHint>();
  const agentsByWorkspaceKey = new Map<string, AgentOwnershipHint[]>();
  for (const agent of params.agents) {
    const agentKey = `${agent.hostId}:${agent.id}`;
    agentByKey.set(agentKey, agent);
    if (agent.workspaceId) {
      const wsKey = `${agent.hostId}:${agent.workspaceId}`;
      const existing = agentsByWorkspaceKey.get(wsKey);
      if (existing) existing.push(agent);
      else agentsByWorkspaceKey.set(wsKey, [agent]);
    }
  }

  // An imported main session runs outside `bot.workspaceId`. Where it runs is still the Bot's own.
  for (const { serverId, bot, key } of params.bots) {
    const mainWorkspaceId = agentByKey.get(`${serverId}:${bot.mainAgentId}`)?.workspaceId;
    const wsKey = `${serverId}:${mainWorkspaceId}`;
    if (mainWorkspaceId && !containerBotKeyByWorkspaceKey.has(wsKey)) {
      containerBotKeyByWorkspaceKey.set(wsKey, key);
    }
  }

  const rulesByHost = params.rulesByHost ?? new Map<string, readonly ProjectGroupRule[]>();
  const allRules: ProjectGroupRule[] = [];
  const seenRuleKeys = new Set<string>();
  for (const list of rulesByHost.values()) {
    for (const rule of list) {
      if (seenRuleKeys.has(rule.key)) continue;
      seenRuleKeys.add(rule.key);
      allRules.push(rule);
    }
  }
  allRules.sort((a, b) => a.order - b.order);

  return {
    bots: params.bots,
    primaryBotKey: pickPrimaryBotKey(params.bots),
    botKeyByAgentKey,
    botKeyByIdentityKey,
    containerBotKeyByWorkspaceKey,
    agentByKey,
    agentsByWorkspaceKey,
    rulesByHost,
    allRules,
  };
}

function resolveAgentOwnBotKey(
  agent: AgentOwnershipHint,
  index: WorkspaceOwnershipIndex,
): string | null {
  const direct = index.botKeyByAgentKey.get(`${agent.hostId}:${agent.id}`);
  if (direct) return direct;
  const metaBotId = agent.metadata?.["ask-inbox.bot-id"];
  if (typeof metaBotId === "string" && metaBotId.trim()) {
    const candidate = botRefKey(agent.hostId, metaBotId.trim());
    if (index.bots.some((entry) => entry.key === candidate)) return candidate;
  }
  const identity = identifyBot({
    metadata: agent.metadata,
    labels: agent.labels,
    parentAgentId: agent.parentAgentId,
  });
  if (identity?.botId) {
    const byId = index.botKeyByIdentityKey.get(`${agent.hostId}:${identity.botId}`);
    if (byId) return byId;
    if (identity.source === "personal-assistants") {
      const paKey = botRefKey(agent.hostId, identity.botId);
      if (index.bots.some((entry) => entry.key === paKey)) return paKey;
    }
  }
  return null;
}

function traceParentLineageToBot(
  startHostId: string,
  startAgentId: string,
  index: WorkspaceOwnershipIndex,
): string | null {
  const visited = new Set<string>();
  let hostId = startHostId;
  let agentId = startAgentId;

  for (let hop = 0; hop < 4; hop += 1) {
    const key = `${hostId}:${agentId}`;
    if (visited.has(key)) return null;
    visited.add(key);

    const direct = index.botKeyByAgentKey.get(key);
    if (direct) return direct;

    const snapshot = index.agentByKey.get(key);
    if (!snapshot) return null;

    const own = resolveAgentOwnBotKey(snapshot, index);
    if (own) return own;

    const parent = extractParentAgentLink(snapshot);
    if (!parent) return null;
    hostId = parent.parentServerId || snapshot.hostId;
    agentId = parent.parentAgentId;
  }
  return null;
}

function matchBotByNameHint(
  hint: string,
  preferredHostId: string,
  bots: readonly ResolvedCrossHostBot[],
): string | null {
  const needle = hint.trim().toLowerCase();
  if (!needle) return null;
  const exact = bots.filter((entry) => entry.bot.name.trim().toLowerCase() === needle);
  if (exact.length === 1) return exact[0]!.key;
  if (exact.length > 1) {
    const onSameHost = exact.find((entry) => entry.serverId === preferredHostId);
    return (onSameHost ?? exact[0]!).key;
  }
  const partial = bots.filter((entry) => entry.bot.name.trim().toLowerCase().includes(needle));
  if (partial.length === 1) return partial[0]!.key;
  if (partial.length > 1) {
    const onSameHost = partial.find((entry) => entry.serverId === preferredHostId);
    return (onSameHost ?? partial[0]!).key;
  }
  return null;
}

export function resolveAgentOwnerBotKey(
  agent: AgentOwnershipHint,
  workspace: WorkspaceOwnershipSubject | null,
  index: WorkspaceOwnershipIndex,
): string | null {
  if (index.bots.length === 0) return null;
  const own = resolveAgentOwnBotKey(agent, index);
  if (own) return own;

  const parent = extractParentAgentLink(agent);
  if (parent) {
    const parentBot = traceParentLineageToBot(
      parent.parentServerId || agent.hostId,
      parent.parentAgentId,
      index,
    );
    if (parentBot) return parentBot;
  }

  if (workspace) {
    return resolveWorkspaceOwnerBot(workspace, index).ownerBotKey;
  }

  const rules = index.rulesByHost.get(agent.hostId) ?? index.allRules;
  const matchedRule = findMatchingProjectRule({
    cwd: agent.cwd,
    agentTitle: agent.title,
    rules,
  });
  if (matchedRule) {
    if (matchedRule.botId) {
      const targetId = matchedRule.botId.trim().toLowerCase();
      const byId =
        index.bots.find(
          (entry) =>
            entry.serverId === agent.hostId &&
            (entry.bot.id.toLowerCase() === targetId ||
              botIdentityValue(entry.bot.id).toLowerCase() === targetId),
        ) ??
        index.bots.find(
          (entry) =>
            entry.bot.id.toLowerCase() === targetId ||
            botIdentityValue(entry.bot.id).toLowerCase() === targetId,
        );
      if (byId) return byId.key;
    }
    if (matchedRule.botMatch) {
      const byName = matchBotByNameHint(matchedRule.botMatch, agent.hostId, index.bots);
      if (byName) return byName;
    }
    if (matchedRule.matchPrimaryBot && index.primaryBotKey) {
      return index.primaryBotKey;
    }
  }

  return index.primaryBotKey;
}

export function resolveWorkspaceOwnerBot(
  workspace: WorkspaceOwnershipSubject,
  index: WorkspaceOwnershipIndex,
): WorkspaceOwnershipResult {
  if (index.bots.length === 0) {
    return { ownerBotKey: null, isContainerWorkspace: false, reason: "no-bots" };
  }

  const wsKey = `${workspace.hostId}:${workspace.id}`;
  const containerOwner = index.containerBotKeyByWorkspaceKey.get(wsKey);
  if (containerOwner) {
    return { ownerBotKey: containerOwner, isContainerWorkspace: true, reason: "container" };
  }

  // 1. Direct parent Bot lineage (supports cross-host tasks spawned on remote hosts by a Bot).
  if (workspace.parentAgent) {
    const fromWsParent = traceParentLineageToBot(
      workspace.parentAgent.hostId,
      workspace.parentAgent.id,
      index,
    );
    if (fromWsParent) {
      return { ownerBotKey: fromWsParent, isContainerWorkspace: false, reason: "parent-lineage" };
    }
  }
  const members = index.agentsByWorkspaceKey.get(wsKey) ?? [];
  for (const member of members) {
    const own = resolveAgentOwnBotKey(member, index);
    if (own) {
      return { ownerBotKey: own, isContainerWorkspace: false, reason: "container" };
    }
    const parent = extractParentAgentLink(member);
    if (parent) {
      const fromParent = traceParentLineageToBot(
        parent.parentServerId || member.hostId,
        parent.parentAgentId,
        index,
      );
      if (fromParent) {
        return { ownerBotKey: fromParent, isContainerWorkspace: false, reason: "parent-lineage" };
      }
    }
  }

  // 2. Host/shared projectRules (botMatch or matchPrimaryBot).
  const candidateRules = [
    ...(index.rulesByHost.get(workspace.hostId) ?? []),
    ...index.allRules,
  ];
  const matchedRule = findMatchingProjectRule({
    cwd: workspace.projectRootPath || workspace.directory,
    projectName: workspace.projectDisplayName,
    workspaceTitle: workspace.title || workspace.name,
    rules: candidateRules,
  });
  if (matchedRule) {
    if (matchedRule.botId) {
      const targetId = matchedRule.botId.trim().toLowerCase();
      const byId =
        index.bots.find(
          (entry) =>
            entry.serverId === workspace.hostId &&
            (entry.bot.id.toLowerCase() === targetId ||
              botIdentityValue(entry.bot.id).toLowerCase() === targetId),
        ) ??
        index.bots.find(
          (entry) =>
            entry.bot.id.toLowerCase() === targetId ||
            botIdentityValue(entry.bot.id).toLowerCase() === targetId,
        );
      if (byId) {
        return { ownerBotKey: byId.key, isContainerWorkspace: false, reason: "project-rule" };
      }
    }
    if (matchedRule.botMatch) {
      const byMatch = matchBotByNameHint(matchedRule.botMatch, workspace.hostId, index.bots);
      if (byMatch) {
        return { ownerBotKey: byMatch, isContainerWorkspace: false, reason: "project-rule" };
      }
    }
    if (matchedRule.matchPrimaryBot && index.primaryBotKey) {
      return { ownerBotKey: index.primaryBotKey, isContainerWorkspace: false, reason: "project-rule" };
    }
  }

  // 3. Explicit Bot project directories or projectMatch hints (excluding internal plugin-data dirs).
  const wsDir = normalizePathForMatch(workspace.directory);
  const wsRoot = normalizePathForMatch(workspace.projectRootPath);
  const wsBase = basenameLower(workspace.projectDisplayName || workspace.projectRootPath || workspace.directory);

  for (const entry of index.bots) {
    const configuredDir = normalizePathForMatch(entry.bot.workspaceDir);
    if (configuredDir && !isInternalPluginDataDir(configuredDir)) {
      if (
        (wsRoot && pathMatchesDirectory(wsRoot, configuredDir)) ||
        (wsDir && pathMatchesDirectory(wsDir, configuredDir))
      ) {
        return { ownerBotKey: entry.key, isContainerWorkspace: false, reason: "bot-directory" };
      }
    }
    for (const rawHint of entry.bot.projectMatch) {
      const hint = normalizePathForMatch(rawHint);
      if (!hint) continue;
      if (hint.includes("/")) {
        if (
          (wsRoot && (pathMatchesDirectory(wsRoot, hint) || wsRoot.includes(hint))) ||
          (wsDir && (pathMatchesDirectory(wsDir, hint) || wsDir.includes(hint)))
        ) {
          return { ownerBotKey: entry.key, isContainerWorkspace: false, reason: "bot-directory" };
        }
      } else if (wsBase && wsBase === hint) {
        return { ownerBotKey: entry.key, isContainerWorkspace: false, reason: "bot-directory" };
      }
    }
  }

  // 4. Exact case-insensitive repo/project name match against non-primary Bots first, then any Bot.
  if (wsBase) {
    const exactBot =
      index.bots.find((entry) => !entry.bot.primary && entry.bot.name.trim().toLowerCase() === wsBase) ??
      index.bots.find((entry) => entry.bot.name.trim().toLowerCase() === wsBase);
    if (exactBot) {
      return { ownerBotKey: exactBot.key, isContainerWorkspace: false, reason: "repo-name" };
    }
  }

  // 5. Unmatched workspaces fall into the Primary Bot.
  return {
    ownerBotKey: index.primaryBotKey,
    isContainerWorkspace: false,
    reason: "primary-fallback",
  };
}
