import { lstat } from "node:fs/promises";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { AgentRecordObject } from "../shared/design";
import { ENABLED_LABEL } from "../shared/prompts";
import type {
  LaunchModelOption,
  LaunchModelProviderGroup,
  WorkspaceAgentSummary,
  WorkspaceState,
} from "../shared/rpc";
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
  projectId: string | null;
  project: string;
  projectRootPath: string | null;
  projectKind: "git" | "non_git" | "directory" | null;
  name: string;
}

export interface ProjectEntry {
  projectId: string;
  displayName: string;
  rootPath: string;
  kind: "git" | "non_git" | "directory";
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
  const entry: WorkspaceEntry = {
    id: workspaceId,
    directory,
    projectId: refreshed?.projectId ?? handle.projectId ?? null,
    project,
    projectRootPath: refreshed?.projectRootPath ?? null,
    projectKind: refreshed?.projectKind ?? null,
    name,
  };
  cache.set(workspaceId, { entry, at: Date.now() });
  return entry;
}

export async function workspaceRoot(paseo: PaseoApi, workspaceId: string): Promise<string> {
  return (await workspaceInfo(paseo, workspaceId)).directory;
}

/** Lists registered Paseo projects on this host (including projects with 0 active workspaces). */
export async function listProjects(paseo: PaseoApi): Promise<ProjectEntry[]> {
  const projectsApi = (paseo as { projects?: { list?: (opts?: unknown) => Promise<{ projects?: unknown[]; entries?: unknown[] }> } }).projects;
  if (!projectsApi || typeof projectsApi.list !== "function") return [];
  try {
    const res = await projectsApi.list({});
    const rawList = Array.isArray(res?.projects)
      ? res.projects
      : Array.isArray(res?.entries)
        ? res.entries
        : [];
    const out: ProjectEntry[] = [];
    const seen = new Set<string>();
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const projectId = typeof rec.projectId === "string" ? rec.projectId : typeof rec.id === "string" ? rec.id : null;
      const rootPath =
        typeof rec.projectRootPath === "string"
          ? rec.projectRootPath
          : typeof rec.rootPath === "string"
            ? rec.rootPath
            : typeof rec.path === "string"
              ? rec.path
              : null;
      if (!projectId || !rootPath || seen.has(projectId)) continue;
      seen.add(projectId);
      const displayName =
        (typeof rec.projectDisplayName === "string" && rec.projectDisplayName.trim()) ||
        (typeof rec.displayName === "string" && rec.displayName.trim()) ||
        (typeof rec.name === "string" && rec.name.trim()) ||
        path.basename(rootPath) ||
        rootPath;
      const kindRaw = rec.projectKind ?? rec.kind;
      const kind: "git" | "non_git" | "directory" =
        kindRaw === "git" || kindRaw === "non_git" || kindRaw === "directory" ? kindRaw : "directory";
      out.push({ projectId, displayName, rootPath, kind });
    }
    return out;
  } catch {
    return [];
  }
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
      const entry: WorkspaceEntry = {
        id: workspace.id,
        directory,
        projectId: workspace.projectId ?? null,
        project,
        projectRootPath: workspace.projectRootPath ?? null,
        projectKind: workspace.projectKind ?? null,
        name,
      };
      cache.set(workspace.id, { entry, at: Date.now() });
      out.push(entry);
    }
    cursor = result.pageInfo?.nextCursor ?? undefined;
    if (!result.pageInfo?.hasMore || !cursor) break;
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
    if (input.storageKey) {
      const byKey = await resolveStorageLocation({ storageKey: input.storageKey, config });
      if (path.resolve(byKey.storageRoot) !== path.resolve(resolved.storageRoot)) {
        throw new Error(
          `Conflicting storage targets: workspace "${input.workspaceId}" does not match storageKey "${input.storageKey}"`,
        );
      }
    }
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
    cursor = result.pageInfo?.nextCursor ?? undefined;
    if (!result.pageInfo?.hasMore || !cursor) break;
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
      workspaceState: WorkspaceState;
      agentId: string;
      workspaceId: string;
      title: string;
      provider: string;
      model: string | null;
    }
  | {
      state: "archived";
      workspaceState: WorkspaceState;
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
      workspaceState: WorkspaceState;
      workspaceId: string | null;
      directory: string | null;
      fallbackAgentId: string | null;
    }
  | {
      state: "error";
      workspaceState: WorkspaceState;
      workspaceId: string | null;
      agentId: string;
      message: string;
    };

