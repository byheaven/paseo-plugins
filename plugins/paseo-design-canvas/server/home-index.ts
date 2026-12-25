import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { type AgentRecordObject, type CanvasFile, catalogScopeKeySchema, type RemoteCatalogFile } from "../shared/design";
import type { HomeDesign, HomeProject, RepoPolicyStatus } from "../shared/rpc";
import type { DesignCanvasConfig } from "../shared/settings";
import {
  checkCachedRepoReadAuth,
  checkRepoPublishPolicy,
  type CommandRunner,
  defaultCommandRunner,
  type DetectedGitHubRepo,
  detectGitHubRepo,
  type RepoPolicyDecision,
} from "./github-guard";
import {
  getLastRepoFetchAt,
  pullRemoteDesignOnly,
  readCachedRemoteRepoIndex,
  readRemoteDesignCover,
  syncCatalogWithRemote,
} from "./github-sync";
import {
  catalogScopeKey,
  emptyRemoteCatalog,
  mergeRemoteCatalogFiles,
  readLocalHomeCatalog,
  resolveEffectiveCatalogState,
} from "./home-catalog";
import { APPLYABLE_CANDIDATE_STATUSES, evaluateAutoInstallSafety, isLivingCandidateReady } from "./living";
import {
  listExternalStorageEntries,
  normalizeWorkspacePath,
  resolvePaseoHome,
  resolveStorageLocation,
} from "./paths";
import * as store from "./store";
import { captureDesignSnapshot } from "./sync-bundle";
import {
  listProjects,
  listWorkspaces,
  type PaseoApi,
  type ProjectEntry,
  type WorkspaceEntry,
  workspaceInfo,
} from "./workspace";

const REPO_DETECT_TTL_MS = 30_000;
const REMOTE_REFRESH_COOLDOWN_MS = 45_000;
const MAX_CONCURRENT_REMOTE_REFRESH = 3;

const repoDetectCache = new Map<string, { repo: DetectedGitHubRepo | null; at: number }>();

export function clearHomeIndexCaches(): void {
  repoDetectCache.clear();
}

async function detectRepoCached(
  directory: string,
  runner: CommandRunner = defaultCommandRunner,
): Promise<DetectedGitHubRepo | null> {
  const norm = await normalizeWorkspacePath(directory);
  const cached = repoDetectCache.get(norm);
  if (cached && Date.now() - cached.at < REPO_DETECT_TTL_MS) return cached.repo;
  const repo = await detectGitHubRepo(norm, { runner }).catch(() => null);
  repoDetectCache.set(norm, { repo, at: Date.now() });
  return repo;
}

async function detectGitCommonRoot(
  directory: string,
  runner: CommandRunner = defaultCommandRunner,
): Promise<string | null> {
  const info = await lstat(directory).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return null;
  const res = await runner.run("git", ["-C", directory, "rev-parse", "--git-common-dir"]);
  if (res.exitCode !== 0 || !res.stdout.trim()) return null;
  const rawCommon = res.stdout.trim();
  const absCommon = path.isAbsolute(rawCommon) ? rawCommon : path.resolve(directory, rawCommon);
  const base = path.basename(absCommon);
  const candidate = base === ".git" ? path.dirname(absCommon) : absCommon;
  return normalizeWorkspacePath(candidate);
}

export interface CanonicalProjectRecord {
  projectKey: string;
  projectId: string | null;
  displayName: string;
  rootPath: string | null;
  normRootPath: string | null;
  repo: DetectedGitHubRepo | null;
  activeWorkspaces: WorkspaceEntry[];
  unassigned: boolean;
}

export interface ProjectRegistry {
  projectsByKey: Map<string, CanonicalProjectRecord>;
  projectById: Map<string, CanonicalProjectRecord>;
  projectByNormRoot: Map<string, CanonicalProjectRecord>;
  /** Unambiguous repositoryId -> CanonicalProjectRecord (null when multiple distinct projects claim the same repo). */
  repoOwner: Map<string, CanonicalProjectRecord | null>;
  reposById: Map<string, { repo: DetectedGitHubRepo; project: CanonicalProjectRecord }>;
  workspaces: WorkspaceEntry[];
}

function rootProjectKey(normRoot: string): string {
  const hash = createHash("sha1").update(normRoot).digest("hex").slice(0, 12);
  return `root:${hash}`;
}

export const UNASSIGNED_PROJECT_KEY = "unassigned";

/**
 * Builds the canonical host ProjectRegistry uniting `paseo.projects.list()` (including projects
 * with 0 active workspaces) and `paseo.workspaces.list()` plus verified GitHub origin remotes.
 */
