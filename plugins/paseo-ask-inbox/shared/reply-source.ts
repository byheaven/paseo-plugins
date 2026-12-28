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
    list?(options: { includeBackground: true; page: { limit: number } }): Promise<{
      entries: readonly { agent: ReplyParent }[];
    }>;
  };
}

interface ReplyHost extends AgentReader {
  hosts: {
    list(): Promise<{ self?: { serverId: string } | null }>;
    client(serverId: string): Promise<AgentReader & { dispose(): Promise<void> }>;
  };
}

const PARENT_LOOKUP_TIMEOUT_MS = 2_000;
const PARENT_BATCH_THRESHOLD = 8;

async function withinLookupDeadline<T>(lookup: Promise<T>, timeoutMs = PARENT_LOOKUP_TIMEOUT_MS) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookup,
      new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function createReplySourceResolver(
  paseo: ReplyHost,
  hostServerId: string | null,
  options: {
    entries?: readonly { agent: ReplyParent }[];
    candidates?: readonly { agent: ReplyParent }[];
    connectedClient?: (serverId: string) => AgentReader | null;
  } = {},
) {
  const local = new Map(options.entries?.map(({ agent }) => [agent.id, agent]));
  // Share reads only within a scan so an unavailable parent is retried on the next one.
  const pending = new Map<string, Promise<ReplyParent | null | undefined>>();
  const targets = new Map<string, Set<string>>();
  const remotes = new Map<string, Promise<Awaited<ReturnType<typeof openRemote>> | null>>();
  const owned = new Set<ReturnType<ReplyHost["hosts"]["client"]>>();
  let disposed = false;
  for (const { agent } of options.candidates ?? []) {
    const link = extractParentAgentLink(agent);
    if (!agent.workspaceId || !link?.parentServerId || link.parentServerId === hostServerId) continue;
    const ids = targets.get(link.parentServerId) ?? new Set<string>();
    ids.add(link.parentAgentId);
    targets.set(link.parentServerId, ids);
  }

  async function openRemote(serverId: string) {
    let reader = options.connectedClient?.(serverId);
    if (!reader) {
      const opening = paseo.hosts.client(serverId);
      owned.add(opening);
      reader = await opening;
    }
    const parents = new Map<string, ReplyParent>();
    const ids = targets.get(serverId);
    // Bound prefetch to one active page. Archived and otherwise missing parents need exact reads.
    if (!disposed && ids && ids.size >= PARENT_BATCH_THRESHOLD && reader.agents.list) {
      const page = await withinLookupDeadline(
        reader.agents.list({ includeBackground: true, page: { limit: 200 } }),
        PARENT_LOOKUP_TIMEOUT_MS / 2,
      );
      for (const { agent } of page?.entries ?? []) {
        if (ids.has(agent.id)) parents.set(agent.id, agent);
      }
    }
    return { reader, parents };
  }

  function dispose() {
    disposed = true;
    // A timed-out connection may finish opening after the scan has returned.
    for (const opening of owned) void opening.then(client => client.dispose()).catch(() => {});
    owned.clear();
  }

  async function lookup(id: string, remoteServerId: string | null) {
    if (!remoteServerId) return (await paseo.agents.ref(id).refresh())?.agent;
    if (disposed) return;
    if (!remotes.has(remoteServerId)) {
      remotes.set(remoteServerId, withinLookupDeadline(openRemote(remoteServerId)));
    }
    const remote = await remotes.get(remoteServerId);
    if (!remote || disposed) return;
    return remote.parents.get(id) ?? (await remote.reader.agents.ref(id).refresh())?.agent;
  }

  // null means a known child. undefined means no verdict until the next scan.
  async function resolve(agent: SameWorkspaceChildCandidate) {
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
      if (!pending.has(key)) pending.set(key, withinLookupDeadline(lookup(id, remote)));
      parent = await pending.get(key);
    }
    if (!parent) return undefined;
    if (parent.id !== id || !residentBot(parent)) return null;
    if (!remote && (!parent.workspaceId || parent.workspaceId === agent.workspaceId)) return null;
    return link;
  }
  return { resolve, dispose };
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
  const resolver = createReplySourceResolver(paseo, local, { connectedClient });
  const source = await resolver.resolve(agent).finally(resolver.dispose);
  return source === undefined ? Boolean(previouslyVerifiedQuestion(agent, tracked)) : source !== null;
}