async function findFallbackAgent(paseo: PaseoApi, workspaceId: string | null, directory: string | null): Promise<string | null> {
  if (!workspaceId && !directory) return null;
  const { entries } = await paseo.agents.list({
    sort: [{ key: "updated_at", direction: "desc" }],
    page: { limit: 200 },
  });
  const normDir = !workspaceId && directory ? await normalizeWorkspacePath(directory) : null;
  const candidates = [];
  for (const { agent } of entries) {
    if (!agent.workspaceId || agent.archivedAt || agent.internal || agent.background) continue;
    // When a verified workspaceId is known, strictly stay inside that workspace (M1).
    if (workspaceId) {
      if (agent.workspaceId === workspaceId) candidates.push(agent);
    } else if (normDir && (await normalizeWorkspacePath(agent.cwd)) === normDir) {
      candidates.push(agent);
    }
  }
  const preferred =
    candidates.find((a) => a.labels[ENABLED_LABEL] === "true") ??
    candidates[0];
  return preferred?.id ?? null;
}

/** Explicitly distinguishes active vs archived/missing vs transient lookup failure (H7). */
async function probeWorkspaceState(paseo: PaseoApi, workspaceId: string | null): Promise<WorkspaceState> {
  if (!workspaceId) return "archived";
  try {
    const ws = await paseo.workspaces.ref(workspaceId).refresh();
    if (!ws) return "archived";
    return ws.archivingAt ? "archived" : "active";
  } catch (error) {
    const msg = describe(error).toLowerCase();
    if (/not found|unknown workspace|archived|does not exist/.test(msg)) return "archived";
    return "unknown";
  }
}

async function isWorkspaceActive(paseo: PaseoApi, workspaceId: string | null): Promise<boolean> {
  return (await probeWorkspaceState(paseo, workspaceId)) === "active";
}

/**
 * Inspects the agent recorded for a historical design.
 * Explicitly reports `workspaceState` (`"active" | "archived" | "unknown"`) so active workspaces
 * open directly without blocking on an archived birth session or transient IPC error (H7).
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
  const storageWorkspaceState: WorkspaceState =
    !storage.readOnly && storage.workspaceId
      ? await probeWorkspaceState(paseo, storage.workspaceId)
      : storage.workspaceId
        ? await probeWorkspaceState(paseo, storage.workspaceId)
        : "archived";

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
          workspaceState: "active",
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
        workspaceState: storageWorkspaceState,
        workspaceId: storageWorkspaceState === "active" ? storage.workspaceId : null,
        agentId: recorded.agentId,
        message: describe(error),
      };
    }

    const { agent, features } = fetched;
    if (agent && (await verifyAgentOwnership(agent, expected))) {
      const wsId = agent.workspaceId ?? expected.workspaceId;
      const wsState = await probeWorkspaceState(paseo, wsId);
      if (!agent.archivedAt && wsId && wsState === "active") {
        return {
          state: "active",
          workspaceState: "active",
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
        workspaceState: wsState,
        agentId: agent.id,
        workspaceId: wsId,
        workspaceArchived: Boolean(wsId && wsState !== "active"),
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
    !storage.readOnly && storage.workspaceId && storageWorkspaceState === "active" ? storage.workspaceId : null;
  const fallbackAgentId = activeWorkspaceId
    ? await findFallbackAgent(paseo, activeWorkspaceId, storage.workspaceRoot).catch(() => null)
    : null;
  return {
    state: "missing",
    workspaceState: activeWorkspaceId ? "active" : storageWorkspaceState,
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

/**
 * Verifies live via exact agent ID right before sending comments/tweaks (H11): ensures the target
 * still belongs to `workspaceId`, is not archived, is not internal/background, and is not closed.
 */