export async function buildProjectRegistry(
  paseo: PaseoApi,
  options?: { runner?: CommandRunner },
): Promise<ProjectRegistry> {
  const runner = options?.runner ?? defaultCommandRunner;
  const [projects, workspaces] = await Promise.all([
    listProjects(paseo),
    listWorkspaces(paseo),
  ]);

  const projectsByKey = new Map<string, CanonicalProjectRecord>();
  const projectById = new Map<string, CanonicalProjectRecord>();
  const projectByNormRoot = new Map<string, CanonicalProjectRecord>();
  const repoOwner = new Map<string, CanonicalProjectRecord | null>();
  const reposById = new Map<string, { repo: DetectedGitHubRepo; project: CanonicalProjectRecord }>();

  const registerRepo = (record: CanonicalProjectRecord, repo: DetectedGitHubRepo | null) => {
    if (!repo) return;
    if (!record.repo) record.repo = repo;
    const id = repo.repositoryId;
    if (!repoOwner.has(id)) {
      repoOwner.set(id, record);
      reposById.set(id, { repo, project: record });
    } else if (repoOwner.get(id) !== record) {
      // Multiple distinct registered projects share the same GitHub remote -> ambiguous for orphan self-healing (H2).
      repoOwner.set(id, null);
    }
  };

  // 1. Seed from registered Paseo projects (covers projects with zero active workspaces).
  for (const proj of projects as ProjectEntry[]) {
    const normRoot = await normalizeWorkspacePath(proj.rootPath);
    const key = `prj:${proj.projectId}`;
    const record: CanonicalProjectRecord = {
      projectKey: key,
      projectId: proj.projectId,
      displayName: proj.displayName,
      rootPath: proj.rootPath,
      normRootPath: normRoot,
      repo: null,
      activeWorkspaces: [],
      unassigned: false,
    };
    projectsByKey.set(key, record);
    projectById.set(proj.projectId, record);
    projectByNormRoot.set(normRoot, record);
    if (proj.kind === "git") {
      registerRepo(record, await detectRepoCached(normRoot, runner));
    }
  }

  // 2. Attach active workspaces to their canonical project (or create a root-keyed group when projectId is absent).
  for (const ws of workspaces) {
    const normRoot = ws.projectRootPath ? await normalizeWorkspacePath(ws.projectRootPath) : null;
    const normDir = await normalizeWorkspacePath(ws.directory);
    let record: CanonicalProjectRecord | undefined =
      (ws.projectId ? projectById.get(ws.projectId) : undefined) ??
      (normRoot ? projectByNormRoot.get(normRoot) : undefined) ??
      projectByNormRoot.get(normDir);

    if (!record) {
      const key = ws.projectId
        ? `prj:${ws.projectId}`
        : normRoot
          ? rootProjectKey(normRoot)
          : rootProjectKey(normDir);
      record = {
        projectKey: key,
        projectId: ws.projectId,
        displayName: ws.project,
        rootPath: ws.projectRootPath ?? ws.directory,
        normRootPath: normRoot ?? normDir,
        repo: null,
        activeWorkspaces: [],
        unassigned: false,
      };
      projectsByKey.set(key, record);
      if (ws.projectId) projectById.set(ws.projectId, record);
      if (record.normRootPath) projectByNormRoot.set(record.normRootPath, record);
    }

    record.activeWorkspaces.push(ws);
    if (!record.repo) {
      registerRepo(record, await detectRepoCached(ws.directory, runner));
    }
  }

  return {
    projectsByKey,
    projectById,
    projectByNormRoot,
    repoOwner,
    reposById,
    workspaces,
  };
}

export interface AuthorizedProjectRepo {
  repo: DetectedGitHubRepo;
  project: CanonicalProjectRecord;
  policy: RepoPolicyDecision;
}

/**
 * Single server-side authorization gate for every remote operation (B2):
 * verifies `repositoryId` belongs to a registered host project and satisfies the fail-closed policy.
 */
export async function authorizeRegisteredRepo(
  registry: ProjectRegistry,
  repositoryId: string,
  config: DesignCanvasConfig,
  options: {
    mode: "cached" | "live";
    paseoHome?: string;
    runner?: CommandRunner;
    now?: () => number;
  },
): Promise<AuthorizedProjectRepo | null> {
  const key = repositoryId.trim().toLowerCase();
  const matched = registry.reposById.get(key);
  if (!matched) return null;

  const paseoHome = options.paseoHome ?? resolvePaseoHome();
  const policy: RepoPolicyDecision =
    options.mode === "live"
      ? await checkRepoPublishPolicy(matched.repo, config, {
          runner: options.runner,
          now: options.now,
          refreshVisibility: true,
          paseoHome,
        })
      : await checkCachedRepoReadAuth(matched.repo.repositoryId, config, {
          paseoHome,
          now: options.now,
        });

  return { repo: matched.repo, project: matched.project, policy };
}

/**
 * Unambiguously resolves which canonical project owns an orphaned external canvas (H2).
 * Returns null (placing the design in "unassigned") when signals are absent or contradictory.
 */
