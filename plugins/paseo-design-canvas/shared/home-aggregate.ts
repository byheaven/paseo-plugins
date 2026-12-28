import { mergeCatalogEntries } from "./catalog-lww";
import {
  type DesignCategory,
  designIdSchema,
  formatCatalogScopeKey,
  type HomeCatalogEntry,
} from "./design";
import type { HomeDesign, HomeProject, RepoPolicyStatus } from "./rpc";

export interface HostHomeInput {
  readonly serverId: string;
  readonly hostLabel: string;
  readonly projects: readonly HomeProject[];
  readonly hasSyncRepos: boolean;
  /** Why this computer cannot be reached right now; its designs are the ones it last reported. */
  readonly unavailable?: HostUnavailableReason | null;
}

export type HostUnavailableReason = "offline" | "failed";

export interface UnavailableHostNotice {
  /** Null for a computer that has not even said which one it is. */
  readonly hostLabel: string | null;
  readonly serverId: string;
  readonly reason: HostUnavailableReason;
}

/** Where a cover can come from: any computer that has exactly the same version of the design. */
export interface DesignCoverSource {
  readonly serverId: string;
  readonly request: { slug: string; storageKey?: string; workspaceId?: string; repositoryId?: string };
}

/** A computer that has the design, and how to ask it for older versions. */
export interface DesignVersionSource {
  readonly serverId: string;
  readonly hostLabel: string;
  readonly design: { readonly slug: string; readonly storageKey?: string; readonly workspaceId?: string };
}

export interface AggregatedHomeDesign extends HomeDesign {
  /** Globally stable canonical key (`${projectKey}::${bucketKey}`) used for React keys, sorting, and cover caching. */
  readonly identityKey: string;
  readonly ownerServerId: string;
  readonly ownerHostLabel: string;
  /** Authoritative host & designId for Pin/Archive/Category mutations (kept canonical even if display primary lacks designId). */
  readonly catalogTargetServerId: string;
  readonly primaryOpenDesignId: string | null;
  readonly projectKey: string;
  readonly projectLabel: string;
  /** A computer that cannot be reached and last reported a newer version than the one shown. */
  readonly newerOnHostLabel: string | null;
  /** Set when no computer that has this design can be reached. */
  readonly unavailable: HostUnavailableReason | null;
  /** Computers where it was opened first, and among them the card's own. */
  readonly coverSources: readonly DesignCoverSource[];
  readonly versionSources: readonly DesignVersionSource[];
  readonly observedMaxStampTs: number;
  readonly observedMaxStampSeq: number;
}

/** Something changed since the user last looked. Computers that do not keep track of it never say so. */
export function isUnseen({ seenAt, updatedAt }: Pick<HomeDesign, "seenAt" | "updatedAt">): boolean {
  return seenAt !== undefined && updatedAt > seenAt;
}

/** What the user just asked for and no computer has confirmed yet. */
export interface PendingCardState {
  readonly pinned?: boolean;
  readonly archived?: boolean;
}

export interface AggregatedHomeProject {
  readonly projectKey: string;
  readonly projectId: string | null;
  readonly project: string;
  /** Set when two host-isolated non-GitHub projects share the same display name. */
  readonly hostDisambiguator: string | null;
  readonly repositoryId: string | null;
  readonly syncPolicy: RepoPolicyStatus | null;
  readonly unassigned: boolean;
  readonly designs: readonly AggregatedHomeDesign[];
}

export interface AggregatedCrossHostHome {
  readonly projects: readonly AggregatedHomeProject[];
  readonly hasSyncRepos: boolean;
  readonly unavailableHosts: readonly UnavailableHostNotice[];
}

interface RawHostCopy {
  readonly serverId: string;
  readonly hostLabel: string;
  readonly unavailable: HostUnavailableReason | null;
  readonly hostProject: HomeProject;
  readonly design: HomeDesign;
  readonly normalizedRepoId: string | null;
  readonly normalizedOriginRepoId: string | null;
  readonly validDesignId: string | null;
  readonly effectiveDigest: string | null;
}

interface ProjectBucket {
  readonly projectKey: string;
  projectId: string | null;
  projectName: string;
  readonly repositoryId: string | null;
  syncPolicy: RepoPolicyStatus | null;
  readonly unassigned: boolean;
  readonly ownerServerId: string | null;
  readonly ownerHostLabel: string | null;
  readonly copies: RawHostCopy[];
}

