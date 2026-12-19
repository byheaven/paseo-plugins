import { residentBot } from "./bot-identity";
import {
  extractParentAgentLink,
  type SameWorkspaceChildCandidate,
} from "./project-classifier";
import type { InboxItem, TextQuestionInboxItem } from "./types";

interface ReplyParent {
  readonly id: string;
  readonly workspaceId?: string | null;
  readonly parentAgentId?: string | null;
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}

interface AgentReader {
  agents: {
    ref(id: string): { refresh(): Promise<{ agent: ReplyParent } | null> };
  };
}

interface ReplyHost extends AgentReader {
  hosts: {
    list(): Promise<{ self?: { serverId: string } | null }>;
    client(serverId: string): Promise<AgentReader & { dispose(): Promise<void> }>;
  };
}

const PARENT_LOOKUP_TIMEOUT_MS = 2_000;

export function createReplySourceResolver(
  paseo: ReplyHost,
  hostServerId: string | null,
  entries: readonly { agent: ReplyParent }[] = [],
  connectedClient?: (serverId: string) => AgentReader | null,
) {
  const local = new Map(entries.map(({ agent }) => [agent.id, agent]));
  // Share reads only within a scan so an unavailable parent is retried on the next one.
  const pending = new Map<string, ReturnType<typeof fetchParent>>();

  async function lookup(id: string, remoteServerId: string | null) {
    if (!remoteServerId) return (await paseo.agents.ref(id).refresh())?.agent;
    const connected = connectedClient?.(remoteServerId);
    if (connected) return (await connected.agents.ref(id).refresh())?.agent;
    const remote = await paseo.hosts.client(remoteServerId);
    try {
      return (await remote.agents.ref(id).refresh())?.agent;
    } finally {
      await remote.dispose().catch(() => {});
    }
  }

  async function fetchParent(id: string, remote: string | null) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        lookup(id, remote),
        new Promise<null>(resolve => {
          timer = setTimeout(() => resolve(null), PARENT_LOOKUP_TIMEOUT_MS);
        }),
      ]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  // null means a known child. undefined means no verdict until the next scan.
  return async (agent: SameWorkspaceChildCandidate) => {
    const link = extractParentAgentLink(agent);
    if (!link) return "standalone" as const;
    if (!agent.workspaceId) return null;
    if (link.parentServerId && !hostServerId) return undefined;
    const remote = link.parentServerId === hostServerId ? null : link.parentServerId;
    if (!remote && link.parentAgentId === agent.id) return null;
    const id = link.parentAgentId;
    let parent: ReplyParent | null | undefined = remote ? undefined : local.get(id);
    if (!parent) {
      const key = JSON.stringify([remote, id]);
      if (!pending.has(key)) pending.set(key, fetchParent(id, remote));
      parent = await pending.get(key);
    }
    if (!parent) return undefined;
    if (parent.id !== id || !residentBot(parent)) return null;
    if (!remote && (!parent.workspaceId || parent.workspaceId === agent.workspaceId)) return null;
    return link;
  };
}

export function previouslyVerifiedQuestion(
  agent: SameWorkspaceChildCandidate,
  prior: InboxItem | null | undefined,
): TextQuestionInboxItem | null {
  if (prior?.kind !== "text-question" || prior.agentId !== agent.id ||
      !agent.workspaceId || prior.workspaceId !== agent.workspaceId) return null;
  const link = extractParentAgentLink(agent);
  const verified = prior.replySource;
  if (!link || !verified || verified === "standalone") return null;
  return verified.parentServerId === link.parentServerId && verified.parentAgentId === link.parentAgentId
    ? prior : null;
}

export async function isUserFacingReply(
  paseo: ReplyHost,
  agent: SameWorkspaceChildCandidate,
  options: {
    hostServerId?: string;
    connectedClient?: (serverId: string) => AgentReader | null;
    tracked?: TextQuestionInboxItem | null;
  } = {},
) {
  const { hostServerId, connectedClient, tracked } = options;
  const link = extractParentAgentLink(agent);
  if (!link) return true;
  const local = hostServerId ?? (link.parentServerId
    ? (await paseo.hosts.list().catch(() => null))?.self?.serverId ?? null
    : null);
  const source = await createReplySourceResolver(paseo, local, [], connectedClient)(agent);
  return source === undefined ? Boolean(previouslyVerifiedQuestion(agent, tracked)) : source !== null;
}