export async function resolveOrphanProject(
  registry: ProjectRegistry,
  entry: {
    projectId: string | null;
    projectRootPath: string | null;
    workspaceRoot: string | null;
    repositoryId: string | null;
    syncRepositoryIds: string[];
  },
  runner: CommandRunner,
): Promise<CanonicalProjectRecord | null> {
  if (entry.projectId) {
    const byId = registry.projectById.get(entry.projectId);
    if (byId) return byId;
  }
  if (entry.projectRootPath) {
    const norm = await normalizeWorkspacePath(entry.projectRootPath);
    const byRoot = registry.projectByNormRoot.get(norm);
    if (byRoot) return byRoot;
  }
  if (entry.workspaceRoot) {
    const commonRoot = await detectGitCommonRoot(entry.workspaceRoot, runner).catch(() => null);
    if (commonRoot) {
      const byCommon = registry.projectByNormRoot.get(commonRoot);
      if (byCommon) return byCommon;
    }
    const normWs = await normalizeWorkspacePath(entry.workspaceRoot);
    const byWs = registry.projectByNormRoot.get(normWs);
    if (byWs) return byWs;
  }

  // Only use repositoryId / syncState repositoryIds when there is a SINGLE unambiguous repo + single owning project.
  const repoCandidates = new Set<string>();
  if (entry.repositoryId) repoCandidates.add(entry.repositoryId);
  for (const r of entry.syncRepositoryIds) repoCandidates.add(r);
  if (repoCandidates.size === 1) {
    const soleRepo = [...repoCandidates][0]!;
    const owner = registry.repoOwner.get(soleRepo);
    if (owner) return owner;
  }
  return null;
}

interface LocalCandidateDesign {
  project: CanonicalProjectRecord;
  workspaceId: string | null;
  storageKey: string | null;
  storageRoot: string;
  directory: string | null;
  workspaceName: string | null;
  orphaned: boolean;
  repositoryId: string | null;
  slug: string;
  designId: string | null;
  title: string;
  kind: HomeDesign["kind"];
  artboards: number;
  openComments: number;
  hasLiving: boolean;
  livingStatus: HomeDesign["livingStatus"];
  livingCandidateReady: boolean;
  livingStaleArtboardCount: number;
  livingTotalArtboardCount: number;
  updatedAt: number;
  coverVersion: string | undefined;
  contentDigest: string | null;
  error: string | null;
  agentId: string | null;
  agentTitle: string | null;
  agentProvider: string | null;
}

/**
 * Builds the project-grouped Design Home index plus sync capability flag (`hasSyncRepos`) so empty
 * devices with registered GitHub projects still display the cloud refresh entry (H4).
 */