function normalizeRepoId(value: string | null | undefined): string | null {
  const trimmed = value?.trim().toLowerCase();
  return trimmed && /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(trimmed) ? trimmed : null;
}

function validDesignId(value: string | null | undefined): string | null {
  return value && designIdSchema.safeParse(value).success ? value : null;
}

function effectiveContentDigest(design: HomeDesign): string | null {
  const digest = design.contentDigest?.trim() || design.remoteContentDigest?.trim() || "";
  return digest || null;
}

function syncPolicyRank(policy: RepoPolicyStatus | null): number {
  if (policy === "allowed_private" || policy === "allowed_public") return 4;
  if (policy === "blocked_public") return 3;
  if (policy === "blocked_unknown") return 2;
  if (policy === "sync_off") return 1;
  return 0;
}

function availabilityTier(design: HomeDesign): number {
  if (design.source === "local" && !design.orphaned && design.workspaceId) return 3;
  if (design.source === "local") return 2;
  return 1;
}

function updatedAtOf(copy: RawHostCopy): number {
  return Number.isFinite(copy.design.updatedAt) ? copy.design.updatedAt : 0;
}

/** Orders copies with the same content by how directly they open. */
function compareSameContent(a: RawHostCopy, b: RawHostCopy, preferredHostId: string | null): number {
  const tier = availabilityTier(b.design) - availabilityTier(a.design);
  if (tier !== 0) return tier;
  if (a.serverId !== b.serverId) {
    if (a.serverId === preferredHostId) return -1;
    if (b.serverId === preferredHostId) return 1;
    return a.serverId.localeCompare(b.serverId);
  }
  return a.design.cardId.localeCompare(b.design.cardId);
}

/**
 * The copy a card stands for: readable, on a computer that answers, and the newest version there.
 * Computers that hold that same version compete only on how directly it opens.
 */
function pickPrimaryCopy(copies: readonly RawHostCopy[], preferredHostId: string | null): RawHostCopy {
  const narrow = (pool: readonly RawHostCopy[], keep: (copy: RawHostCopy) => boolean) => {
    const kept = pool.filter(keep);
    return kept.length > 0 ? kept : pool;
  };
  const pool = narrow(
    narrow(copies, (copy) => copy.design.error === null),
    (copy) => copy.unavailable === null,
  );
  const newestAt = Math.max(...pool.map(updatedAtOf));
  const newest = pool.filter((copy) => updatedAtOf(copy) === newestAt);
  const digests = new Set(newest.map((copy) => copy.effectiveDigest).filter((digest) => digest !== null));
  const current = pool.filter(
    (copy) => newest.includes(copy) || (copy.effectiveDigest !== null && digests.has(copy.effectiveDigest)),
  );
  return [...current].sort((a, b) => compareSameContent(a, b, preferredHostId))[0]!;
}

function newerElsewhere(primary: RawHostCopy, copies: readonly RawHostCopy[]): RawHostCopy | null {
  return (
    copies.find(
      (copy) =>
        copy.unavailable !== null &&
        primary.unavailable === null &&
        updatedAtOf(copy) > updatedAtOf(primary) &&
        copy.effectiveDigest !== null &&
        copy.effectiveDigest !== primary.effectiveDigest,
    ) ?? null
  );
}

/** One copy per computer, the current one first; each can have kept older versions of its own. */
function versionSourcesOf(primary: RawHostCopy, copies: readonly RawHostCopy[]): DesignVersionSource[] {
  const byHost = new Map<string, DesignVersionSource>();
  for (const { serverId, hostLabel, design } of [primary, ...copies]) {
    const { source, slug, storageKey, workspaceId } = design;
    if (source !== "local" || byHost.has(serverId) || !(storageKey || workspaceId)) continue;
    byHost.set(serverId, {
      serverId,
      hostLabel,
      design: storageKey ? { slug, storageKey } : { slug, workspaceId: workspaceId! },
    });
  }
  return [...byHost.values()];
}

function coverSourceOf({ serverId, design, normalizedRepoId }: RawHostCopy): DesignCoverSource | null {
  const { slug, storageKey, workspaceId } = design;
  if (design.source === "remote") {
    return normalizedRepoId ? { serverId, request: { slug, repositoryId: normalizedRepoId } } : null;
  }
  if (storageKey) return { serverId, request: { slug, storageKey } };
  return workspaceId ? { serverId, request: { slug, workspaceId } } : null;
}

