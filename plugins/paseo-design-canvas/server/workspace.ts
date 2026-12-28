import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { ENABLED_LABEL } from "../shared/prompts";
import type {
  LaunchModelOption,
  LaunchModelProviderGroup,
  WorkspaceAgentSummary,
} from "../shared/rpc";
import type { DesignCanvasConfig } from "../shared/settings";
import { locateDesign, useOf } from "./project-designs";
import {
  externalStorageKey,
  listProjectStorages,
  normalizeWorkspacePath,
  projectRootOf,
  type ResolvedStorage,
  resolveStorageLocation,
} from "./paths";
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
export async function listProjects(paseo: PaseoApi, options?: { strict?: boolean }): Promise<ProjectEntry[]> {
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
  } catch (error) {
    if (options?.strict) throw new Error("Paseo did not answer while looking up this design's project. Try again.", { cause: error });
    return [];
  }
}

/** Lists active non-background workspaces on this host, most recently active first. */
export async function listWorkspaces(paseo: PaseoApi, options?: { requireComplete?: boolean }): Promise<WorkspaceEntry[]> {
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
    if (!result.pageInfo?.hasMore) break;
    if (options?.requireComplete && (!cursor || page === 9)) throw new Error("Incomplete workspace directory");
    if (!cursor) break;
  }
  return out;
}

/**
 * Checks that a directory path matches the deterministic external storageKey prefix when validating
 * orphaned external storage bindings (so tampered canvas.json cannot point an external folder at
 * an unrelated repo or agent).
 */
export async function directoryMatchesStorageKey(directory: string, storageKey: string): Promise<boolean> {
  const normalized = await normalizeWorkspacePath(directory);
  const expectedKey = externalStorageKey(normalized);
  return storageKey === expectedKey || storageKey.startsWith(`${expectedKey}-`);
}

/**
 * Resolves the storage an RPC works on. With a slug it is the folder that holds the design's current
 * version, which for a workspace may be its project's folder or that of another workspace in the project.
 */
export async function resolveRpcStorage(
  paseo: PaseoApi,
  input: { workspaceId?: string; storageKey?: string; slug?: string },
  config: DesignCanvasConfig,
): Promise<ResolvedStorage & { meta?: WorkspaceEntry }> {
  if (input.workspaceId) {
    const meta = await workspaceInfo(paseo, input.workspaceId);
    const own = await resolveStorageLocation({
      workspaceRoot: meta.directory,
      workspaceId: meta.id,
      projectRootPath: meta.projectRootPath,
      config,
    });
    if (!input.storageKey || input.storageKey === own.storageKey) {
      return { ...(input.slug && !input.storageKey ? await locateDesign(own, input.slug, meta, config) : own), meta };
    }
    const projectRoot = await projectRootOf(meta.directory, meta.projectRootPath);
    const entry = (await listProjectStorages(projectRoot, config)).find((item) => item.key === input.storageKey);
    if (!entry) {
      throw new Error(
        `Conflicting storage targets: workspace "${input.workspaceId}" does not match storageKey "${input.storageKey}"`,
      );
    }
    return { ...own, storageRoot: entry.storageRoot, storageKey: entry.key, mode: "external", shared: entry.shared, meta };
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
    const bind = (ws: WorkspaceEntry) => ({
      ...initial,
      readOnly: false,
      workspaceId: ws.id,
      workspaceRoot: ws.directory,
      meta: ws,
    });
    const canvas = await store.readCanvasFileStrict(initial.storageRoot);
    const users = active
      .map((ws) => ({ ws, at: useOf(canvas, ws.id, input.slug) }))
      .filter((user) => user.at > 0)
      .sort((a, b) => b.at - a.at);
    for (const { ws } of users) {
      const root = await projectRootOf(ws.directory, ws.projectRootPath);
      if (externalStorageKey(root) === input.storageKey) return bind(ws);
    }
    for (const ws of active) {
      const wsDirNorm = await normalizeWorkspacePath(ws.directory);
      const keyMatch = await directoryMatchesStorageKey(ws.directory, input.storageKey);
      const idMatch = Boolean(initial.workspaceId && ws.id === initial.workspaceId);
      const dirMatch = Boolean(normalizedRecorded && wsDirNorm === normalizedRecorded);
      if ((idMatch && (dirMatch || keyMatch)) || (keyMatch && dirMatch)) return bind(ws);
    }
  }
  // Nobody has it open. Its workspace's ID and directory are history, so they are not offered as current.
  return { ...initial, readOnly: false, workspaceId: null, workspaceRoot: null };
}

/** Lists live non-archived interactive agents in a workspace (paginated so older workspaces aren't truncated). */
export async function listWorkspaceAgents(paseo: PaseoApi, workspaceId: string): Promise<WorkspaceAgentSummary[]> {
  const out: WorkspaceAgentSummary[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 5; page += 1) {
    const result = await paseo.agents.list({
      filter: { workspaceId },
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

/** The chat a design opens next to when its own is gone: canvas-enabled ones first, then the latest. */
export async function findWorkspaceChat(paseo: PaseoApi, workspaceId: string): Promise<string | null> {
  const { entries } = await paseo.agents.list({
    filter: { workspaceId },
    sort: [{ key: "updated_at", direction: "desc" }],
    page: { limit: 200 },
  });
  const candidates = entries
    .map((entry) => entry.agent)
    .filter((agent) => agent.workspaceId === workspaceId && !agent.archivedAt && !agent.internal && !agent.background);
  return (candidates.find((agent) => agent.labels[ENABLED_LABEL] === "true") ?? candidates[0])?.id ?? null;
}

type WorkspaceState = "active" | "archived" | "unknown";

/** Tells an archived or deleted workspace apart from a lookup that merely failed. */
export async function probeWorkspace(
  paseo: PaseoApi,
  workspaceId: string,
): Promise<{ state: WorkspaceState; background: boolean }> {
  try {
    const ws = await paseo.workspaces.ref(workspaceId).refresh();
    return { state: ws && !ws.archivingAt ? "active" : "archived", background: Boolean(ws?.background) };
  } catch (error) {
    const msg = describe(error).toLowerCase();
    const gone = /not found|unknown workspace|archived|does not exist/.test(msg);
    return { state: gone ? "archived" : "unknown", background: false };
  }
}

export async function probeWorkspaceState(paseo: PaseoApi, workspaceId: string): Promise<WorkspaceState> {
  return (await probeWorkspace(paseo, workspaceId)).state;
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
  workspaceId: string | null,
  activeLeftAgentId?: string | null,
): Promise<{
  inherited: LaunchModelOption | null;
  routes: LaunchModelOption[];
  providers: LaunchModelProviderGroup[];
}> {
  const [snap, agentsRes] = await Promise.all([
    paseo.providers.snapshot().catch(() => null),
    paseo.agents
      .list({
        ...(workspaceId ? { filter: { workspaceId } } : {}),
        sort: [{ key: "updated_at", direction: "desc" }],
        page: { limit: 100 },
      })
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
    filter: { workspaceId },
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
    const workspaceId = existingSpec?.workspaceId ?? storage.workspaceId;
    if (!workspaceId || (!existingSpec && storage.readOnly)) {
      throw new Error("Cannot create a new session: the design has no active workspace");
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
