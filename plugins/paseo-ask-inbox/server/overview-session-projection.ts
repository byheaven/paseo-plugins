import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { labelToken } from "../shared/label-guards";
import {
  OVERVIEW_BACKLOG_LABEL_KEY,
  OVERVIEW_DISPATCH_LABEL_KEY,
} from "../shared/project-overview";

type Paseo = PluginHandlerContext["paseo"];

export interface ProjectedLiveSession {
  readonly serverId: string;
  readonly agentId: string;
  readonly title: string;
  readonly status: "initializing" | "idle" | "running" | "needs_input" | "error" | "closed";
  readonly archived: boolean;
  readonly updatedAt?: string;
  readonly backlogId?: string;
  readonly dispatchId?: string;
}

const MAX_SCAN_PAGES = 5;
const PAGE_LIMIT = 200;

// Only a display hint. An exact key wins and conflicting aliases give no hint.
function projectionLabel(labels: Record<string, string>, key: string): string | undefined {
  if (Object.hasOwn(labels, key)) return labelToken(labels[key]) || undefined;
  let match: string | undefined;
  for (const [name, value] of Object.entries(labels)) {
    if (labelToken(name) !== key) continue;
    const token = labelToken(value);
    if (!token) continue;
    if (match && match !== token) return undefined;
    match = token;
  }
  return match;
}

function mapAgentStatus(agent: {
  readonly status?: string | null;
  readonly requiresAttention?: boolean | null;
  readonly pendingPermissions?: readonly unknown[] | null;
}): ProjectedLiveSession["status"] {
  if (agent.requiresAttention === true || (agent.pendingPermissions?.length ?? 0) > 0) {
    return "needs_input";
  }
  switch (agent.status) {
    case "initializing":
    case "idle":
    case "running":
    case "error":
    case "closed":
      return agent.status;
    default:
      return "idle";
  }
}

/**
 * B4: Independent lightweight session projection across connected hosts.
 * Never inherits Inbox pending-only filters and NEVER infers business closure from archive/close/offline.
 */
export async function collectSessionProjection(paseo: Paseo): Promise<{
  readonly byBacklogId: Map<string, ProjectedLiveSession>;
  readonly byDispatchId: Map<string, ProjectedLiveSession>;
  readonly bySessionRef: Map<string, ProjectedLiveSession>;
}> {
  const byBacklogId = new Map<string, ProjectedLiveSession>();
  const byDispatchId = new Map<string, ProjectedLiveSession>();
  const bySessionRef = new Map<string, ProjectedLiveSession>();

  const directory = await paseo.hosts.list().catch(() => null);
  const selfServerId = directory?.self?.serverId ?? "local";

  const scanHost = async (api: Pick<Paseo, "agents">, serverId: string) => {
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < MAX_SCAN_PAGES; pageIndex += 1) {
      const page = await api.agents
        .list({
          includeBackground: true,
          sort: [{ key: "updated_at", direction: "desc" }],
          page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
        })
        .catch(() => null);
      if (!page) break;

      for (const entry of page.entries) {
        const agent = entry.agent as {
          id: string;
          title?: string | null;
          status?: string | null;
          archivedAt?: string | null;
          updatedAt?: string | null;
          requiresAttention?: boolean | null;
          pendingPermissions?: readonly unknown[] | null;
          labels?: Record<string, string> | null;
        };
        const labels = agent.labels ?? {};
        const backlogId = projectionLabel(labels, OVERVIEW_BACKLOG_LABEL_KEY);
        const dispatchId = projectionLabel(labels, OVERVIEW_DISPATCH_LABEL_KEY);
        const projected: ProjectedLiveSession = {
          serverId,
          agentId: agent.id,
          title: (agent.title?.trim() || agent.id.slice(0, 8)).slice(0, 120),
          status: mapAgentStatus(agent),
          archived: Boolean(agent.archivedAt),
          ...(agent.updatedAt ? { updatedAt: agent.updatedAt } : {}),
          ...(backlogId ? { backlogId } : {}),
          ...(dispatchId ? { dispatchId } : {}),
        };
        bySessionRef.set(`${serverId}/${agent.id}`, projected);
        if (backlogId && !byBacklogId.has(backlogId)) {
          byBacklogId.set(backlogId, projected);
        }
        if (dispatchId && !byDispatchId.has(dispatchId)) {
          byDispatchId.set(dispatchId, projected);
        }
      }

      if (!page.pageInfo?.hasMore || !page.pageInfo.nextCursor) break;
      cursor = page.pageInfo.nextCursor;
    }
  };

  await scanHost(paseo, selfServerId);

  const remoteHosts = (directory?.hosts ?? []).filter(
    (h) => h.enabled && h.status === "online" && h.serverId && h.serverId !== selfServerId,
  );
  await Promise.all(
    remoteHosts.map(async (host) => {
      const serverId = host.serverId!;
      const remote = await paseo.hosts.client(serverId).catch(() => null);
      if (!remote) return;
      try {
        await scanHost(remote, serverId);
      } finally {
        await remote.dispose().catch(() => {});
      }
    }),
  );

  return { byBacklogId, byDispatchId, bySessionRef };
}