function coverSourcesOf(primary: RawHostCopy, copies: readonly RawHostCopy[]): DesignCoverSource[] {
  const same = copies.filter(
    (copy) =>
      copy !== primary &&
      copy.serverId !== primary.serverId &&
      copy.effectiveDigest !== null &&
      copy.effectiveDigest === primary.effectiveDigest,
  );
  // Where nobody opened it, a page that draws itself with a script is pictured without it, and comes out empty.
  const rank = ({ design }: RawHostCopy) => (design.unopened ? 1 : 0);
  return [primary, ...same]
    .sort((a, b) => rank(a) - rank(b))
    .map(coverSourceOf)
    .filter((source) => source !== null);
}

/** Deterministic total order for Home cards: pinned -> pinnedAt -> updatedAt -> canonical identityKey. */
export function compareAggregatedCards<
  T extends Pick<AggregatedHomeDesign, "pinned" | "pinnedAt" | "updatedAt" | "identityKey">,
>(a: T, b: T): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  if (a.pinned && b.pinned) {
    const aPin = a.pinnedAt ?? 0;
    const bPin = b.pinnedAt ?? 0;
    if (aPin !== bPin) return bPin - aPin;
  }
  const aUpd = Number.isFinite(a.updatedAt) ? a.updatedAt : 0;
  const bUpd = Number.isFinite(b.updatedAt) ? b.updatedAt : 0;
  if (aUpd !== bUpd) return bUpd - aUpd;
  return a.identityKey.localeCompare(b.identityKey);
}

export function catalogOverrideKey(input: {
  serverId: string;
  scopeType: "repo" | "local";
  scopeId: string;
  designId: string | null;
  slug: string;
}): string {
  const scopeKey = formatCatalogScopeKey(input.scopeType, input.scopeId);
  const id = validDesignId(input.designId);
  const entryKey = id ? `id:${id}` : `slug:${input.slug}`;
  return input.scopeType === "repo" ? `${scopeKey}::${entryKey}` : `${input.serverId}::${scopeKey}::${entryKey}`;
}

function entryMatchesIdentity(
  entry: HomeCatalogEntry | null | undefined,
  copyDesignId: string | null,
  targetDesignId: string | null,
): boolean {
  if (!entry) return false;
  if (targetDesignId) {
    // Preserve D1 isolation: when canonical bucket carries a designId, NEVER absorb an unmigrated
    // legacy `slug:*` catalog entry from a no-ID copy that was only folded for display.
    return copyDesignId === targetDesignId || entry.designId === targetDesignId;
  }
  return copyDesignId === null;
}

function maxStampOfEntry(entry: HomeCatalogEntry | null | undefined): { ts: number; seq: number } {
  if (!entry) return { ts: 0, seq: 0 };
  return {
    ts: Math.max(entry.pinnedStamp?.ts ?? 0, entry.archivedStamp?.ts ?? 0, entry.categoryStamp?.ts ?? 0),
    seq: Math.max(entry.pinnedStamp?.seq ?? 0, entry.archivedStamp?.seq ?? 0, entry.categoryStamp?.seq ?? 0),
  };
}

function pickCatalogOwnerCopy(
  primary: RawHostCopy,
  copies: readonly RawHostCopy[],
  canonicalDesignId: string | null,
): RawHostCopy {
  if (canonicalDesignId) {
    // Prefer a healthy copy carrying the canonical designId (and repo scope when available) so
    // catalog mutations target `id:<designId>` on the authoritative repo scope, never a legacy no-ID copy.
    const idBearing = copies.filter((c) => c.validDesignId === canonicalDesignId);
    if (idBearing.length > 0) {
      const sortedId = [...idBearing].sort((a, b) => {
        if (!a.unavailable !== !b.unavailable) return a.unavailable ? 1 : -1;
        const aRepo = a.design.catalogScopeType === "repo" ? 1 : 0;
        const bRepo = b.design.catalogScopeType === "repo" ? 1 : 0;
        if (aRepo !== bRepo) return bRepo - aRepo;
        if (a.serverId === primary.serverId && b.serverId !== primary.serverId) return -1;
        if (b.serverId === primary.serverId && a.serverId !== primary.serverId) return 1;
        return a.serverId.localeCompare(b.serverId);
      });
      return sortedId[0]!;
    }
  }
  return primary;
}