export async function buildHomeIndex(
  paseo: PaseoApi,
  config: DesignCanvasConfig,
  options?: { paseoHome?: string; runner?: CommandRunner; now?: () => number },
): Promise<{ projects: HomeProject[]; hasSyncRepos: boolean }> {
  const runner = options?.runner ?? defaultCommandRunner;
  const paseoHome = options?.paseoHome ?? resolvePaseoHome();
  const now = options?.now ?? Date.now;

  let localCatalogError: string | null = null;
  const [registry, externalEntries, localCatalog] = await Promise.all([
    buildProjectRegistry(paseo, { runner }),
    listExternalStorageEntries(config, paseoHome).catch(() => []),
    readLocalHomeCatalog(paseoHome).catch((err) => {
      localCatalogError = err instanceof Error ? err.message : String(err);
      return null;
    }),
  ]);
  if (localCatalogError) {
    console.warn("[design-canvas] Local home catalog unreadable during Home listing:", localCatalogError);
  }
  const hasSyncRepos = config.githubSyncMode !== "off" && registry.reposById.size > 0;

  const unassignedRecord: CanonicalProjectRecord = {
    projectKey: UNASSIGNED_PROJECT_KEY,
    projectId: null,
    displayName: "",
    rootPath: null,
    normRootPath: null,
    repo: null,
    activeWorkspaces: [],
    unassigned: true,
  };

  // Pre-evaluate cached remote authorization & commit-memoized remote indexes for each registered GitHub project.
  const policyByProject = new Map<string, RepoPolicyStatus>();
  const remoteIndexByRepo = new Map<string, Awaited<ReturnType<typeof readCachedRemoteRepoIndex>>>();
  const mergedRepoCatalogByRepo = new Map<string, RemoteCatalogFile>();

  for (const project of registry.projectsByKey.values()) {
    if (!project.repo) continue;
    const repoId = project.repo.repositoryId;
    const auth = await authorizeRegisteredRepo(registry, repoId, config, {
      mode: "cached",
      paseoHome,
      runner,
      now,
    });
    const policy = auth?.policy.policy ?? "blocked_unknown";
    policyByProject.set(project.projectKey, policy);

    const scopeKey = catalogScopeKey("repo", repoId);
    const localBoundNodeId = localCatalog?.scopeRepoNodeIds?.[scopeKey] ?? null;
    const authNodeId = auth?.policy.repoNodeId ?? null;
    const nodeMismatch = Boolean(localBoundNodeId && authNodeId && localBoundNodeId !== authNodeId);
    const localScope =
      !nodeMismatch && localCatalog?.scopes[scopeKey] ? localCatalog.scopes[scopeKey]! : emptyRemoteCatalog();

    if (auth?.policy.allowed && !nodeMismatch) {
      const cachedIndex = await readCachedRemoteRepoIndex(repoId, {
        paseoHome,
        runner,
        repoNodeId: authNodeId,
      }).catch(() => null);
      remoteIndexByRepo.set(repoId, cachedIndex);
      const merged = cachedIndex?.catalog
        ? mergeRemoteCatalogFiles(localScope, cachedIndex.catalog)
        : localScope;
      mergedRepoCatalogByRepo.set(repoId, merged);
    } else {
      mergedRepoCatalogByRepo.set(repoId, localScope);
    }
  }

  const coveredStorageRoots = new Set<string>();
  const localCandidatesByProject = new Map<string, LocalCandidateDesign[]>();
  const pushCandidate = (candidate: LocalCandidateDesign) => {
    const list = localCandidatesByProject.get(candidate.project.projectKey) ?? [];
    list.push(candidate);
    localCandidatesByProject.set(candidate.project.projectKey, list);
  };

  async function inspectStorageDesigns(input: {
    project: CanonicalProjectRecord;
    storageRoot: string;
    storageKey: string | null;
    workspaceId: string | null;
    directory: string | null;
    workspaceName: string | null;
    orphaned: boolean;
    repositoryId: string | null;
  }): Promise<void> {
    const initialized = await store.isInitialized(input.storageRoot).catch(() => false);
    if (!initialized) return;
    const [slugs, canvas, agents]: [string[], CanvasFile | null, Record<string, AgentRecordObject>] =
      await Promise.all([
        store.listSlugs(input.storageRoot).catch(() => []),
        store.readCanvasFileStrict(input.storageRoot).catch(() => null),
        store.readDesignAgents(input.storageRoot).catch(() => ({} as Record<string, AgentRecordObject>)),
      ]);
    if (slugs.length === 0) return;

    await Promise.all(
      slugs.map(async (slug) => {
        const [summary, updatedAt, coverVersion, snapshot] = await Promise.all([
          store.summarize(input.storageRoot, slug),
          store.designUpdatedAt(input.storageRoot, slug),
          store.designVersion(input.storageRoot, slug).catch(() => undefined),
          captureDesignSnapshot(input.storageRoot, slug, { now }).catch(() => null),
        ]);
        const living = canvas?.livingState?.[slug];
        const candidateReady = await isLivingCandidateReady(living, slug, input.storageRoot).catch(() => false);
        let livingStatus = living?.status ?? null;
        if (candidateReady && livingStatus && APPLYABLE_CANDIDATE_STATUSES.has(livingStatus)) {
          const safety = await evaluateAutoInstallSafety(
            input.storageRoot,
            slug,
            living?.startDigest ?? null,
            { requireStartDigest: true, run: living },
          ).catch(() => null);
          if (safety) livingStatus = safety.safe ? "candidate_ready" : safety.status;
        }
        const rec = agents[slug] ?? null;
        pushCandidate({
          project: input.project,
          workspaceId: input.workspaceId,
          storageKey: input.storageKey,
          storageRoot: input.storageRoot,
          directory: input.directory,
          workspaceName: input.workspaceName,
          orphaned: input.orphaned,
          repositoryId: input.repositoryId ?? canvas?.syncState?.[slug]?.repositoryId?.toLowerCase() ?? null,
          slug,
          designId: summary.designId ?? null,
          title: summary.title,
          kind: summary.kind,
          artboards: summary.artboards,
          openComments: summary.openComments,
          hasLiving: Boolean(summary.hasLiving),
          livingStatus,
          livingCandidateReady: candidateReady,
          livingStaleArtboardCount: living?.staleArtboardIds?.length ?? 0,
          livingTotalArtboardCount: summary.artboards,
          updatedAt,
          coverVersion,
          contentDigest: snapshot?.contentDigest ?? null,
          error: summary.error,
          agentId: rec?.agentId ?? null,
          agentTitle: rec?.title ?? null,
          agentProvider: rec?.provider ?? null,
        });
      }),
    );
  }

  // 1. Scan active workspaces grouped into their canonical project.
  for (const project of registry.projectsByKey.values()) {
    for (const ws of project.activeWorkspaces) {
      const storage = await resolveStorageLocation({
        workspaceRoot: ws.directory,
        workspaceId: ws.id,
        config,
        paseoHome,
      });
      coveredStorageRoots.add(path.resolve(storage.storageRoot));
      await inspectStorageDesigns({
        project,
        storageRoot: storage.storageRoot,
        storageKey: storage.storageKey,
        workspaceId: ws.id,
        directory: ws.directory,
        workspaceName: ws.name,
        orphaned: false,
        repositoryId: project.repo?.repositoryId ?? null,
      });
    }
  }

  // 2. Scan orphaned external storages and self-heal project identity ONLY when unambiguous (H2).
  for (const entry of externalEntries) {
    if (coveredStorageRoots.has(path.resolve(entry.storageRoot))) continue;
    const owner = (await resolveOrphanProject(registry, entry, runner)) ?? unassignedRecord;
    const soleOrphanRepo = (() => {
      const candidates = new Set<string>();
      if (entry.repositoryId) candidates.add(entry.repositoryId.trim().toLowerCase());
      for (const r of entry.syncRepositoryIds) candidates.add(r.trim().toLowerCase());
      return candidates.size === 1 ? [...candidates][0]! : null;
    })();
    await inspectStorageDesigns({
      project: owner,
      storageRoot: entry.storageRoot,
      storageKey: entry.key,
      workspaceId: null,
      directory: entry.workspaceRoot ?? entry.storageRoot,
      workspaceName: entry.workspaceName ?? (entry.workspaceRoot ? path.basename(entry.workspaceRoot) : entry.key),
      orphaned: true,
      repositoryId: owner.repo?.repositoryId ?? soleOrphanRepo,
    });
  }

  // 3. Assemble final HomeProject list with safe deduplication (H1) + remote-only discovery + LWW catalog state.
  const allProjectRecords: CanonicalProjectRecord[] = [...registry.projectsByKey.values()];
  if ((localCandidatesByProject.get(UNASSIGNED_PROJECT_KEY)?.length ?? 0) > 0) {
    allProjectRecords.push(unassignedRecord);
  }

  const out: HomeProject[] = [];

  for (const project of allProjectRecords) {
    const repoId = project.repo?.repositoryId ?? null;
    const policy = repoId ? (policyByProject.get(project.projectKey) ?? "blocked_unknown") : null;
    const syncAllowed = policy === "allowed_private" || policy === "allowed_public";
    const remoteIndex = repoId ? (remoteIndexByRepo.get(repoId) ?? null) : null;
    const repoCatalog = repoId ? mergedRepoCatalogByRepo.get(repoId) : undefined;

    const rawLocals = localCandidatesByProject.get(project.projectKey) ?? [];

    // Portable content-digest deduplication across worktrees of ONE project (H7):
    // - Never collapse unassigned designs across distinct storages.
    // - Never collapse two designs with the same slug if they have DIFFERENT designIds.
    // - Deduplicate two copies ONLY when they share the same designId AND identical non-null
    //   portable contentDigest (eliminating path/mtime false conflicts while keeping BOTH active
    //   AND orphaned copies whenever content genuinely diverges or digest cannot be proven equal!).
    const keptLocals: Array<{ item: LocalCandidateDesign; contentConflict?: boolean }> = [];
    if (project.unassigned) {
      for (const item of rawLocals) keptLocals.push({ item });
    } else {
      const byGroup = new Map<string, LocalCandidateDesign[]>();
      for (const item of rawLocals) {
        const key = item.designId ? `id:${item.designId}` : `slug:${item.slug}::${item.storageKey ?? item.storageRoot}`;
        const bucket = byGroup.get(key) ?? [];
        bucket.push(item);
        byGroup.set(key, bucket);
      }
      for (const bucket of byGroup.values()) {
        bucket.sort((a, b) => {
          if (a.orphaned !== b.orphaned) return a.orphaned ? 1 : -1;
          if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
          const aLoc = a.workspaceId ?? a.storageKey ?? a.storageRoot;
          const bLoc = b.workspaceId ?? b.storageKey ?? b.storageRoot;
          return aLoc.localeCompare(bLoc);
        });
        const primary = bucket[0]!;
        if (bucket.length === 1) {
          keptLocals.push({ item: primary });
          continue;
        }
        // Keep primary plus EVERY sibling (active OR orphaned) whose portable digest is not proven identical.
        const seenDigests = new Set<string>();
        if (primary.contentDigest) seenDigests.add(primary.contentDigest);
        const divergent: LocalCandidateDesign[] = [];
        for (const other of bucket.slice(1)) {
          if (primary.contentDigest && other.contentDigest && seenDigests.has(other.contentDigest)) {
            continue;
          }
          if (other.contentDigest) seenDigests.add(other.contentDigest);
          divergent.push(other);
        }
        if (divergent.length === 0) {
          keptLocals.push({ item: primary });
        } else {
          keptLocals.push({ item: primary, contentConflict: true });
          for (const extra of divergent) keptLocals.push({ item: extra, contentConflict: true });
        }
      }
    }

    const localDesignIds = new Set<string>();
    const localSlugsAny = new Set<string>();
    const localDigestsById = new Map<string, Set<string>>();
    const localDigestsByNoIdSlug = new Map<string, Set<string>>();
    const designs: HomeDesign[] = [];

    for (const { item, contentConflict } of keptLocals) {
      if (item.designId) {
        localDesignIds.add(item.designId);
        if (item.contentDigest) {
          const set = localDigestsById.get(item.designId) ?? new Set<string>();
          set.add(item.contentDigest);
          localDigestsById.set(item.designId, set);
        }
      } else if (item.contentDigest) {
        const set = localDigestsByNoIdSlug.get(item.slug) ?? new Set<string>();
        set.add(item.contentDigest);
        localDigestsByNoIdSlug.set(item.slug, set);
      }
      localSlugsAny.add(item.slug);

      const useRepoScope = Boolean(repoId && !project.unassigned);
      const scopeType: "repo" | "local" = useRepoScope ? "repo" : "local";
      const rawLocalScopeId = item.storageKey ?? item.workspaceId ?? "";
      const validLocalScopeId =
        rawLocalScopeId && catalogScopeKeySchema.safeParse(catalogScopeKey("local", rawLocalScopeId)).success
          ? rawLocalScopeId
          : createHash("sha1").update(item.storageRoot).digest("hex").slice(0, 12);
      const scopeId = useRepoScope ? repoId! : validLocalScopeId;
      const scopeCatalog = useRepoScope
        ? repoCatalog
        : localCatalog?.scopes[catalogScopeKey("local", scopeId)];
      const eff = resolveEffectiveCatalogState(scopeCatalog, {
        designId: item.designId,
        slug: item.slug,
        hasLiving: item.hasLiving,
      });

      const locKey = item.workspaceId ?? item.storageKey ?? item.storageRoot;
      designs.push({
        cardId: `local:${locKey}:${item.slug}`,
        slug: item.slug,
        designId: item.designId,
        source: "local",
        title: item.title,
        kind: item.kind,
        artboards: item.artboards,
        openComments: item.openComments,
        hasLiving: item.hasLiving,
        livingStatus: item.livingStatus,
        livingCandidateReady: item.livingCandidateReady,
        livingStaleArtboardCount: item.livingStaleArtboardCount,
        livingTotalArtboardCount: item.livingTotalArtboardCount,
        category: eff.category,
        categoryOverride: eff.categoryOverride,
        pinned: eff.pinned,
        pinnedAt: eff.pinnedAt,
        archived: eff.archived,
        archivedAt: eff.archivedAt,
        catalogScopeType: scopeType,
        catalogScopeId: scopeId,
        syncScope: useRepoScope && syncAllowed ? "github" : "local_only",
        repositoryId: repoId,
        originRepositoryId: !repoId ? item.repositoryId : null,
        remoteCommit: null,
        contentDigest: item.contentDigest,
        catalogEntry: eff.entry,
        workspaceId: item.workspaceId,
        storageKey: item.storageKey,
        directory: item.directory,
        workspaceName: item.workspaceName,
        orphaned: item.orphaned,
        ...(contentConflict ? { contentConflict: true } : {}),
        updatedAt: item.updatedAt,
        coverVersion: item.coverVersion,
        error: item.error,
        agentId: item.agentId,
        agentTitle: item.agentTitle,
        agentProvider: item.agentProvider,
        agentArchived: false,
      });
    }

    // Add remote designs from the authorized bare mirror; hide a remote copy ONLY when a local copy
    // is proven identical by BOTH identity AND portable contentDigest (H7).
    if (repoId && syncAllowed && remoteIndex) {
      for (const remote of remoteIndex.designs) {
        const provenIdenticalLocally = Boolean(
          remote.contentDigest &&
            (remote.designId
              ? localDigestsById.get(remote.designId)?.has(remote.contentDigest)
              : localDigestsByNoIdSlug.get(remote.slug)?.has(remote.contentDigest)),
        );
        if (provenIdenticalLocally) continue;

        const collidesLocally = Boolean(
          (remote.designId && localDesignIds.has(remote.designId)) || localSlugsAny.has(remote.slug),
        );

        const eff = resolveEffectiveCatalogState(repoCatalog, {
          designId: remote.designId,
          slug: remote.slug,
          hasLiving: remote.hasLiving,
        });

        designs.push({
          cardId: `remote:${repoId}:${remote.slug}:${remote.designId ?? "noid"}`,
          slug: remote.slug,
          designId: remote.designId,
          source: "remote",
          title: remote.title,
          kind: remote.kind,
          artboards: remote.artboards,
          openComments: remote.openComments,
          hasLiving: remote.hasLiving,
          livingStatus: null,
          livingCandidateReady: false,
          category: eff.category,
          categoryOverride: eff.categoryOverride,
          pinned: eff.pinned,
          pinnedAt: eff.pinnedAt,
          archived: eff.archived,
          archivedAt: eff.archivedAt,
          catalogScopeType: "repo",
          catalogScopeId: repoId,
          syncScope: "github",
          repositoryId: repoId,
          originRepositoryId: null,
          remoteCommit: remote.remoteCommit,
          remoteContentDigest: remote.contentDigest || null,
          contentDigest: remote.contentDigest || null,
          catalogEntry: eff.entry,
          workspaceId: null,
          storageKey: null,
          directory: project.rootPath,
          workspaceName: null,
          orphaned: false,
          ...(collidesLocally ? { contentConflict: true } : {}),
          updatedAt: remote.updatedAt,
          coverVersion: remote.coverVersion,
          error: remote.error,
          agentId: null,
          agentTitle: null,
          agentProvider: null,
          agentArchived: false,
        });
      }
    }

    if (designs.length === 0) continue;

    designs.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (a.pinned && b.pinned && a.pinnedAt !== b.pinnedAt) {
        return (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0);
      }
      if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
      return a.cardId.localeCompare(b.cardId);
    });

    out.push({
      projectKey: project.projectKey,
      projectId: project.projectId,
      project: project.displayName,
      projectRootPath: project.rootPath,
      repositoryId: repoId,
      syncPolicy: policy,
      activeWorkspaceId: project.activeWorkspaces[0]?.id ?? null,
      remoteLastFetchedAt: repoId ? getLastRepoFetchAt(repoId) : null,
      unassigned: project.unassigned,
      designs,
    });
  }

  // Order projects: unassigned last; otherwise by most recently updated non-archived design (or overall updatedAt).
  out.sort((a, b) => {
    if (a.unassigned !== b.unassigned) return a.unassigned ? 1 : -1;
    const latestOf = (p: HomeProject) => {
      const visible = p.designs.filter((d) => !d.archived);
      const pool = visible.length > 0 ? visible : p.designs;
      return Math.max(0, ...pool.map((d) => d.updatedAt));
    };
    const diff = latestOf(b) - latestOf(a);
    if (diff !== 0) return diff;
    return a.projectKey.localeCompare(b.projectKey);
  });

  return { projects: out, hasSyncRepos };
}

