import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { AgentRecordObject } from "../shared/design";
import { ENABLED_LABEL } from "../shared/prompts";
import type { WorkspaceAgentSummary } from "../shared/rpc";
import type { DesignCanvasConfig } from "../shared/settings";
import {
  type DaemonAgentRecord,
  type DaemonFeatures,
  fetchLocalAgentRecord,
  restoreLocalWorkspace,
  unarchiveOrResumeLocalAgent,
} from "./local-daemon-rpc";
import { normalizeWorkspacePath, type ResolvedStorage, resolveStorageLocation } from "./paths";
import * as store from "./store";

export type PaseoApi = PluginHandlerContext["paseo"];

const TTL_MS = 30_000;
const cache = new Map<string, { entry: WorkspaceEntry; at: number }>();

export interface WorkspaceEntry {
  id: string;
  directory: string;
  project: string;
  name: string;
}

function fallbackProjectName(projectDisplayName: string | null | undefined, workspaceName: string | null | undefined, directory: string): string {
  const cleanProject = projectDisplayName?.trim();
  if (cleanProject) return cleanProject;
  const cleanWorkspace = workspaceName?.trim();
  if (cleanWorkspace) return cleanWorkspace;
  return path.basename(directory) || directory;
}

/** Resolves a workspace's directory and display metadata from the daemon rather than trusting the client. */
export async function workspaceInfo(paseo: PaseoApi, workspaceId: string): Promise<WorkspaceEntry> {
  const cached = cache.get(workspaceId);
  if (cached && Date.now() - cached.at < TTL_MS) return cached.entry;
  const handle = paseo.workspaces.ref(workspaceId);
  const refreshed = await handle.refresh();
  const directory = refreshed?.workspaceDirectory ?? refreshed?.projectRootPath ?? handle.directory;
  if (!directory) throw new Error(`Workspace ${workspaceId} has no directory on this host`);
  const name = refreshed?.name ?? handle.name ?? path.basename(directory);
  const project = fallbackProjectName(refreshed?.projectDisplayName, name, directory);
  const entry: WorkspaceEntry = { id: workspaceId, directory, project, name };
  cache.set(workspaceId, { entry, at: Date.now() });
  return entry;
}

export async function workspaceRoot(paseo: PaseoApi, workspaceId: string): Promise<string> {
  return (await workspaceInfo(paseo, workspaceId)).directory;
}