function resolveMergedCatalogPresentation(input: {
  primary: RawHostCopy;
  catalogOwner: RawHostCopy;
  canonicalDesignId: string | null;
  copies: readonly RawHostCopy[];
  catalogOverrides?: ReadonlyMap<string, HomeCatalogEntry>;
}): {
  pinned: boolean;
  pinnedAt: number | null;
  archived: boolean;
  archivedAt: number | null;
  categoryOverride: DesignCategory | null;
  category: DesignCategory;
  mergedEntry: HomeCatalogEntry | null;
  observedMaxStampTs: number;
  observedMaxStampSeq: number;
} {
  const canonicalId = input.canonicalDesignId;
  let merged: HomeCatalogEntry | undefined;
  let maxTs = 0;
  let maxSeq = 0;

  // 1. Merge all explicit LWW catalog entries strictly matching the bucket's canonical identity (D1-safe).
  for (const copy of input.copies) {
    if (!entryMatchesIdentity(copy.design.catalogEntry, copy.validDesignId, canonicalId)) continue;
    const entry = copy.design.catalogEntry!;
    const stats = maxStampOfEntry(entry);
    if (stats.ts > maxTs) maxTs = stats.ts;
    if (stats.seq > maxSeq) maxSeq = stats.seq;
    merged = mergeCatalogEntries(merged, entry);
  }

  // 2. Fold any locally confirmed post-mutation override (prevents stale peer snapshots from bouncing).
  if (input.catalogOverrides && input.catalogOverrides.size > 0) {
    const ownerKey = catalogOverrideKey({
      serverId: input.catalogOwner.serverId,
      scopeType: input.catalogOwner.design.catalogScopeType,
      scopeId: input.catalogOwner.design.catalogScopeId,
      designId: canonicalId,
      slug: input.catalogOwner.design.slug,
    });
    const override = input.catalogOverrides.get(ownerKey);
    if (override) {
      const stats = maxStampOfEntry(override);
      if (stats.ts > maxTs) maxTs = stats.ts;
      if (stats.seq > maxSeq) maxSeq = stats.seq;
      merged = mergeCatalogEntries(merged, override);
    }
    const repoScopeId = input.catalogOwner.normalizedRepoId ?? input.primary.normalizedRepoId;
    if (repoScopeId && input.catalogOwner.design.catalogScopeType !== "repo") {
      const repoOverrideKey = catalogOverrideKey({
        serverId: input.catalogOwner.serverId,
        scopeType: "repo",
        scopeId: repoScopeId,
        designId: canonicalId,
        slug: input.catalogOwner.design.slug,
      });
      const repoOverride = input.catalogOverrides.get(repoOverrideKey);
      if (repoOverride) {
        const stats = maxStampOfEntry(repoOverride);
        if (stats.ts > maxTs) maxTs = stats.ts;
        if (stats.seq > maxSeq) maxSeq = stats.seq;
        merged = mergeCatalogEntries(merged, repoOverride);
      }
    }
  }

  // 3. Mixed-version fallback ONLY for fields with zero explicit LWW stamps anywhere in the canonical identity.
  //    An unstamped legacy peer NEVER overrides an explicit tombstone (`pinned: false`, `archived: false`, `category: null`).
  const compatibleCopies = input.copies.filter((c) => (canonicalId ? c.validDesignId === canonicalId : c.validDesignId === null));
  const fallbackPool = compatibleCopies.length > 0 ? compatibleCopies : [input.catalogOwner];

  let pinned: boolean;
  let pinnedAt: number | null;
  if (merged?.pinnedStamp !== undefined) {
    pinned = Boolean(merged.pinned);
    pinnedAt = pinned ? merged.pinnedStamp.ts : null;
  } else {
    const pinnedCopy = fallbackPool
      .filter((c) => c.design.pinned)
      .sort((a, b) => (b.design.pinnedAt ?? 0) - (a.design.pinnedAt ?? 0))[0];
    pinned = Boolean(pinnedCopy);
    pinnedAt = pinned ? (pinnedCopy?.design.pinnedAt ?? null) : null;
    if (pinnedAt && pinnedAt > maxTs) maxTs = pinnedAt;
  }

  let archived: boolean;
  let archivedAt: number | null;
  if (merged?.archivedStamp !== undefined) {
    archived = Boolean(merged.archived);
    archivedAt = archived ? merged.archivedStamp.ts : null;
  } else {
    const archivedCopy = fallbackPool
      .filter((c) => c.design.archived)
      .sort((a, b) => (b.design.archivedAt ?? 0) - (a.design.archivedAt ?? 0))[0];
    archived = Boolean(archivedCopy);
    archivedAt = archived ? (archivedCopy?.design.archivedAt ?? null) : null;
    if (archivedAt && archivedAt > maxTs) maxTs = archivedAt;
  }

  let categoryOverride: DesignCategory | null;
  if (merged?.categoryStamp !== undefined) {
    categoryOverride = merged.category === "live" || merged.category === "new" ? merged.category : null;
  } else {
    categoryOverride =
      input.catalogOwner.design.categoryOverride ??
      fallbackPool.find((c) => c.design.categoryOverride !== null)?.design.categoryOverride ??
      null;
  }

  const anyHasLiving = fallbackPool.some((c) => c.design.hasLiving);
  const category: DesignCategory = categoryOverride ?? (anyHasLiving ? "live" : "new");

  return {
    pinned,
    pinnedAt,
    archived,
    archivedAt,
    categoryOverride,
    category,
    mergedEntry: merged && Object.keys(merged).length > 0 ? merged : null,
    observedMaxStampTs: maxTs,
    observedMaxStampSeq: maxSeq,
  };
}

