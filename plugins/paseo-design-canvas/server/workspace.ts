import { lstat } from "node:fs/promises";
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
import { externalStorageKey, normalizeWorkspacePath, type ResolvedStorage, resolveStorageLocation } from "./paths";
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

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fallbackProjectName(
  projectDisplayName: string | null | undefined,
  workspaceName: string | null | undefined,
  directory: string,
): string {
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

/**
 * Checks that a directory path matches the deterministic external storageKey prefix when validating
 * orphaned external storage bindings (so tampered canvas.json cannot point an external folder at
 * an unrelated repo or agent).
 */
async function directoryMatchesStorageKey(directory: string, storageKey: string): Promise<boolean> {
  const normalized = await normalizeWorkspacePath(directory);
  const expectedKey = externalStorageKey(normalized);
  return storageKey === expectedKey || storageKey.startsWith(`${expectedKey}-`);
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
  // Bind an external storageKey to an active workspace ONLY when daemon workspace matches BOTH
  // the verified storageKey (or recorded workspaceId + directory consistency).
  if (initial.workspaceId || initial.workspaceRoot) {
    const active = await listWorkspaces(paseo).catch(() => [] as WorkspaceEntry[]);
    const normalizedRecorded = initial.workspaceRoot ? await normalizeWorkspacePath(initial.workspaceRoot) : null;
    for (const ws of active) {
      const wsDirNorm = await normalizeWorkspacePath(ws.directory);
      const keyMatch = await directoryMatchesStorageKey(ws.directory, input.storageKey);
      const idMatch = Boolean(initial.workspaceId && ws.id === initial.workspaceId);
      const dirMatch = Boolean(normalizedRecorded && wsDirNorm === normalizedRecorded);
      if ((idMatch && (dirMatch || keyMatch)) || (keyMatch && dirMatch)) {
        return { ...initial, readOnly: false, workspaceId: ws.id, workspaceRoot: ws.directory, meta: ws };
      }
    }
  }
  return initial;
}

/** Lists live non-archived interactive agents in a workspace (paginated so older workspaces aren't truncated). */
export async function listWorkspaceAgents(paseo: PaseoApi, workspaceId: string): Promise<WorkspaceAgentSummary[]> {
  const out: WorkspaceAgentSummary[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 5; page += 1) {
    const result = await paseo.agents.list({
      sort: [{ key: "updated_at", direction: "desc" }],
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    for (const entry of result.entries) {
      const agent = entry.agent;
      if (agent.workspaceId !== workspaceId || agent.archivedAt || agent.internal || agent.background || seen.has(agent.id)) {
        continue;
      }
      seen.add(agent.id);
      out.push({
        id: agent.id,
        title: agent.title?.trim() || `${agent.provider}${agent.model ? `/${agent.model}` : ""}`,
        provider: agent.provider,
        model: agent.model ?? null,
        status: agent.status,
        updatedAt: agent.updatedAt ?? null,
      });
    }
    cursor = result.pageInfo.nextCursor ?? undefined;
    if (!result.pageInfo.hasMore || !cursor) break;
  }
  return out;
}

/**
 * Verifies that a daemon agent genuinely belongs to the design's workspace/directory before
 * inspecting or restoring it. When both workspaceId and workspaceRoot are known, BOTH must agree
 * (and for orphaned external storage, the agent's cwd must also match the external storageKey).
 */
export async function verifyAgentOwnership(
  agent: { workspaceId: string | null; cwd: string | null; internal?: boolean; background?: boolean },
  expected: { workspaceId?: string | null; workspaceRoot?: string | null; storageKey?: string | null },
): Promise<boolean> {
  if (agent.internal || agent.background) return false;
  if (!expected.workspaceId && !expected.workspaceRoot) return false;

  const hasIdCheck = Boolean(expected.workspaceId && agent.workspaceId);
  const idMatches = hasIdCheck ? agent.workspaceId === expected.workspaceId : false;

  const hasDirCheck = Boolean(expected.workspaceRoot && agent.cwd);
  let dirMatches = false;
  if (hasDirCheck) {
    const [expectedNorm, agentNorm] = await Promise.all([
      normalizeWorkspacePath(expected.workspaceRoot!),
      normalizeWorkspacePath(agent.cwd!),
    ]);
    dirMatches = expectedNorm === agentNorm;
  }

  // If an orphaned external storageKey is being verified, the agent's cwd MUST cryptographically match it.
  if (expected.storageKey) {
    if (!agent.cwd || !(await directoryMatchesStorageKey(agent.cwd, expected.storageKey))) {
      return false;
    }
  }

  // If both ID and directory are present on both sides, require BOTH to agree (no mismatch bypass).
  if (hasIdCheck && hasDirCheck) return idMatches && dirMatches;
  if (hasIdCheck) return idMatches;
  if (hasDirCheck) return dirMatches;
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
    }
  | {
      state: "error";
      agentId: string;
      message: string;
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
 * Inspects the agent recorded for a historical design.
 * Returns `"error"` (instead of `"missing"`) when the daemon probe fails or times out, so Design Home
 * never accidentally auto-creates a duplicate session during a transient daemon hiccup.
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
    storageKey: storage.readOnly ? storage.storageKey : null,
  };

  if (recorded?.agentId) {
    // 1. Fast path via standard Paseo SDK for an already-live agent.
    try {
      const refreshed = await paseo.agents.ref(recorded.agentId).refresh();
      const agent = refreshed?.agent ?? null;
      if (
        agent &&
        !agent.archivedAt &&
        agent.workspaceId &&
        (await verifyAgentOwnership(
          { workspaceId: agent.workspaceId, cwd: agent.cwd, internal: agent.internal, background: agent.background },
          expected,
        ))
      ) {
        return {
          state: "active",
          agentId: agent.id,
          workspaceId: agent.workspaceId,
          title: agent.title?.trim() || recorded.title || agent.provider,
          provider: agent.provider,
          model: agent.model ?? null,
        };
      }
    } catch {
      // Fall through to local daemon IPC lookup for archived agents or richer state.
    }

    // 2. Authoritative local daemon lookup: distinguishes not-found vs archived vs transient error.
    let fetched: { agent: DaemonAgentRecord | null; features: DaemonFeatures };
    try {
      fetched = await deps.fetchLocalAgentRecord(recorded.agentId);
    } catch (error) {
      return {
        state: "error",
        agentId: recorded.agentId,
        message: describe(error),
      };
    }

    const { agent, features } = fetched;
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
  }

  // Distinguish verified active workspace IDs from historical IDs recorded in canvas.json so
  // designs from archived/removed workspaces route to the orphaned recovery / read-only preview flow.
  const activeWorkspaceId =
    !storage.readOnly && storage.workspaceId && (await isWorkspaceActive(paseo, storage.workspaceId))
      ? storage.workspaceId
      : null;
  const fallbackAgentId = activeWorkspaceId
    ? await findFallbackAgent(paseo, activeWorkspaceId, storage.workspaceRoot).catch(() => null)
    : null;
  return {
    state: "missing",
    workspaceId: activeWorkspaceId,
    directory: storage.workspaceRoot,
    fallbackAgentId,
  };
}

/**
 * Restores an archived session (and its workspace if archived) after strictly verifying:
 * 1. `canvas.json` has a recorded binding for `slug` matching `agentId`.
 * 2. The daemon's agent snapshot is owned by this design's workspace/storageKey.
 * 3. The agent (or its workspace) is actually archived.
 * 4. After restore, the live daemon agent and workspace are re-verified before updating `canvas.json`.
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
  if (!recorded || recorded.agentId !== agentId) {
    throw new Error(`Agent ${agentId} is not a recorded session for design "${slug}"`);
  }

  const expected = {
    workspaceId: storage.workspaceId ?? recorded.workspaceId ?? null,
    workspaceRoot: storage.workspaceRoot,
    storageKey: storage.readOnly ? storage.storageKey : null,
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

  const wsActive = await isWorkspaceActive(paseo, targetWorkspaceId);
  if (!agent.archivedAt && targetWorkspaceId && wsActive) {
    // Already active: return directly without mutating or duplicating.
    return { agentId: agent.id, workspaceId: targetWorkspaceId, restoredInPlace: true };
  }

  if (targetWorkspaceId && !wsActive) {
    await deps.restoreLocalWorkspace(targetWorkspaceId);
    cache.delete(targetWorkspaceId);
  } else if (!targetWorkspaceId) {
    const opened = await paseo.workspaces.open({ cwd: targetCwd });
    targetWorkspaceId = opened.id;
  }

  const restored = agent.archivedAt
    ? await deps.unarchiveOrResumeLocalAgent({
        agentId: agent.id,
        workspaceId: targetWorkspaceId,
        cwd: targetCwd,
        persistence: agent.persistence,
        labels: { [ENABLED_LABEL]: "true" },
      })
    : { agentId: agent.id, restoredInPlace: true };

  // Re-verify live restored agent & workspace ownership before writing back to canvas.json.
  const verified = await paseo.agents.ref(restored.agentId).refresh();
  const liveAgent = verified?.agent;
  if (!liveAgent || liveAgent.archivedAt) {
    throw new Error(`Restored session ${restored.agentId} is not active on the host`);
  }
  const finalWorkspaceId = liveAgent.workspaceId ?? targetWorkspaceId;
  const liveWs = await workspaceInfo(paseo, finalWorkspaceId);
  if (
    !(await verifyAgentOwnership(
      { workspaceId: finalWorkspaceId, cwd: liveAgent.cwd, internal: liveAgent.internal, background: liveAgent.background },
      { workspaceId: finalWorkspaceId, workspaceRoot: liveWs.directory, storageKey: storage.readOnly ? storage.storageKey : null },
    ))
  ) {
    throw new Error("Restored agent workspace verification failed");
  }

  await store.rememberDesignAgent(
    storage.storageRoot,
    slug,
    {
      agentId: restored.agentId,
      workspaceId: finalWorkspaceId,
      title: liveAgent.title ?? agent.title ?? undefined,
      provider: liveAgent.provider,
      model: liveAgent.model ?? undefined,
      updatedAt: Date.now(),
    },
    {
      workspaceId: liveWs.id,
      workspaceRoot: liveWs.directory,
      project: liveWs.project,
      workspaceName: liveWs.name,
    },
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
  const latest = entries
    .map((entry) => entry.agent)
    .find((candidate) => !candidate.internal && !candidate.background && Boolean(candidate.model));
  if (latest?.model) {
    return {
      provider: `${latest.provider}/${latest.model}`,
      ...(latest.currentModeId ? { modeId: latest.currentModeId } : {}),
    };
  }
  const snap = await paseo.providers.snapshot().catch(() => null);
  const providers = snap?.entries ?? [];
  for (const entry of providers) {
    if (!entry.enabled || !entry.models?.length) continue;
    const picked = entry.models.find((m) => m.isDefault) ?? entry.models[0];
    if (picked?.id) {
      return { provider: `${entry.provider}/${picked.id}` };
    }
  }
  throw new Error("No available AI model is configured on this host to start a new design session.");
}

/**
 * Creates a brand-new canvas-enabled agent for a design and updates `canvas.json` provenance.
 * Never accepts arbitrary caller-supplied directories: for orphaned external canvases, ONLY rebinds
 * when the recorded `workspaceRoot` exists on disk as a real directory matching `storageKey`.
 */
export async function createDesignAgent(
  paseo: PaseoApi,
  storage: ResolvedStorage,
  slug: string,
): Promise<{ agentId: string; workspaceId: string }> {
  let workspaceId = storage.workspaceId;

  if (storage.readOnly || !workspaceId) {
    const directory = storage.workspaceRoot;
    if (!directory) {
      throw new Error("Cannot create a new session: the design has no verified workspace directory");
    }
    if (storage.storageKey && !(await directoryMatchesStorageKey(directory, storage.storageKey))) {
      throw new Error("Refusing to rebind orphaned design: recorded directory does not match storage identity");
    }
    const info = await lstat(directory).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Original workspace directory is no longer available on disk: ${directory}`);
    }
    const opened = await paseo.workspaces.open({ cwd: directory });
    workspaceId = opened.id;
  }

  const wsMeta = await workspaceInfo(paseo, workspaceId);
  const read = await store.readManifest(storage.storageRoot, slug);
  const title = read.manifest?.title ? `Design: ${read.manifest.title}` : `Design: ${slug}`;
  const config = await defaultAgentConfig(paseo);
  const created = await paseo.workspaces.ref(workspaceId).agents.create({
    config,
    title,
    labels: { [ENABLED_LABEL]: "true" },
  });
  const refreshed = await created.refresh().catch(() => null);
  const liveAgent = refreshed?.agent;

  await store.rememberDesignAgent(
    storage.storageRoot,
    slug,
    {
      agentId: created.id,
      workspaceId: wsMeta.id,
      title: liveAgent?.title ?? title,
      provider: liveAgent?.provider ?? config.provider.split("/")[0],
      model: liveAgent?.model ?? config.provider.split("/")[1],
      updatedAt: Date.now(),
    },
    {
      workspaceId: wsMeta.id,
      workspaceRoot: wsMeta.directory,
      project: wsMeta.project,
      workspaceName: wsMeta.name,
    },
  );

  return { agentId: created.id, workspaceId: wsMeta.id };
}