/** Lists active non-background workspaces on this host, most recently active first. */
export async function listWorkspaces(paseo: PaseoApi): Promise<WorkspaceEntry[]> {
  const out: WorkspaceEntry[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const result = await paseo.workspaces.list({
      sort: [{ key: "activity_at", direction: "desc" }],
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    for (const workspace of result.entries) {
      if (workspace.archivingAt || workspace.background) continue;
      const directory = workspace.workspaceDirectory ?? workspace.projectRootPath;
      if (!directory || seen.has(workspace.id)) continue;
      seen.add(workspace.id);
      const name = workspace.name || path.basename(directory);
      const project = fallbackProjectName(workspace.projectDisplayName, name, directory);
      const entry: WorkspaceEntry = { id: workspace.id, directory, project, name };
      cache.set(workspace.id, { entry, at: Date.now() });
      out.push(entry);
    }
    cursor = result.pageInfo.nextCursor ?? undefined;
    if (!result.pageInfo.hasMore || !cursor) break;
  }
  return out;
}

/** Resolves either an active workspaceId or an orphaned external storageKey into a concrete storage root. */
export async function resolveRpcStorage(
  paseo: PaseoApi,
  input: { workspaceId?: string; storageKey?: string },
  config: DesignCanvasConfig,
): Promise<ResolvedStorage & { meta?: WorkspaceEntry }> {
  if (input.workspaceId) {
    const meta = await workspaceInfo(paseo, input.workspaceId);
    const resolved = await resolveStorageLocation({
      workspaceRoot: meta.directory,
      workspaceId: meta.id,
      config,
    });
    return { ...resolved, meta };
  }
  if (!input.storageKey) {
    throw new Error("Either workspaceId or storageKey is required");
  }
  const initial = await resolveStorageLocation({ storageKey: input.storageKey, config });
  // Check if an active workspace matches the stored workspaceId or normalized root; if so, bind it.
  if (initial.workspaceId || initial.workspaceRoot) {
    const active = await listWorkspaces(paseo).catch(() => [] as WorkspaceEntry[]);
    const normalizedRecorded = initial.workspaceRoot ? await normalizeWorkspacePath(initial.workspaceRoot) : null;
    for (const ws of active) {
      if (initial.workspaceId && ws.id === initial.workspaceId) {
        return { ...initial, readOnly: false, workspaceId: ws.id, workspaceRoot: ws.directory, meta: ws };
      }
      if (normalizedRecorded && (await normalizeWorkspacePath(ws.directory)) === normalizedRecorded) {
        return { ...initial, readOnly: false, workspaceId: ws.id, workspaceRoot: ws.directory, meta: ws };
      }
    }
  }
  return initial;
}

/** Lists live non-archived interactive agents in a workspace (for the cross-model send target selector). */
export async function listWorkspaceAgents(paseo: PaseoApi, workspaceId: string): Promise<WorkspaceAgentSummary[]> {
  const { entries } = await paseo.agents.list({
    sort: [{ key: "updated_at", direction: "desc" }],
    page: { limit: 200 },
  });
  return entries
    .map((entry) => entry.agent)
    .filter((agent) => agent.workspaceId === workspaceId && !agent.archivedAt && !agent.internal && !agent.background)
    .map((agent) => ({
      id: agent.id,
      title: agent.title?.trim() || `${agent.provider}${agent.model ? `/${agent.model}` : ""}`,
      provider: agent.provider,
      model: agent.model ?? null,
      status: agent.status,
      updatedAt: agent.updatedAt ?? null,
    }));
}

/**
 * Verifies that a daemon agent genuinely belongs to the design's workspace/directory before
 * inspecting or restoring it (prevents tampered `canvas.json` from restoring unrelated agents).
 */
export async function verifyAgentOwnership(
  agent: { workspaceId: string | null; cwd: string | null; internal?: boolean },
  expected: { workspaceId?: string | null; workspaceRoot?: string | null },
): Promise<boolean> {
  if (agent.internal) return false;
  if (expected.workspaceId && agent.workspaceId && agent.workspaceId === expected.workspaceId) {
    return true;
  }
  if (expected.workspaceRoot && agent.cwd) {
    const [expectedNorm, agentNorm] = await Promise.all([
      normalizeWorkspacePath(expected.workspaceRoot),
      normalizeWorkspacePath(agent.cwd),
    ]);
    if (expectedNorm === agentNorm) return true;
  }
  return false;
}

export interface AgentRestoreDeps {
  fetchLocalAgentRecord: (agentId: string) => Promise<{ agent: DaemonAgentRecord | null; features: DaemonFeatures }>;
  restoreLocalWorkspace: (workspaceId: string) => Promise<void>;
  unarchiveOrResumeLocalAgent: typeof unarchiveOrResumeLocalAgent;
}

const DEFAULT_RESTORE_DEPS: AgentRestoreDeps = {
  fetchLocalAgentRecord,
  restoreLocalWorkspace,
  unarchiveOrResumeLocalAgent,
};

export type InspectDesignAgentResult =
  | {
      state: "active";
      agentId: string;
      workspaceId: string;
      title: string;
      provider: string;
      model: string | null;
    }
  | {
      state: "archived";
      agentId: string;
      workspaceId: string | null;
      workspaceArchived: boolean;
      title: string;
      provider: string;
      model: string | null;
      archivedAt: string | null;
      canRestore: boolean;
      restoreReason: string | null;
    }
  | {
      state: "missing";
      workspaceId: string | null;
      directory: string | null;
      fallbackAgentId: string | null;
    };

async function findFallbackAgent(paseo: PaseoApi, workspaceId: string | null, directory: string | null): Promise<string | null> {
  if (!workspaceId && !directory) return null;
  const { entries } = await paseo.agents.list({
    sort: [{ key: "updated_at", direction: "desc" }],
    page: { limit: 200 },
  });
  const normDir = directory ? await normalizeWorkspacePath(directory) : null;
  const candidates = [];
  for (const { agent } of entries) {
    if (!agent.workspaceId || agent.archivedAt || agent.internal || agent.background) continue;
    const sameWs = workspaceId && agent.workspaceId === workspaceId;
    const sameDir = !sameWs && normDir && (await normalizeWorkspacePath(agent.cwd)) === normDir;
    if (sameWs || sameDir) candidates.push(agent);
  }
  const preferred =
    candidates.find((a) => a.workspaceId === workspaceId && a.labels[ENABLED_LABEL] === "true") ??
    candidates.find((a) => a.labels[ENABLED_LABEL] === "true") ??
    candidates.find((a) => a.workspaceId === workspaceId) ??
    candidates[0];
  return preferred?.id ?? null;
}

async function isWorkspaceActive(paseo: PaseoApi, workspaceId: string | null): Promise<boolean> {
  if (!workspaceId) return false;
  try {
    const ws = await paseo.workspaces.ref(workspaceId).refresh();
    return Boolean(ws && !ws.archivingAt);
  } catch {
    return false;
  }
}

/**
 * Inspects the agent recorded for a historical design so the Home screen can either jump right
 * into its live chat + right-side canvas, or prompt the user to restore an archived session vs start new.
 */
export async function inspectDesignAgent(
  paseo: PaseoApi,
  storage: ResolvedStorage,
  slug: string,
  deps: AgentRestoreDeps = DEFAULT_RESTORE_DEPS,
): Promise<InspectDesignAgentResult> {
  const agents = await store.readDesignAgents(storage.storageRoot).catch(() => ({} as Record<string, AgentRecordObject>));
  const recorded = agents[slug];
  const expected = {
    workspaceId: storage.workspaceId ?? recorded?.workspaceId ?? null,
    workspaceRoot: storage.workspaceRoot,
  };

  if (recorded?.agentId) {
    // 1. Check via standard Paseo SDK first for active or archived snapshot.
    try {
      const refreshed = await paseo.agents.ref(recorded.agentId).refresh();
      const agent = refreshed?.agent ?? null;
      if (agent && (await verifyAgentOwnership({ workspaceId: agent.workspaceId ?? null, cwd: agent.cwd, internal: agent.internal }, expected))) {
        if (!agent.archivedAt && agent.workspaceId) {
          return {
            state: "active",
            agentId: agent.id,
            workspaceId: agent.workspaceId,
            title: agent.title?.trim() || recorded.title || agent.provider,
            provider: agent.provider,
            model: agent.model ?? null,
          };
        }
      }
    } catch {
      // Archived agents may not refresh via standard SDK on some daemon builds; fall through to local daemon RPC.
    }

    // 2. Inspect full local daemon record (including archivedAt, persistence handle, and host capabilities).
    try {
      const { agent, features } = await deps.fetchLocalAgentRecord(recorded.agentId);
      if (agent && (await verifyAgentOwnership(agent, expected))) {
        const wsId = agent.workspaceId ?? expected.workspaceId;
        const wsActive = await isWorkspaceActive(paseo, wsId);
        if (!agent.archivedAt && wsId && wsActive) {
          return {
            state: "active",
            agentId: agent.id,
            workspaceId: wsId,
            title: agent.title?.trim() || recorded.title || agent.provider,
            provider: agent.provider,
            model: agent.model ?? null,
          };
        }
        const canRestore = Boolean(features.unarchiveAgent || agent.persistence);
        const restoreReason = canRestore
          ? null
          : "This host does not support in-place unarchive and the archived session has no resumable handle.";
        return {
          state: "archived",
          agentId: agent.id,
          workspaceId: wsId,
          workspaceArchived: Boolean(wsId && !wsActive),
          title: agent.title?.trim() || recorded.title || agent.provider,
          provider: agent.provider,
          model: agent.model ?? recorded.model ?? null,
          archivedAt: agent.archivedAt,
          canRestore,
          restoreReason,
        };
      }
    } catch {
      // Local daemon RPC unavailable or agent no longer exists on host; treat as missing.
    }
  }

  const fallbackAgentId = await findFallbackAgent(paseo, storage.workspaceId, storage.workspaceRoot).catch(() => null);
  return {
    state: "missing",
    workspaceId: storage.workspaceId,
    directory: storage.workspaceRoot,
    fallbackAgentId,
  };
}

/**
 * Restores an archived session (and its workspace if archived) after re-verifying ownership on the
 * daemon host. Never creates a silent duplicate session on timeout or failure.
 */
export async function restoreDesignAgent(
  paseo: PaseoApi,
  storage: ResolvedStorage,
  slug: string,
  agentId: string,
  deps: AgentRestoreDeps = DEFAULT_RESTORE_DEPS,
): Promise<{ agentId: string; workspaceId: string; restoredInPlace: boolean }> {
  const agents = await store.readDesignAgents(storage.storageRoot);
  const recorded = agents[slug];
  if (recorded && recorded.agentId !== agentId) {
    throw new Error(`Agent ${agentId} is not the recorded agent for design "${slug}"`);
  }

  const expected = {
    workspaceId: storage.workspaceId ?? recorded?.workspaceId ?? null,
    workspaceRoot: storage.workspaceRoot,
  };
  const { agent } = await deps.fetchLocalAgentRecord(agentId);
  if (!agent) {
    throw new Error(`Archived session ${agentId} could not be found on this host`);
  }
  if (!(await verifyAgentOwnership(agent, expected))) {
    throw new Error(`Refusing to restore agent ${agentId}: it does not belong to this design's workspace`);
  }

  let targetWorkspaceId = agent.workspaceId ?? expected.workspaceId;
  const targetCwd = agent.cwd ?? expected.workspaceRoot;
  if (!targetCwd) {
    throw new Error("Cannot restore session because the original workspace directory is unknown");
  }

  if (targetWorkspaceId && !(await isWorkspaceActive(paseo, targetWorkspaceId))) {
    await deps.restoreLocalWorkspace(targetWorkspaceId);
    cache.delete(targetWorkspaceId);
  } else if (!targetWorkspaceId) {
    const opened = await paseo.workspaces.open({ cwd: targetCwd });
    targetWorkspaceId = opened.id;
  }

  const restored = await deps.unarchiveOrResumeLocalAgent({
    agentId: agent.id,
    workspaceId: targetWorkspaceId,
    cwd: targetCwd,
    persistence: agent.persistence,
    labels: { [ENABLED_LABEL]: "true" },
  });

  // Re-query the daemon to verify the restored agent is genuinely live and resolve its real workspaceId.
  const verified = await paseo.agents.ref(restored.agentId).refresh();
  const liveAgent = verified?.agent;
  const finalWorkspaceId = liveAgent?.workspaceId ?? targetWorkspaceId;
  const wsMeta = await workspaceInfo(paseo, finalWorkspaceId).catch(() => null);

  await store.rememberDesignAgent(
    storage.storageRoot,
    slug,
    {
      agentId: restored.agentId,
      workspaceId: finalWorkspaceId,
      title: liveAgent?.title ?? agent.title ?? undefined,
      provider: liveAgent?.provider ?? agent.provider,
      model: liveAgent?.model ?? agent.model ?? undefined,
      updatedAt: Date.now(),
    },
    wsMeta
      ? {
          workspaceId: wsMeta.id,
          workspaceRoot: wsMeta.directory,
          project: wsMeta.project,
          workspaceName: wsMeta.name,
        }
      : { workspaceId: finalWorkspaceId, workspaceRoot: targetCwd },
  );

  return {
    agentId: restored.agentId,
    workspaceId: finalWorkspaceId,
    restoredInPlace: restored.restoredInPlace,
  };
}

async function defaultAgentConfig(paseo: PaseoApi): Promise<{ provider: string; modeId?: string }> {
  const { entries } = await paseo.agents.list({
    sort: [{ key: "created_at", direction: "desc" }],
    page: { limit: 20 },
  });
  const latest = entries.map((entry) => entry.agent).find((candidate) => !candidate.internal && !candidate.background);
  if (!latest) return { provider: "claude" };
  return {
    provider: latest.model ? `${latest.provider}/${latest.model}` : latest.provider,
    ...(latest.currentModeId ? { modeId: latest.currentModeId } : {}),
  };
}

/** Creates a brand-new canvas-enabled agent for a design and updates canvas.json provenance. */
export async function createDesignAgent(
  paseo: PaseoApi,
  storage: ResolvedStorage,
  slug: string,
  directoryOverride?: string,
): Promise<{ agentId: string; workspaceId: string }> {
  let workspaceId = storage.workspaceId;
  const directory = directoryOverride ?? storage.workspaceRoot;

  if (!workspaceId) {
    if (!directory) {
      throw new Error("Cannot create a new session: the design has no bound workspace or directory");
    }
    const opened = await paseo.workspaces.open({ cwd: directory });
    workspaceId = opened.id;
  }

  const read = await store.readManifest(storage.storageRoot, slug);
  const title = read.manifest?.title ? `Design: ${read.manifest.title}` : `Design: ${slug}`;
  const config = await defaultAgentConfig(paseo);
  const created = await paseo.workspaces.ref(workspaceId).agents.create({
    config,
    title,
    labels: { [ENABLED_LABEL]: "true" },
  });
  const wsMeta = await workspaceInfo(paseo, workspaceId).catch(() => null);
  const refreshed = await created.refresh().catch(() => null);
  const liveAgent = refreshed?.agent;

  await store.rememberDesignAgent(
    storage.storageRoot,
    slug,
    {
      agentId: created.id,
      workspaceId,
      title: liveAgent?.title ?? title,
      provider: liveAgent?.provider ?? config.provider.split("/")[0],
      model: liveAgent?.model ?? config.provider.split("/")[1],
      updatedAt: Date.now(),
    },
    wsMeta
      ? {
          workspaceId: wsMeta.id,
          workspaceRoot: wsMeta.directory,
          project: wsMeta.project,
          workspaceName: wsMeta.name,
        }
      : undefined,
  );

  return { agentId: created.id, workspaceId };
}