/**
 * Single-pass lossless cross-host & single-host Design Home aggregator:
 * - Unifies GitHub projects strictly by verified `repositoryId` (`repo:<owner/repo>`), keeping
 *   non-GitHub projects strictly host-isolated (zero false name collisions).
 * - Rescues unassigned orphans strictly under source provenance: an explicit `originRepositoryId`
 *   matches only its exact `repo:<id>` project (never falling through to an unrelated project),
 *   and repo-less unassigned copies rescue only into a unique `repo:*` or same-host project.
 * - Collapses all copies sharing a canonical identity into strictly 1 primary card (order-independent
 *   and D1-safe), separating display primary from canonical catalog identity so legacy no-ID copies
 *   never hijack ID-bearing organization state.
 */
export function aggregateCrossHostHome(
  hosts: readonly HostHomeInput[],
  options?: {
    preferredHostId?: string | null;
    unavailableHosts?: readonly UnavailableHostNotice[];
    catalogOverrides?: ReadonlyMap<string, HomeCatalogEntry>;
    /** By `identityKey`, like `seenHere`. */
    pendingStates?: ReadonlyMap<string, PendingCardState>;
    /** When a design was last looked at in this app, which its computer may not have heard yet. */
    seenHere?: ReadonlyMap<string, number>;
  },
): AggregatedCrossHostHome {
  const preferredHostId = options?.preferredHostId ?? null;
  const sortedHosts = [...hosts].sort((a, b) => a.serverId.localeCompare(b.serverId));

  let hasSyncRepos = false;
  const rawCopies: RawHostCopy[] = [];
  const projectBuckets = new Map<string, ProjectBucket>();

  const ensureProjectBucket = (
    key: string,
    init: Omit<ProjectBucket, "projectKey" | "copies">,
  ): ProjectBucket => {
    const existing = projectBuckets.get(key);
    if (existing) {
      if (!existing.projectName && init.projectName) existing.projectName = init.projectName;
      if (!existing.projectId && init.projectId) existing.projectId = init.projectId;
      if (syncPolicyRank(init.syncPolicy) > syncPolicyRank(existing.syncPolicy)) {
        existing.syncPolicy = init.syncPolicy;
      }
      return existing;
    }
    const created: ProjectBucket = { projectKey: key, ...init, copies: [] };
    projectBuckets.set(key, created);
    return created;
  };

  // Track designId -> owning non-unassigned projects (separating repo projects from same-host local projects).
  const designIdToRepoProjects = new Map<string, Set<string>>();
  const designIdToHostLocalProjects = new Map<string, Set<string>>();

  for (const host of sortedHosts) {
    if (host.hasSyncRepos) hasSyncRepos = true;
    for (const proj of host.projects) {
      const repoId = normalizeRepoId(proj.repositoryId);
      if (
        repoId &&
        (proj.syncPolicy === "allowed_private" ||
          proj.syncPolicy === "allowed_public" ||
          proj.syncPolicy === "blocked_unknown")
      ) {
        hasSyncRepos = true;
      }

      if (!proj.unassigned) {
        const key = repoId ? `repo:${repoId}` : `host:${host.serverId}:${proj.projectKey}`;
        ensureProjectBucket(key, {
          projectId: proj.projectId,
          projectName: proj.project.trim() || (repoId ? repoId.split("/")[1] ?? repoId : proj.projectKey),
          repositoryId: repoId,
          syncPolicy: proj.syncPolicy,
          unassigned: false,
          ownerServerId: repoId ? null : host.serverId,
          ownerHostLabel: repoId ? null : host.hostLabel,
        });
      }

      for (const design of proj.designs) {
        const dId = validDesignId(design.designId);
        const copy: RawHostCopy = {
          serverId: host.serverId,
          hostLabel: host.hostLabel,
          unavailable: host.unavailable ?? null,
          hostProject: proj,
          design,
          normalizedRepoId: normalizeRepoId(design.repositoryId) ?? repoId,
          normalizedOriginRepoId: normalizeRepoId(design.originRepositoryId),
          validDesignId: dId,
          effectiveDigest: effectiveContentDigest(design),
        };
        rawCopies.push(copy);

        if (!proj.unassigned && dId) {
          if (repoId) {
            const set = designIdToRepoProjects.get(dId) ?? new Set<string>();
            set.add(`repo:${repoId}`);
            designIdToRepoProjects.set(dId, set);
          } else {
            const hostKey = `${host.serverId}::${dId}`;
            const set = designIdToHostLocalProjects.get(hostKey) ?? new Set<string>();
            set.add(`host:${host.serverId}:${proj.projectKey}`);
            designIdToHostLocalProjects.set(hostKey, set);
          }
        }
      }
    }
  }

  // Pass 2: place every copy into its canonical project bucket under strict provenance constraints.
  for (const copy of rawCopies) {
    const proj = copy.hostProject;
    let targetKey: string | null = null;

    if (!proj.unassigned) {
      const repoId = normalizeRepoId(proj.repositoryId);
      targetKey = repoId ? `repo:${repoId}` : `host:${copy.serverId}:${proj.projectKey}`;
    } else {
      const repoHint = copy.normalizedRepoId ?? copy.normalizedOriginRepoId;
      if (repoHint) {
        // Explicit repo provenance matches ONLY that exact repository; never fall through to another project.
        if (projectBuckets.has(`repo:${repoHint}`)) {
          targetKey = `repo:${repoHint}`;
        }
      } else if (copy.validDesignId) {
        const repoOwners = designIdToRepoProjects.get(copy.validDesignId);
        const sameHostOwners = designIdToHostLocalProjects.get(`${copy.serverId}::${copy.validDesignId}`);
        const totalCandidates = new Set<string>([...(repoOwners ?? []), ...(sameHostOwners ?? [])]);
        if (totalCandidates.size === 1) {
          targetKey = [...totalCandidates][0]!;
        }
      }
    }

    if (targetKey && projectBuckets.has(targetKey)) {
      projectBuckets.get(targetKey)!.copies.push(copy);
    } else {
      const unassignedBucket = ensureProjectBucket("unassigned", {
        projectId: null,
        projectName: "",
        repositoryId: null,
        syncPolicy: null,
        unassigned: true,
        ownerServerId: null,
        ownerHostLabel: null,
      });
      unassignedBucket.copies.push(copy);
    }
  }

  // Detect duplicate display names among host-isolated non-GitHub projects so UI can disambiguate them.
  const nonGitNameCounts = new Map<string, number>();
  for (const bucket of projectBuckets.values()) {
    if (bucket.unassigned || bucket.repositoryId || bucket.copies.length === 0) continue;
    const norm = bucket.projectName.trim().toLowerCase();
    if (!norm) continue;
    nonGitNameCounts.set(norm, (nonGitNameCounts.get(norm) ?? 0) + 1);
  }

  // Pass 3: single-pass canonical deduplication inside each project bucket.
  const outProjects: AggregatedHomeProject[] = [];

  for (const bucket of projectBuckets.values()) {
    if (bucket.copies.length === 0) continue;

    // Count distinct designIds claiming each slug across ALL hosts in this project (order-independent).
    const slugToDesignIds = new Map<string, Set<string>>();
    if (!bucket.unassigned) {
      for (const copy of bucket.copies) {
        if (!copy.validDesignId) continue;
        const set = slugToDesignIds.get(copy.design.slug) ?? new Set<string>();
        set.add(copy.validDesignId);
        slugToDesignIds.set(copy.design.slug, set);
      }
    }

    const identityBuckets = new Map<string, { canonicalDesignId: string | null; copies: RawHostCopy[] }>();
    for (const copy of bucket.copies) {
      let localKey: string;
      let canonicalDesignId: string | null = copy.validDesignId;
      if (bucket.unassigned) {
        // Keep unassigned designs from different origin repos or different hosts strictly isolated.
        const originRepo = copy.normalizedRepoId ?? copy.normalizedOriginRepoId;
        if (copy.validDesignId) {
          localKey = originRepo
            ? `id:${copy.validDesignId}@repo:${originRepo}`
            : `id:${copy.validDesignId}@host:${copy.serverId}`;
        } else {
          localKey = `orphan:${copy.serverId}:${copy.design.storageKey ?? copy.design.workspaceId ?? copy.design.cardId}:${copy.design.slug}`;
        }
      } else if (copy.validDesignId) {
        localKey = `id:${copy.validDesignId}`;
      } else {
        const claimingIds = slugToDesignIds.get(copy.design.slug);
        if (claimingIds && claimingIds.size === 1) {
          const soleId = [...claimingIds][0]!;
          localKey = `id:${soleId}`;
          canonicalDesignId = soleId;
        } else {
          localKey = `slug:${copy.design.slug}`;
          canonicalDesignId = null;
        }
      }
      const existing = identityBuckets.get(localKey);
      if (existing) {
        existing.copies.push(copy);
      } else {
        identityBuckets.set(localKey, { canonicalDesignId, copies: [copy] });
      }
    }

    const normNonGitName = !bucket.unassigned && !bucket.repositoryId ? bucket.projectName.trim().toLowerCase() : "";
    const hostDisambiguator =
      normNonGitName && (nonGitNameCounts.get(normNonGitName) ?? 0) > 1 ? bucket.ownerHostLabel : null;

    const aggregatedDesigns: AggregatedHomeDesign[] = [];

    for (const [localKey, { canonicalDesignId, copies }] of identityBuckets.entries()) {
      const primary = pickPrimaryCopy(copies, preferredHostId);
      const catalogOwner = pickCatalogOwnerCopy(primary, copies, canonicalDesignId);
      const identityKey = `${bucket.projectKey}::${localKey}`;

      const catalog = resolveMergedCatalogPresentation({
        primary,
        catalogOwner,
        canonicalDesignId,
        copies,
        catalogOverrides: options?.catalogOverrides,
      });
      const pending = options?.pendingStates?.get(identityKey);
      const pinned = pending?.pinned ?? catalog.pinned;
      const seenTimes = [options?.seenHere?.get(identityKey), ...copies.map((copy) => copy.design.seenAt)].filter(
        (at) => at !== undefined,
      );

      aggregatedDesigns.push({
        ...primary.design,
        designId: canonicalDesignId,
        catalogScopeType: catalogOwner.design.catalogScopeType,
        catalogScopeId: catalogOwner.design.catalogScopeId,
        syncScope: catalogOwner.design.syncScope,
        identityKey,
        ownerServerId: primary.serverId,
        ownerHostLabel: primary.hostLabel,
        catalogTargetServerId: catalogOwner.serverId,
        primaryOpenDesignId: primary.validDesignId,
        projectKey: bucket.projectKey,
        projectLabel: bucket.projectName,
        newerOnHostLabel: newerElsewhere(primary, copies)?.hostLabel ?? null,
        unavailable: primary.unavailable,
        coverSources: coverSourcesOf(primary, copies),
        versionSources: versionSourcesOf(primary, copies),
        contentDigest: primary.effectiveDigest,
        catalogEntry: catalog.mergedEntry,
        pinned,
        pinnedAt: pinned === catalog.pinned ? catalog.pinnedAt : pinned ? Number.MAX_SAFE_INTEGER : null,
        archived: pending?.archived ?? catalog.archived,
        archivedAt: catalog.archivedAt,
        categoryOverride: catalog.categoryOverride,
        category: catalog.category,
        seenAt: seenTimes.length > 0 ? Math.max(...seenTimes) : undefined,
        observedMaxStampTs: catalog.observedMaxStampTs,
        observedMaxStampSeq: catalog.observedMaxStampSeq,
      });
    }

    aggregatedDesigns.sort(compareAggregatedCards);

    outProjects.push({
      projectKey: bucket.projectKey,
      projectId: bucket.projectId,
      project: bucket.projectName,
      hostDisambiguator,
      repositoryId: bucket.repositoryId,
      syncPolicy: bucket.syncPolicy,
      unassigned: bucket.unassigned,
      designs: aggregatedDesigns,
    });
  }

  // Deterministic total project order: unassigned last -> latest visible updatedAt desc -> projectKey asc.
  outProjects.sort((a, b) => {
    if (a.unassigned !== b.unassigned) return a.unassigned ? 1 : -1;
    const latestOf = (p: AggregatedHomeProject) => {
      const visible = p.designs.filter((d) => !d.archived);
      const pool = visible.length > 0 ? visible : p.designs;
      return Math.max(0, ...pool.map((d) => (Number.isFinite(d.updatedAt) ? d.updatedAt : 0)));
    };
    const diff = latestOf(b) - latestOf(a);
    if (diff !== 0) return diff;
    return a.projectKey.localeCompare(b.projectKey);
  });

  return {
    projects: outProjects,
    hasSyncRepos,
    unavailableHosts: [...(options?.unavailableHosts ?? [])].sort((a, b) => a.serverId.localeCompare(b.serverId)),
  };
}