/** Convenience wrapper returning only the project list (preserves existing callers/tests). */
export async function buildHomeProjects(
  paseo: PaseoApi,
  config: DesignCanvasConfig,
  options?: { paseoHome?: string; runner?: CommandRunner; now?: () => number },
): Promise<HomeProject[]> {
  return (await buildHomeIndex(paseo, config, options)).projects;
}

/**
 * Refreshes remote `design-canvas` branches and LWW-merges `catalog/home.json` across registered
 * GitHub projects with live fail-closed visibility verification, bounded concurrency, and cooldown.
 */
export async function refreshHomeRemoteRepos(
  paseo: PaseoApi,
  config: DesignCanvasConfig,
  options?: {
    repositoryId?: string;
    force?: boolean;
    getConfig?: () => DesignCanvasConfig;
    paseoHome?: string;
    runner?: CommandRunner;
    now?: () => number;
  },
): Promise<{
  refreshedRepos: string[];
  syncedCatalogs: string[];
  skippedRepos: Array<{ repositoryId: string; reason: string }>;
  errors: Array<{ repositoryId: string; error: string }>;
}> {
  const runner = options?.runner ?? defaultCommandRunner;
  const now = options?.now ?? Date.now;
  const paseoHome = options?.paseoHome ?? resolvePaseoHome();
  const registry = await buildProjectRegistry(paseo, { runner });

  const targets = options?.repositoryId
    ? (() => {
        const hit = registry.reposById.get(options.repositoryId.trim().toLowerCase());
        return hit ? [hit] : [];
      })()
    : [...registry.reposById.values()];

  const refreshedRepos: string[] = [];
  const syncedCatalogs: string[] = [];
  const skippedRepos: Array<{ repositoryId: string; reason: string }> = [];
  const errors: Array<{ repositoryId: string; error: string }> = [];

  if (config.githubSyncMode === "off") {
    for (const target of targets) {
      skippedRepos.push({ repositoryId: target.repo.repositoryId, reason: "GitHub sync is turned off." });
    }
    return { refreshedRepos, syncedCatalogs, skippedRepos, errors };
  }

  let cursor = 0;
  const workers = Array.from({ length: Math.min(MAX_CONCURRENT_REMOTE_REFRESH, targets.length) }, async () => {
    while (cursor < targets.length) {
      const target = targets[cursor++]!;
      const repoId = target.repo.repositoryId;
      const liveCfg = options?.getConfig?.() ?? config;
      if (liveCfg.githubSyncMode === "off") {
        skippedRepos.push({ repositoryId: repoId, reason: "GitHub sync is turned off." });
        continue;
      }
      const lastAt = getLastRepoFetchAt(repoId);
      if (!options?.force && lastAt && now() - lastAt < REMOTE_REFRESH_COOLDOWN_MS) {
        skippedRepos.push({ repositoryId: repoId, reason: "Recently refreshed." });
        continue;
      }
      try {
        const res = await syncCatalogWithRemote({
          repo: target.repo,
          config,
          getConfig: options?.getConfig,
          automatic: !options?.force,
          paseoHome,
          runner,
          now,
        });
        if (res.error) {
          errors.push({ repositoryId: repoId, error: res.error });
        } else if (!res.fetched) {
          skippedRepos.push({
            repositoryId: repoId,
            reason: res.policyReason ?? `Skipped (${res.policy}).`,
          });
        } else {
          refreshedRepos.push(repoId);
          if (res.pushed || res.localChanged) syncedCatalogs.push(repoId);
        }
      } catch (error) {
        errors.push({
          repositoryId: repoId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  });
  await Promise.all(workers);

  return { refreshedRepos, syncedCatalogs, skippedRepos, errors };
}

/**
 * Serves a strictly authorized, strictly sandboxed remote cover from the local bare mirror (B2 + B5).
 */
export async function getAuthorizedRemoteCover(
  paseo: PaseoApi,
  config: DesignCanvasConfig,
  input: { repositoryId: string; slug: string; asImage: boolean },
  options?: { paseoHome?: string; runner?: CommandRunner; now?: () => number },
): Promise<{ cover: Awaited<ReturnType<typeof readRemoteDesignCover>>["cover"]; dataUrl: string | null; version: string | null }> {
  const runner = options?.runner ?? defaultCommandRunner;
  const paseoHome = options?.paseoHome ?? resolvePaseoHome();
  const registry = await buildProjectRegistry(paseo, { runner });
  const auth = await authorizeRegisteredRepo(registry, input.repositoryId, config, {
    mode: "cached",
    paseoHome,
    runner,
    now: options?.now,
  });
  if (!auth?.policy.allowed) {
    return { cover: null, dataUrl: null, version: null };
  }
  return readRemoteDesignCover(auth.repo.repositoryId, input.slug, {
    paseoHome,
    runner,
    asImage: input.asImage,
    repoNodeId: auth.policy.repoNodeId ?? null,
  });
}

/**
 * Pulls a single remote-only design into a verified target workspace belonging to the same project
 * (or opens the project's root directory as a workspace when none is active), without pushing any
 * unrelated local designs (B4).
 */
export async function pullAndPrepareRemoteDesign(
  paseo: PaseoApi,
  config: DesignCanvasConfig,
  input: {
    repositoryId: string;
    slug: string;
    designId?: string | null;
    expectedCommit?: string | null;
    expectedContentDigest?: string | null;
    workspaceId?: string | null;
  },
  options?: {
    getConfig?: () => DesignCanvasConfig;
    paseoHome?: string;
    runner?: CommandRunner;
    now?: () => number;
  },
): Promise<{ workspaceId: string; storageKey: string | null; slug: string; alreadyLocal: boolean }> {
  const runner = options?.runner ?? defaultCommandRunner;
  const paseoHome = options?.paseoHome ?? resolvePaseoHome();
  const registry = await buildProjectRegistry(paseo, { runner });
  const auth = await authorizeRegisteredRepo(registry, input.repositoryId, config, {
    mode: "live",
    paseoHome,
    runner,
    now: options?.now,
  });
  if (!auth) {
    throw new Error(`Repository "${input.repositoryId}" is not associated with any registered Paseo project on this host.`);
  }
  if (!auth.policy.allowed) {
    throw new Error(auth.policy.reason ?? `Repository "${auth.repo.nameWithOwner}" is blocked by sync policy (${auth.policy.policy}).`);
  }

  let targetWorkspace: WorkspaceEntry | null = null;
  if (input.workspaceId) {
    const match = auth.project.activeWorkspaces.find((w) => w.id === input.workspaceId);
    if (!match) {
      throw new Error(`Workspace ${input.workspaceId} does not belong to project "${auth.project.displayName}".`);
    }
    targetWorkspace = match;
  } else if (auth.project.activeWorkspaces.length > 0) {
    targetWorkspace = auth.project.activeWorkspaces[0]!;
  } else if (auth.project.rootPath) {
    const info = await lstat(auth.project.rootPath).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Project directory is not available on disk: ${auth.project.rootPath}`);
    }
    const opened = await paseo.workspaces.open({ cwd: auth.project.rootPath });
    targetWorkspace = await workspaceInfo(paseo, opened.id);
  }

  if (!targetWorkspace) {
    throw new Error(`No workspace or local checkout is available for project "${auth.project.displayName}".`);
  }

  // Verify the ACTUAL target workspace resolves to the exact same GitHub repository (H2).
  const targetRepo = await detectGitHubRepo(targetWorkspace.directory, { runner });
  if (!targetRepo || targetRepo.repositoryId !== auth.repo.repositoryId) {
    throw new Error(
      `Selected workspace "${targetWorkspace.name}" does not point to GitHub repository "${auth.repo.nameWithOwner}".`,
    );
  }

  const storage = await resolveStorageLocation({
    workspaceRoot: targetWorkspace.directory,
    workspaceId: targetWorkspace.id,
    config,
    paseoHome,
  });

  const pulled = await pullRemoteDesignOnly({
    repo: targetRepo,
    storageRoot: storage.storageRoot,
    workspaceId: targetWorkspace.id,
    workspaceRoot: targetWorkspace.directory,
    slug: input.slug,
    expectedDesignId: input.designId,
    expectedCommit: input.expectedCommit,
    expectedContentDigest: input.expectedContentDigest,
    config,
    getConfig: options?.getConfig,
    meta: {
      workspaceId: targetWorkspace.id,
      workspaceRoot: targetWorkspace.directory,
      projectId: targetWorkspace.projectId ?? auth.project.projectId,
      project: targetWorkspace.project || auth.project.displayName,
      projectRootPath: targetWorkspace.projectRootPath ?? auth.project.rootPath,
      repositoryId: targetRepo.repositoryId,
      workspaceName: targetWorkspace.name,
    },
    paseoHome,
    runner,
    now: options?.now,
  });

  return {
    workspaceId: targetWorkspace.id,
    storageKey: storage.storageKey,
    slug: pulled.slug,
    alreadyLocal: pulled.alreadyLocal,
  };
}