export async function verifyWorkspaceAgent(
  paseo: PaseoApi,
  workspaceId: string,
  agentId: string,
): Promise<{ valid: boolean; reason: string | null; agent: WorkspaceAgentSummary | null }> {
  try {
    const refreshed = await paseo.agents.ref(agentId).refresh();
    const agent = refreshed?.agent;
    if (!agent) {
      return { valid: false, reason: "Target conversation no longer exists.", agent: null };
    }
    if (agent.workspaceId !== workspaceId) {
      return { valid: false, reason: "Target conversation belongs to a different workspace.", agent: null };
    }
    if (agent.archivedAt) {
      return { valid: false, reason: "Target conversation has been archived.", agent: null };
    }
    if (agent.internal || agent.background) {
      return { valid: false, reason: "Target conversation is not an interactive session.", agent: null };
    }
    if (agent.status === "closed") {
      return { valid: false, reason: "Target conversation is closed.", agent: null };
    }
    return {
      valid: true,
      reason: null,
      agent: {
        id: agent.id,
        title: agent.title?.trim() || agent.provider,
        provider: agent.provider,
        model: agent.model ?? null,
        status: agent.status,
        updatedAt: agent.updatedAt ?? null,
      },
    };
  } catch (error) {
    return { valid: false, reason: describe(error), agent: null };
  }
}

const SMART_ROUTER_PROVIDER = "smart-router";
const SMART_ROUTER_METADATA_KEY = "smart-router.route";
/** Matches `plugins/paseo-smart-router/shared/settings.ts` route ID contract (including dots, H13). */
const SAFE_ROUTE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function splitProviderModel(value: string): { provider: string; model: string } | null {
  const trimmed = value.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash >= trimmed.length - 1) return null;
  return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) };
}

function hasSmartRouterProvenance(metadata: Record<string, unknown> | null | undefined): boolean {
  const raw = metadata?.[SMART_ROUTER_METADATA_KEY];
  return Boolean(raw && typeof raw === "object" && !Array.isArray(raw));
}