/**
 * Computes a complete canonical structural digest over all visible, actionable, routing, and
 * catalog fields of an aggregated Home snapshot (excluding volatile fields
 * such as `remoteLastFetchedAt`), so unchanged refreshes trigger zero state updates or redraws.
 */
export function computeHomeSnapshotDigest(home: AggregatedCrossHostHome): string {
  return JSON.stringify({
    hasSyncRepos: home.hasSyncRepos,
    unavailableHosts: home.unavailableHosts,
    projects: home.projects.map((p) => ({
      projectKey: p.projectKey,
      project: p.project,
      hostDisambiguator: p.hostDisambiguator,
      repositoryId: p.repositoryId,
      syncPolicy: p.syncPolicy,
      unassigned: p.unassigned,
      designs: p.designs.map((d) => ({
        identityKey: d.identityKey,
        ownerServerId: d.ownerServerId,
        ownerHostLabel: d.ownerHostLabel,
        catalogTargetServerId: d.catalogTargetServerId,
        primaryOpenDesignId: d.primaryOpenDesignId,
        cardId: d.cardId,
        slug: d.slug,
        designId: d.designId,
        source: d.source,
        title: d.title,
        kind: d.kind,
        artboards: d.artboards,
        openComments: d.openComments,
        hasLiving: d.hasLiving,
        livingStatus: d.livingStatus,
        livingCandidateReady: d.livingCandidateReady,
        livingStaleArtboardCount: d.livingStaleArtboardCount ?? 0,
        livingTotalArtboardCount: d.livingTotalArtboardCount ?? 0,
        category: d.category,
        categoryOverride: d.categoryOverride,
        pinned: d.pinned,
        pinnedAt: d.pinnedAt,
        archived: d.archived,
        archivedAt: d.archivedAt,
        catalogScopeType: d.catalogScopeType,
        catalogScopeId: d.catalogScopeId,
        syncScope: d.syncScope,
        repositoryId: d.repositoryId,
        remoteCommit: d.remoteCommit,
        contentDigest: d.contentDigest ?? null,
        workspaceId: d.workspaceId,
        storageKey: d.storageKey,
        workspaceName: d.workspaceName,
        unavailable: d.unavailable,
        newerOnHostLabel: d.newerOnHostLabel,
        orphaned: d.orphaned,
        updatedAt: d.updatedAt,
        coverVersion: d.coverVersion ?? null,
        error: d.error,
        coverSources: d.coverSources,
        versionSources: d.versionSources,
        unopened: Boolean(d.unopened),
        clips: d.clips ?? 0,
        clipSeconds: d.clipSeconds ?? 0,
        madeWith: d.madeWith ?? null,
        unseen: isUnseen(d),
      })),
    })),
  });
}

/** The name of its project says nothing in a title that stands under the project's own heading. */
export function titleInProject(title: string, project: string): string {
  if (!project || !title.toLowerCase().startsWith(project.toLowerCase())) return title;
  const rest = /^[\s·:：|—–-]+(.+)$/.exec(title.slice(project.length))?.[1];
  return rest ?? title;
}