function readTrustedSmartRouterRouteId(metadata: Record<string, unknown> | null | undefined): string | null {
  const raw = metadata?.[SMART_ROUTER_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const routeId = (raw as Record<string, unknown>).routeId;
  if (typeof routeId !== "string" || !SAFE_ROUTE_ID_RE.test(routeId.trim())) return null;
  return routeId.trim();
}

function isSmartRouterModelUnavailable(model: { description?: string | null; label?: string | null }): boolean {
  const text = `${model.label ?? ""} ${model.description ?? ""}`.toLowerCase();
  return /unavailable|不可用|无可用|no healthy|exhausted|disabled/.test(text);
}

type InheritedLaunchResolution =
  | { kind: "ok"; option: LaunchModelOption }
  | { kind: "unavailable_route"; routeId: string | null; reason: string }
  | { kind: "none" };

/**
 * Shared provenance-aware launch resolver used by BOTH `listLaunchModels` (preview) AND
 * `resolveAgentCreateConfig` (actual create) so Smart Router sessions NEVER silently bypass routing
 * onto the previously selected concrete account/model (H13).
 */
function resolveInheritedFromAgent(
  agent: {
    provider: string;
    model?: string | null;
    currentModeId?: string | null;
    thinkingOptionId?: string | null;
    metadata?: Record<string, unknown> | null;
  },
  routeById: ReadonlyMap<string, LaunchModelOption>,
): InheritedLaunchResolution {
  const isSmartRouterSession =
    agent.provider === SMART_ROUTER_PROVIDER || hasSmartRouterProvenance(agent.metadata);
  if (isSmartRouterSession) {
    const routeId =
      readTrustedSmartRouterRouteId(agent.metadata) ??
      (agent.provider === SMART_ROUTER_PROVIDER && agent.model && SAFE_ROUTE_ID_RE.test(agent.model.trim())
        ? agent.model.trim()
        : null);
    if (routeId && routeById.has(routeId)) {
      const routeOpt = routeById.get(routeId)!;
      return {
        kind: "ok",
        option: {
          ...routeOpt,
          modeId: agent.currentModeId ?? null,
          thinkingOptionId: agent.thinkingOptionId ?? null,
        },
      };
    }
    return {
      kind: "unavailable_route",
      routeId,
      reason: routeId
        ? `Smart Router route "${routeId}" is unavailable. Choose another route or model from the selector before creating a new conversation.`
        : "Original Smart Router route could not be recovered. Choose a route or model explicitly from the selector.",
    };
  }

  if (agent.model) {
    return {
      kind: "ok",
      option: {
        value: `${agent.provider}/${agent.model}`,
        provider: agent.provider,
        model: agent.model,
        label: `${agent.provider}/${agent.model}`,
        description: null,
        isRoute: false,
        modeId: agent.currentModeId ?? null,
        thinkingOptionId: agent.thinkingOptionId ?? null,
      },
    };
  }
  return { kind: "none" };
}

function collectAvailableRoutes(
  snap: Awaited<ReturnType<PaseoApi["providers"]["snapshot"]>> | null,
): {
  routes: LaunchModelOption[];
  providers: LaunchModelProviderGroup[];
  routeById: Map<string, LaunchModelOption>;
} {
  const routes: LaunchModelOption[] = [];
  const providers: LaunchModelProviderGroup[] = [];
  const routeById = new Map<string, LaunchModelOption>();

  for (const entry of snap?.entries ?? []) {
    if (!entry.enabled || !entry.models?.length) continue;
    if (entry.status === "unavailable" || entry.status === "error") continue;
    const providerLabel = (entry as { label?: string }).label?.trim() || entry.provider;
    if (entry.provider === SMART_ROUTER_PROVIDER) {
      for (const m of entry.models) {
        if (!m.id || m.isSelectable === false || isSmartRouterModelUnavailable(m)) continue;
        const opt: LaunchModelOption = {
          value: `${SMART_ROUTER_PROVIDER}/${m.id}`,
          provider: SMART_ROUTER_PROVIDER,
          model: m.id,
          label: m.label?.trim() || m.id,
          description: m.description?.trim() ?? null,
          isRoute: true,
        };
        routes.push(opt);
        routeById.set(m.id, opt);
      }
      continue;
    }
    const models: LaunchModelOption[] = [];
    for (const m of entry.models) {
      if (!m.id || m.isSelectable === false) continue;
      models.push({
        value: `${entry.provider}/${m.id}`,
        provider: entry.provider,
        model: m.id,
        label: m.label?.trim() || m.id,
        description: m.description?.trim() ?? null,
        isRoute: false,
      });
    }
    if (models.length > 0) {
      providers.push({ provider: entry.provider, label: providerLabel, models });
    }
  }
  return { routes, providers, routeById };
}

/**
 * Lists enabled host launch options for creating a new design conversation:
 * - `inherited`: active left conversation's Smart Router route (if proven & available) or provider/model
 * - `routes`: available Smart Router routes
 * - `providers`: enabled native providers and their models
 */
export async function listLaunchModels(
  paseo: PaseoApi,
  workspaceId: string,
  activeLeftAgentId?: string | null,
): Promise<{
  inherited: LaunchModelOption | null;
  routes: LaunchModelOption[];
  providers: LaunchModelProviderGroup[];
}> {
  const [snap, agentsRes] = await Promise.all([
    paseo.providers.snapshot().catch(() => null),
    paseo.agents
      .list({ sort: [{ key: "updated_at", direction: "desc" }], page: { limit: 100 } })
      .catch(() => ({ entries: [] })),
  ]);

  const { routes, providers, routeById } = collectAvailableRoutes(snap);

  // Pick workspace-scoped source agent for inheritance (prefer explicit activeLeftAgentId in this workspace).
  const wsAgents = agentsRes.entries
    .map((e) => e.agent)
    .filter((a) => a.workspaceId === workspaceId && !a.archivedAt && !a.internal && !a.background);
  const sourceAgent =
    (activeLeftAgentId ? wsAgents.find((a) => a.id === activeLeftAgentId) : undefined) ?? wsAgents[0] ?? null;

  let inherited: LaunchModelOption | null = null;
  let routeUnavailable = false;
  if (sourceAgent) {
    const resolved = resolveInheritedFromAgent(sourceAgent, routeById);
    if (resolved.kind === "ok") {
      inherited = resolved.option;
    } else if (resolved.kind === "unavailable_route") {
      routeUnavailable = true;
    }
  }

  if (!inherited && !routeUnavailable) {
    inherited = routes[0] ?? providers[0]?.models[0] ?? null;
  }

  return { inherited, routes, providers };
}

interface ResolvedLaunchConfig {
  provider: string;
  modeId?: string;
  thinkingOptionId?: string;
}

async function resolveAgentCreateConfig(
  paseo: PaseoApi,
  workspaceId: string,
  options?: {
    provider?: string;
    modeId?: string;
    thinkingOptionId?: string;
    inheritFromAgentId?: string | null;
  },
): Promise<ResolvedLaunchConfig> {
  // 1. Explicit user-selected `provider/model` (H6: do NOT blindly copy mode/thinking from another provider).
  if (options?.provider) {
    const parsed = splitProviderModel(options.provider);
    if (!parsed) {
      throw new Error(`Invalid provider/model specification: ${options.provider}`);
    }
    return {
      provider: `${parsed.provider}/${parsed.model}`,
      ...(options.modeId ? { modeId: options.modeId } : {}),
      ...(options.thinkingOptionId ? { thinkingOptionId: options.thinkingOptionId } : {}),
    };
  }

  // 2. Inherit strictly from this workspace using the shared Smart Router provenance resolver (H13).
  const snap = await paseo.providers.snapshot().catch(() => null);
  const { routes, providers, routeById } = collectAvailableRoutes(snap);

  const fromAgent = async (agentId: string): Promise<ResolvedLaunchConfig | null> => {
    const refreshed = await paseo.agents.ref(agentId).refresh().catch(() => null);
    const agent = refreshed?.agent;
    if (!agent || agent.workspaceId !== workspaceId || agent.archivedAt || agent.internal || agent.background) {
      return null;
    }
    const resolved = resolveInheritedFromAgent(agent, routeById);
    if (resolved.kind === "unavailable_route") {
      throw new Error(resolved.reason);
    }
    if (resolved.kind === "ok") {
      return {
        provider: resolved.option.value,
        ...(resolved.option.modeId ? { modeId: resolved.option.modeId } : {}),
        ...(resolved.option.thinkingOptionId ? { thinkingOptionId: resolved.option.thinkingOptionId } : {}),
      };
    }
    return null;
  };

  if (options?.inheritFromAgentId) {
    const inherited = await fromAgent(options.inheritFromAgentId);
    if (inherited) return inherited;
  }

  const { entries } = await paseo.agents.list({
    sort: [{ key: "created_at", direction: "desc" }],
    page: { limit: 60 },
  });
  const wsLatest = entries
    .map((entry) => entry.agent)
    .find(
      (candidate) =>
        candidate.workspaceId === workspaceId &&
        !candidate.archivedAt &&
        !candidate.internal &&
        !candidate.background &&
        Boolean(candidate.model),
    );
  if (wsLatest) {
    const resolved = resolveInheritedFromAgent(wsLatest, routeById);
    if (resolved.kind === "unavailable_route") {
      throw new Error(resolved.reason);
    }
    if (resolved.kind === "ok") {
      return {
        provider: resolved.option.value,
        ...(resolved.option.modeId ? { modeId: resolved.option.modeId } : {}),
        ...(resolved.option.thinkingOptionId ? { thinkingOptionId: resolved.option.thinkingOptionId } : {}),
      };
    }
  }

  // 3. Fall back to the host's first enabled default route/model (never borrowing an unrelated project's agent).
  const fallback = routes[0] ?? providers[0]?.models[0] ?? null;
  if (fallback) {
    return { provider: fallback.value };
  }
  throw new Error("No available AI model is configured on this host to start a new design session.");
}

export interface CreatedDesignAgentResult {
  agentId: string;
  workspaceId: string;
  title: string;
  provider: string;
  model: string | null;
  reused: boolean;
}

const CREATE_OP_TTL_MS = 10 * 60_000;
const inFlightCreateOps = new Map<string, Promise<CreatedDesignAgentResult>>();
const completedCreateOps = new Map<string, { result: CreatedDesignAgentResult; at: number }>();
const pinnedCreateSpecs = new Map<
  string,
  { workspaceId: string; title: string; config: ResolvedLaunchConfig; createdAgentId?: string; at: number }
>();

function pruneCompletedCreateOps(nowMs: number): void {
  for (const [key, item] of completedCreateOps.entries()) {
    if (nowMs - item.at > CREATE_OP_TTL_MS) completedCreateOps.delete(key);
  }
  for (const [key, item] of pinnedCreateSpecs.entries()) {
    if (nowMs - item.at > CREATE_OP_TTL_MS) pinnedCreateSpecs.delete(key);
  }
}

/**
 * Creates a brand-new canvas-enabled agent for a design and updates `canvas.json` provenance.
 * - Passes `idempotencyKey: options.operationId` to Paseo's native SDK creation endpoint AND pins
 *   `(workspaceId, title, config)` across retries so dropped responses never spawn duplicates (H12).
 * - Separates creation from refresh/provenance writes so post-creation errors reuse the exact agent.
 * - Never accepts arbitrary caller-supplied directories: for orphaned external canvases, ONLY rebinds
 *   when the recorded `workspaceRoot` exists on disk as a real directory matching `storageKey`.
 */
export async function createDesignAgent(
  paseo: PaseoApi,
  storage: ResolvedStorage,
  slug: string,
  options?: {
    operationId?: string;
    provider?: string;
    modeId?: string;
    thinkingOptionId?: string;
    inheritFromAgentId?: string | null;
  },
): Promise<CreatedDesignAgentResult> {
  const opKey = options?.operationId
    ? `${storage.workspaceId ?? storage.storageKey ?? storage.storageRoot}::${slug}::${options.operationId}`
    : null;

  if (opKey) {
    pruneCompletedCreateOps(Date.now());
    const done = completedCreateOps.get(opKey);
    if (done) return { ...done.result, reused: true };
    const inflight = inFlightCreateOps.get(opKey);
    if (inflight) {
      const result = await inflight;
      return { ...result, reused: true };
    }
  }

  const execute = async (): Promise<CreatedDesignAgentResult> => {
    const existingSpec = opKey ? pinnedCreateSpecs.get(opKey) : undefined;
    let workspaceId = existingSpec?.workspaceId ?? storage.workspaceId;

    if (!existingSpec && (storage.readOnly || !workspaceId)) {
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

    if (!workspaceId) {
      throw new Error("Cannot create a new session: workspace could not be resolved");
    }

    const wsMeta = await workspaceInfo(paseo, workspaceId);
    let title: string;
    let config: ResolvedLaunchConfig;

    if (existingSpec) {
      title = existingSpec.title;
      config = existingSpec.config;
    } else {
      const read = await store.readManifest(storage.storageRoot, slug);
      const baseTitle = read.manifest?.title?.trim() || slug;
      // Prefix sequential index (#2, #3...) when another live agent in this workspace already carries the same title
      // so narrow tab bars keep the distinguishing number visible even when the tail truncates.
      const existingAgents = await listWorkspaceAgents(paseo, workspaceId).catch(() => []);
      const existingTitles = new Set(existingAgents.map((a) => a.title.trim()));
      title = baseTitle;
      if (existingTitles.has(title) || existingTitles.has(`Design: ${baseTitle}`)) {
        let n = 2;
        while (existingTitles.has(`#${n} ${baseTitle}`)) n += 1;
        title = `#${n} ${baseTitle}`;
      }
      config = await resolveAgentCreateConfig(paseo, workspaceId, options);
      if (opKey) {
        pinnedCreateSpecs.set(opKey, { workspaceId, title, config, at: Date.now() });
      }
    }

    let createdAgentId = existingSpec?.createdAgentId;
    const reused = Boolean(createdAgentId);
    let createdHandle: Awaited<ReturnType<ReturnType<PaseoApi["workspaces"]["ref"]>["agents"]["create"]>> | null = null;
    if (!createdAgentId) {
      createdHandle = await paseo.workspaces.ref(workspaceId).agents.create({
        ...(options?.operationId ? { idempotencyKey: options.operationId } : {}),
        config,
        title,
        labels: { [ENABLED_LABEL]: "true" },
      });
      createdAgentId = createdHandle.id;
      if (opKey) {
        const spec = pinnedCreateSpecs.get(opKey);
        if (spec) spec.createdAgentId = createdAgentId;
      }
    }

    const refreshTarget = createdHandle ?? (typeof paseo.agents?.ref === "function" ? paseo.agents.ref(createdAgentId) : null);
    const refreshed = refreshTarget && typeof refreshTarget.refresh === "function"
      ? await refreshTarget.refresh().catch(() => null)
      : null;
    const liveAgent = refreshed?.agent;
    const parsedRequested = splitProviderModel(config.provider);
    const finalProvider = liveAgent?.provider ?? parsedRequested?.provider ?? config.provider;
    const finalModel = liveAgent?.model ?? parsedRequested?.model ?? null;
    const finalTitle = liveAgent?.title?.trim() || title;

    // Provenance recording is intentionally isolated from creation so a transient disk error never triggers duplicate retries.
    await store
      .rememberDesignAgent(
        storage.storageRoot,
        slug,
        {
          agentId: createdAgentId,
          workspaceId: wsMeta.id,
          title: finalTitle,
          provider: finalProvider,
          model: finalModel ?? undefined,
          updatedAt: Date.now(),
        },
        {
          workspaceId: wsMeta.id,
          workspaceRoot: wsMeta.directory,
          projectId: wsMeta.projectId,
          project: wsMeta.project,
          projectRootPath: wsMeta.projectRootPath,
          workspaceName: wsMeta.name,
        },
      )
      .catch((err) => {
        console.warn("[design-canvas] Failed to persist agent provenance after creation:", describe(err));
      });

    return {
      agentId: createdAgentId,
      workspaceId: wsMeta.id,
      title: finalTitle,
      provider: finalProvider,
      model: finalModel,
      reused,
    };
  };

  if (!opKey) return execute();

  const promise = execute();
  inFlightCreateOps.set(opKey, promise);
  try {
    const result = await promise;
    completedCreateOps.set(opKey, { result, at: Date.now() });
    return result;
  } finally {
    if (inFlightCreateOps.get(opKey) === promise) inFlightCreateOps.delete(opKey);
  }
}
