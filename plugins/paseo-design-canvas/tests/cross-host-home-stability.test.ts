import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { PluginClientContext, PluginHostSummary } from "@getpaseo/plugin/client";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { Window } from "happy-dom";
import {
  archiveHomeDesign,
  clearCrossHostHomeStoreForTests,
  getArchiveNotice,
  computeHomeCoverQueryKey,
  getCrossHostHomeState,
  loadHomeFromCache,
  mutateHomeDesignStateCrossHost,
  refreshAllOnlineHosts,
  subscribeCrossHostHomeStore,
} from "../client/cross-host-home-store";
import {
  connectDesignHostBridge,
  getCoverFrom,
  listVersionsFrom,
  openDesignOnHost,
  resetDesignHostBridgeForTests,
  restoreVersion,
} from "../client/host-bridge";
import { createHomeCache } from "../client/home-cache";
import { mountThumbnailFrame } from "../client/web/thumbnail-frame";
import { type CommandRunner, defaultCommandRunner } from "../server/github-guard";
import { clearRemoteRepoIndexCache, readCachedRemoteRepoIndex, syncCatalogWithRemote, syncWorkspaceDesigns } from "../server/github-sync";
import { mutateLocalHomeCatalog, readLocalHomeCatalog } from "../server/home-catalog";
import { clearHomeIndexCaches } from "../server/home-index";
import { keepFiles } from "../server/history";
import type { DesignLocation } from "../server/project-designs";
import * as store from "../server/store";
import { captureDesignSnapshot } from "../server/sync-bundle";
import {
  listDesignVersions as listDesignVersionsOnServer,
  restoreDesignVersion as restoreDesignVersionOnServer,
} from "../server/versions";
import { mergeCatalogEntries } from "../shared/catalog-lww";
import { EXTERNAL_DESIGN_DIR, type HomeCatalogEntry } from "../shared/design";
import {
  aggregateCrossHostHome,
  computeHomeSnapshotDigest,
  type HostHomeInput,
} from "../shared/home-aggregate";
import {
  getCover,
  type HomeDesign,
  type HomeProject,
  listDesignVersions,
  listHome,
  pullRemoteDesign,
  refreshHomeRemote,
  restoreDesignVersion,
  updateHomeDesignState,
} from "../shared/rpc";
import { DEFAULT_DESIGN_CANVAS_CONFIG as DEFAULT_CONFIG } from "../shared/settings";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@localhost",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@localhost",
    },
  });
  return stdout.trim();
}

function makeDesign(overrides: Partial<HomeDesign> & { slug: string; title: string }): HomeDesign {
  const source = overrides.source ?? "local";
  const workspaceId = overrides.workspaceId === undefined ? (source === "local" ? "wks_1" : null) : overrides.workspaceId;
  const storageKey = overrides.storageKey === undefined ? (source === "local" ? "sk-1" : null) : overrides.storageKey;
  const repoId = overrides.repositoryId === undefined ? "acme/app" : overrides.repositoryId;
  return {
    cardId: overrides.cardId ?? `${source}:${workspaceId ?? storageKey ?? repoId ?? "x"}:${overrides.slug}`,
    slug: overrides.slug,
    designId: overrides.designId === undefined ? null : overrides.designId,
    source,
    title: overrides.title,
    kind: overrides.kind ?? "prototype",
    artboards: overrides.artboards ?? 2,
    openComments: overrides.openComments ?? 0,
    hasLiving: overrides.hasLiving ?? false,
    livingStatus: overrides.livingStatus ?? null,
    livingCandidateReady: overrides.livingCandidateReady ?? false,
    category: overrides.category ?? "new",
    categoryOverride: overrides.categoryOverride ?? null,
    pinned: overrides.pinned ?? false,
    pinnedAt: overrides.pinnedAt ?? null,
    archived: overrides.archived ?? false,
    archivedAt: overrides.archivedAt ?? null,
    catalogScopeType: overrides.catalogScopeType ?? (repoId ? "repo" : "local"),
    catalogScopeId: overrides.catalogScopeId ?? (repoId ?? storageKey ?? "local-1"),
    syncScope: overrides.syncScope ?? (repoId ? "github" : "local_only"),
    repositoryId: repoId,
    remoteCommit: overrides.remoteCommit ?? null,
    remoteContentDigest: overrides.remoteContentDigest ?? null,
    contentDigest: overrides.contentDigest ?? null,
    catalogEntry: overrides.catalogEntry ?? null,
    originRepositoryId: overrides.originRepositoryId ?? null,
    workspaceId,
    storageKey,
    directory: overrides.directory ?? "/repo/ws",
    workspaceName: overrides.workspaceName ?? (source === "local" ? "main-ws" : null),
    orphaned: overrides.orphaned ?? false,
    updatedAt: overrides.updatedAt ?? 1_000_000,
    coverVersion: overrides.coverVersion ?? "v1",
    error: overrides.error ?? null,
    agentId: overrides.agentId ?? null,
    agentTitle: overrides.agentTitle ?? null,
    agentProvider: overrides.agentProvider ?? null,
    agentArchived: overrides.agentArchived ?? false,
  };
}

function makeProject(overrides: Partial<HomeProject> & { designs: HomeDesign[] }): HomeProject {
  return {
    projectKey: overrides.projectKey ?? "prj:1",
    projectId: overrides.projectId === undefined ? "prj_1" : overrides.projectId,
    project: overrides.project ?? "app",
    projectRootPath: overrides.projectRootPath === undefined ? "/repo" : overrides.projectRootPath,
    repositoryId: overrides.repositoryId === undefined ? "acme/app" : overrides.repositoryId,
    syncPolicy: overrides.syncPolicy === undefined ? "allowed_private" : overrides.syncPolicy,
    activeWorkspaceId: overrides.activeWorkspaceId === undefined ? "wks_1" : overrides.activeWorkspaceId,
    remoteLastFetchedAt: overrides.remoteLastFetchedAt ?? 1_000,
    unassigned: overrides.unassigned ?? false,
    designs: overrides.designs,
  };
}

let tempRoot: string;
let activeWin: Window | null = null;

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), "dc-cross-host-"));
  resetDesignHostBridgeForTests();
  clearCrossHostHomeStoreForTests();
  clearHomeIndexCaches();
  clearRemoteRepoIndexCache();
});

afterEach(async () => {
  resetDesignHostBridgeForTests();
  clearCrossHostHomeStoreForTests();
  setSystemTime();
  if (activeWin) {
    activeWin.happyDOM.close();
    activeWin = null;
  }
  await rm(tempRoot, { recursive: true, force: true });
});

describe("cross-host aggregation: strict deduplication, commutativity, D1 isolation, and project boundaries", () => {
  test("unifies Host A old local + Host B new local + remote mirrors into strictly 1 card per design and includes single-host public designs", () => {
    const hostA: HostHomeInput = {
      serverId: "srv_host_a",
      hostLabel: "Host A",
      hasSyncRepos: true,
      projects: [
        makeProject({
          projectKey: "prj:a_app",
          projectId: "prj_a_app",
          project: "app",
          repositoryId: "acme/app",
          activeWorkspaceId: "wks_a_old",
          designs: [
            makeDesign({
              cardId: "local:wks_a_old:feature-screens",
              slug: "feature-screens",
              designId: "d-feat0001",
              title: "Feature Screens",
              workspaceId: "wks_a_old",
              storageKey: "sk-a-old",
              workspaceName: "old-ws",
              contentDigest: "digest-old-111",
              updatedAt: 2_000,
              pinned: true,
              pinnedAt: 1_500,
              catalogEntry: {
                pinned: true,
                pinnedStamp: { ts: 1_500, seq: 2, deviceId: "dev-a" },
                slug: "feature-screens",
                designId: "d-feat0001",
              },
            }),
            makeDesign({
              cardId: "remote:acme/app:feature-screens:d-feat0001",
              slug: "feature-screens",
              designId: "d-feat0001",
              source: "remote",
              title: "Feature Screens",
              remoteCommit: "aaaaaaa1111111",
              remoteContentDigest: "digest-new-222",
              contentDigest: "digest-new-222",
              updatedAt: 5_000,
            }),
          ],
        }),
        // Unassigned orphan missing designId & project repo, carrying only originRepositoryId clue
        makeProject({
          projectKey: "unassigned",
          projectId: null,
          project: "",
          projectRootPath: null,
          repositoryId: null,
          syncPolicy: null,
          activeWorkspaceId: null,
          unassigned: true,
          designs: [
            makeDesign({
              cardId: "local:sk-journey:user-journey",
              slug: "user-journey",
              designId: null,
              title: "User Journey",
              workspaceId: null,
              storageKey: "sk-journey",
              orphaned: true,
              repositoryId: null,
              originRepositoryId: "acme/app",
              catalogScopeType: "local",
              catalogScopeId: "sk-journey",
              syncScope: "local_only",
              contentDigest: "digest-journey-1",
              updatedAt: 3_000,
            }),
          ],
        }),
      ],
    };

    const hostB: HostHomeInput = {
      serverId: "srv_host_b",
      hostLabel: "Host B",
      hasSyncRepos: true,
      projects: [
        makeProject({
          projectKey: "prj:b_app",
          projectId: "prj_b_app",
          project: "app",
          repositoryId: "acme/app",
          activeWorkspaceId: "wks_b_new",
          designs: [
            makeDesign({
              cardId: "local:wks_b_new:feature-screens",
              slug: "feature-screens",
              designId: "d-feat0001",
              title: "Feature Screens",
              workspaceId: "wks_b_new",
              storageKey: "sk-b-new",
              workspaceName: "atlas-ws",
              contentDigest: "digest-new-222",
              updatedAt: 5_000,
              pinned: true,
              pinnedAt: 1_500,
              catalogEntry: {
                pinned: true,
                pinnedStamp: { ts: 1_500, seq: 2, deviceId: "dev-a" },
                slug: "feature-screens",
                designId: "d-feat0001",
              },
            }),
            makeDesign({
              cardId: "remote:acme/app:user-journey:noid",
              slug: "user-journey",
              designId: null,
              source: "remote",
              title: "User Journey",
              remoteCommit: "bbbbbbb2222222",
              remoteContentDigest: "digest-journey-1",
              contentDigest: "digest-journey-1",
              updatedAt: 3_000,
            }),
          ],
        }),
        makeProject({
          projectKey: "prj:b_plugins",
          projectId: "prj_b_plugins",
          project: "plugins",
          repositoryId: "acme/plugins",
          syncPolicy: "blocked_public",
          activeWorkspaceId: "wks_b_pub",
          designs: [
            makeDesign({
              cardId: "local:wks_b_pub:secret-runtime",
              slug: "secret-runtime",
              designId: "d-sec0001",
              title: "Secret Runtime",
              repositoryId: "acme/plugins",
              syncScope: "local_only",
              workspaceId: "wks_b_pub",
              storageKey: "sk-b-pub",
              contentDigest: "digest-sec-1",
              updatedAt: 6_000,
            }),
          ],
        }),
      ],
    };

    const ab = aggregateCrossHostHome([hostA, hostB]);
    const ba = aggregateCrossHostHome([hostB, hostA]);
    expect(computeHomeSnapshotDigest(ab)).toBe(computeHomeSnapshotDigest(ba));

    // Zero unassigned left (user-journey rescued into repo:acme/app); two projects total
    expect(ab.projects.map((p) => p.projectKey)).toEqual(["repo:acme/plugins", "repo:acme/app"]);

    const appProj = ab.projects.find((p) => p.projectKey === "repo:acme/app")!;
    // Strictly 2 cards total: 1 feature-screens + 1 user-journey (ZERO duplicates!)
    expect(appProj.designs).toHaveLength(2);

    const feat = appProj.designs.find((d) => d.slug === "feature-screens")!;
    expect(feat.ownerServerId).toBe("srv_host_b");
    expect(feat.workspaceId).toBe("wks_b_new");
    // Only the computer that has this exact version can provide its picture.
    expect(feat.coverSources.map((cover) => cover.serverId)).toEqual(["srv_host_b", "srv_host_a"]);
    expect(feat.coverSources[1]?.request).toEqual({ slug: "feature-screens", repositoryId: "acme/app" });

    const journey = appProj.designs.find((d) => d.slug === "user-journey")!;
    // Orphaned local copy on Host A beats remote-only copy on Host B; identical remote copy does not create noise
    expect(journey.ownerServerId).toBe("srv_host_a");
    expect(journey.source).toBe("local");
    expect(journey.orphaned).toBe(true);
    expect(journey.storageKey).toBe("sk-journey");

    // Single-host public repo design appears across all clients
    const pluginsProj = ab.projects.find((p) => p.projectKey === "repo:acme/plugins")!;
    expect(pluginsProj.designs.map((d) => d.slug)).toEqual(["secret-runtime"]);
    expect(pluginsProj.designs[0]?.ownerServerId).toBe("srv_host_b");
  });

  test("preserves distinct-ID same-slug separation, order-independent D1 re-separation, and host isolation for non-GitHub projects", () => {
    const makeHostWith = (serverId: string, designs: HomeDesign[]): HostHomeInput => ({
      serverId,
      hostLabel: serverId,
      hasSyncRepos: true,
      projects: [makeProject({ projectKey: `prj:${serverId}`, repositoryId: "acme/d1", designs })],
    });

    const hostA = makeHostWith("srv_a", [
      makeDesign({
        slug: "hero",
        designId: "d-aaa111",
        title: "Hero A",
        repositoryId: "acme/d1",
        updatedAt: 2_000,
        catalogEntry: {
          pinned: true,
          pinnedStamp: { ts: 1000, seq: 1, deviceId: "dev-a" },
          slug: "hero",
          designId: "d-aaa111",
        },
        pinned: true,
        pinnedAt: 1000,
      }),
      makeDesign({
        slug: "hero",
        designId: null,
        title: "Hero Legacy",
        repositoryId: "acme/d1",
        workspaceId: "wks_legacy",
        storageKey: "sk-legacy",
        updatedAt: 1_000,
        catalogEntry: {
          archived: true,
          archivedStamp: { ts: 2000, seq: 2, deviceId: "dev-a" },
          slug: "hero",
        },
        archived: true,
        archivedAt: 2000,
      }),
    ]);

    const hostB = makeHostWith("srv_b", [
      makeDesign({
        slug: "hero",
        designId: "d-bbb222",
        title: "Hero B",
        repositoryId: "acme/d1",
        workspaceId: "wks_b",
        storageKey: "sk-b",
        updatedAt: 3_000,
      }),
    ]);

    // With only Host A: 1 unique ID claims "hero" -> folds legacy display into 1 card WITHOUT leaking legacy archive into d-aaa111!
    const onlyA = aggregateCrossHostHome([hostA]);
    expect(onlyA.projects[0]?.designs).toHaveLength(1);
    expect(onlyA.projects[0]?.designs[0]?.designId).toBe("d-aaa111");
    expect(onlyA.projects[0]?.designs[0]?.archived).toBe(false);
    expect(onlyA.projects[0]?.designs[0]?.pinned).toBe(true);

    // When Host B arrives with second ID d-bbb222: single-pass re-aggregation separates d-aaa111, d-bbb222, AND legacy slug:hero identically regardless of host order!
    const bothAB = aggregateCrossHostHome([hostA, hostB]);
    const bothBA = aggregateCrossHostHome([hostB, hostA]);
    expect(computeHomeSnapshotDigest(bothAB)).toBe(computeHomeSnapshotDigest(bothBA));
    expect(bothAB.projects[0]?.designs).toHaveLength(3);
    expect(bothAB.projects[0]?.designs.find((d) => d.designId === "d-aaa111")?.archived).toBe(false);
    expect(bothAB.projects[0]?.designs.find((d) => d.designId === "d-bbb222")?.archived).toBe(false);
    expect(bothAB.projects[0]?.designs.find((d) => d.designId === null)?.archived).toBe(true);

    // H2: two non-GitHub projects with the same display name stay strictly host-isolated
    const nonGitA: HostHomeInput = {
      serverId: "srv_a",
      hostLabel: "Host A",
      hasSyncRepos: false,
      projects: [
        makeProject({
          projectKey: "prj:local_notes",
          project: "notes",
          repositoryId: null,
          syncPolicy: null,
          designs: [makeDesign({ slug: "home", designId: null, title: "Notes A", repositoryId: null, syncScope: "local_only", catalogScopeType: "local", catalogScopeId: "sk-a" })],
        }),
      ],
    };
    const nonGitB: HostHomeInput = {
      serverId: "srv_b",
      hostLabel: "Host B",
      hasSyncRepos: false,
      projects: [
        makeProject({
          projectKey: "prj:local_notes",
          project: "notes",
          repositoryId: null,
          syncPolicy: null,
          designs: [makeDesign({ slug: "home", designId: null, title: "Notes B", repositoryId: null, syncScope: "local_only", catalogScopeType: "local", catalogScopeId: "sk-b" })],
        }),
      ],
    };
    const nonGitMerged = aggregateCrossHostHome([nonGitA, nonGitB]);
    expect(nonGitMerged.projects).toHaveLength(2);
    expect(nonGitMerged.projects.flatMap((p) => p.designs).map((d) => d.title).sort()).toEqual(["Notes A", "Notes B"]);

    // Newer no-ID copy never hijacks an ID-bearing design's catalog state or mutation target;
    // explicit repo-origin orphan never gets rescued into an unrelated non-GitHub project;
    // an unreachable computer yields the card to a reachable one.
    const noIdNewerHost: HostHomeInput = {
      serverId: "srv_a",
      hostLabel: "Host A",
      hasSyncRepos: true,
      projects: [
        makeProject({
          projectKey: "prj:a_repo",
          repositoryId: "acme/hijack",
          designs: [
            makeDesign({
              slug: "card",
              designId: null,
              title: "Card Legacy Newer",
              repositoryId: "acme/hijack",
              updatedAt: 9_000,
              archived: true,
              archivedAt: 8_000,
              catalogEntry: { archived: true, archivedStamp: { ts: 8_000, seq: 4, deviceId: "dev-a" }, slug: "card" },
            }),
          ],
        }),
        makeProject({
          projectKey: "unassigned",
          projectId: null,
          project: "",
          projectRootPath: null,
          repositoryId: null,
          syncPolicy: null,
          activeWorkspaceId: null,
          unassigned: true,
          designs: [
            makeDesign({
              slug: "imported",
              designId: "d-imp0001",
              title: "Old Repo Orphan",
              repositoryId: null,
              originRepositoryId: "acme/old-repo",
              workspaceId: null,
              storageKey: "sk-old-repo",
              orphaned: true,
              archived: true,
              archivedAt: 7_000,
              catalogScopeType: "local",
              catalogScopeId: "sk-old-repo",
              syncScope: "local_only",
              catalogEntry: { archived: true, archivedStamp: { ts: 7_000, seq: 1, deviceId: "dev-a" }, slug: "imported", designId: "d-imp0001" },
            }),
          ],
        }),
      ],
    };
    const idOlderHost: HostHomeInput = {
      serverId: "srv_b",
      hostLabel: "Host B",
      hasSyncRepos: true,
      projects: [
        makeProject({
          projectKey: "prj:b_repo",
          repositoryId: "acme/hijack",
          designs: [
            makeDesign({
              slug: "card",
              designId: "d-card001",
              title: "Card ID Older",
              repositoryId: "acme/hijack",
              updatedAt: 2_000,
              pinned: true,
              pinnedAt: 1_500,
              catalogEntry: { pinned: true, pinnedStamp: { ts: 1_500, seq: 1, deviceId: "dev-b" }, slug: "card", designId: "d-card001" },
            }),
          ],
        }),
        makeProject({
          projectKey: "prj:b_local",
          project: "local-only",
          repositoryId: null,
          syncPolicy: null,
          designs: [
            makeDesign({
              slug: "imported",
              designId: "d-imp0001",
              title: "Local Imported",
              repositoryId: null,
              syncScope: "local_only",
              catalogScopeType: "local",
              catalogScopeId: "sk-b-local",
            }),
          ],
        }),
      ],
    };
    const safeMerged = aggregateCrossHostHome([noIdNewerHost, idOlderHost]);
    const hijackCard = safeMerged.projects.find((p) => p.projectKey === "repo:acme/hijack")!.designs[0]!;
    expect(hijackCard.designId).toBe("d-card001");
    expect(hijackCard.pinned).toBe(true);
    expect(hijackCard.archived).toBe(false);
    expect(hijackCard.catalogTargetServerId).toBe("srv_b");
    // Unrelated local non-GitHub project MUST NOT absorb the orphan from acme/old-repo!
    const localProj = safeMerged.projects.find((p) => p.projectKey === "host:srv_b:prj:b_local")!;
    expect(localProj.designs).toHaveLength(1);
    expect(localProj.designs[0]!.archived).toBe(false);
    expect(safeMerged.projects.find((p) => p.unassigned)?.designs.map((d) => d.title)).toEqual(["Old Repo Orphan"]);

    // A computer that cannot be reached leaves the card to one that can, and marks it only when it is alone.
    const cardOf = (hosts: HostHomeInput[]) =>
      aggregateCrossHostHome(hosts).projects.find((p) => p.projectKey === "repo:acme/hijack")!.designs[0]!;
    const away: HostHomeInput = { ...idOlderHost, serverId: "srv_away", unavailable: "offline" };
    expect(cardOf([away, { ...idOlderHost, serverId: "srv_here" }])).toMatchObject({ ownerServerId: "srv_here", unavailable: null });
    const awayWithNewer = {
      ...away,
      hostLabel: "Away",
      projects: idOlderHost.projects.map((p) => ({ ...p, designs: p.designs.map((d) => ({ ...d, updatedAt: 8_000, contentDigest: "digest-newer" })) })),
    };
    expect(cardOf([awayWithNewer, { ...idOlderHost, serverId: "srv_here" }])).toMatchObject({
      ownerServerId: "srv_here",
      newerOnHostLabel: "Away",
    });
    expect(cardOf([away])).toMatchObject({ ownerServerId: "srv_away", unavailable: "offline" });
  });

  test("deterministic total-order sorting breaks equal updatedAt / pinnedAt ties by canonical identityKey", () => {
    const hostA: HostHomeInput = {
      serverId: "srv_a",
      hostLabel: "Host A",
      hasSyncRepos: false,
      projects: [
        makeProject({
          designs: [
            makeDesign({ slug: "zeta", designId: "d-zzz001", title: "Zeta", updatedAt: 5000, pinned: true, pinnedAt: 9000 }),
            makeDesign({ slug: "alpha", designId: "d-aaa001", title: "Alpha", updatedAt: 5000, pinned: true, pinnedAt: 9000 }),
            makeDesign({ slug: "beta", designId: "d-bbb001", title: "Beta", updatedAt: 4000 }),
            makeDesign({ slug: "aardvark", designId: "d-aac001", title: "Aardvark", updatedAt: 4000 }),
          ],
        }),
      ],
    };
    const res1 = aggregateCrossHostHome([hostA]);
    const res2 = aggregateCrossHostHome([
      {
        ...hostA,
        projects: [{ ...hostA.projects[0]!, designs: [...hostA.projects[0]!.designs].reverse() }],
      },
    ]);
    expect(res1.projects[0]?.designs.map((d) => d.slug)).toEqual(["alpha", "zeta", "aardvark", "beta"]);
    expect(res2.projects[0]?.designs.map((d) => d.slug)).toEqual(["alpha", "zeta", "aardvark", "beta"]);
  });
});

describe("zero-bounce LWW mutations under clock skew, mixed-version hosts, and stale reads", () => {
  test("mutateLocalHomeCatalog honors minStampTs/minStampSeq so a slow-clock unpin strictly beats a fast-clock peer pin", async () => {
    const paseoHome = path.join(tempRoot, "clock-skew-home");
    const peerPinned: HomeCatalogEntry = {
      pinned: true,
      pinnedStamp: { ts: 50_000, seq: 12, deviceId: "dev-fast-peer" },
      slug: "hero",
      designId: "d-skew001",
    };

    // Local host wall clock is way behind peer (ts = 1_000), but client passes observed minStampTs/minStampSeq.
    const unpinned = await mutateLocalHomeCatalog({
      paseoHome,
      scopeType: "repo",
      scopeId: "acme/app",
      designId: "d-skew001",
      slug: "hero",
      patch: { pinned: false },
      minStampTs: 50_000,
      minStampSeq: 12,
      now: () => 1_000,
    });

    expect(unpinned.entry.pinned).toBe(false);
    expect(unpinned.entry.pinnedStamp!.ts).toBeGreaterThanOrEqual(50_000);

    // Re-aggregating local unpinned result with stale fast-clock peer snapshot MUST stay unpinned!
    const merged = aggregateCrossHostHome([
      {
        serverId: "srv_slow",
        hostLabel: "Slow",
        hasSyncRepos: true,
        projects: [
          makeProject({
            designs: [
              makeDesign({
                slug: "hero",
                designId: "d-skew001",
                title: "Hero",
                pinned: false,
                pinnedAt: null,
                catalogEntry: unpinned.entry,
              }),
            ],
          }),
        ],
      },
      {
        serverId: "srv_fast",
        hostLabel: "Fast",
        hasSyncRepos: true,
        projects: [
          makeProject({
            designs: [
              makeDesign({
                slug: "hero",
                designId: "d-skew001",
                title: "Hero",
                pinned: true,
                pinnedAt: 50_000,
                catalogEntry: peerPinned,
              }),
            ],
          }),
        ],
      },
    ]);
    expect(merged.projects[0]?.designs[0]?.pinned).toBe(false);

    // Even if peer is a mixed-version older daemon omitting catalogEntry, explicit tombstone wins!
    const mergedMixed = aggregateCrossHostHome([
      {
        serverId: "srv_slow",
        hostLabel: "Slow",
        hasSyncRepos: true,
        projects: [
          makeProject({
            designs: [
              makeDesign({
                slug: "hero",
                designId: "d-skew001",
                title: "Hero",
                pinned: false,
                pinnedAt: null,
                catalogEntry: unpinned.entry,
              }),
            ],
          }),
        ],
      },
      {
        serverId: "srv_legacy_peer",
        hostLabel: "Legacy",
        hasSyncRepos: true,
        projects: [
          makeProject({
            designs: [
              makeDesign({
                slug: "hero",
                designId: "d-skew001",
                title: "Hero",
                pinned: true,
                pinnedAt: 50_000,
                catalogEntry: null,
              }),
            ],
          }),
        ],
      },
    ]);
    expect(mergedMixed.projects[0]?.designs[0]?.pinned).toBe(false);

    const disk = await readLocalHomeCatalog(paseoHome);
    expect(disk.scopes["repo:acme/app"]?.entries["id:d-skew001"]?.pinned).toBe(false);
  });
});

describe("bridge lifecycle, cross-host routing, zero-flicker single commit, remote mtime stability, and secure iframe reuse", () => {
  function makeMockClient(opts: {
    serverId: string;
    label: string;
    onListHome: () => Promise<{ projects: HomeProject[]; hasSyncRepos: boolean }>;
    onRefreshRemote?: (input: { force?: boolean }) => Promise<{ refreshedRepos: string[]; syncedCatalogs: string[]; skippedRepos: []; errors: [] }>;
    onUpdateState?: (input: unknown) => Promise<{ entry: HomeCatalogEntry; synced: "queued" | "local_only"; policyReason: string | null }>;
    onPullRemote?: (input: unknown) => Promise<{ workspaceId: string; storageKey: string | null; slug: string; alreadyLocal: boolean }>;
    onGetCover?: (input: unknown) => Promise<{ cover: unknown }>;
    opened?: unknown[];
  }): PluginClientContext {
    return {
      paseo: {
        hosts: {
          list: async () => ({ self: { serverId: opts.serverId, label: opts.label }, hosts: [] }),
        },
      },
      rpc: async (contract: { name: string }, input: unknown) => {
        if (contract.name === listHome.name) return opts.onListHome();
        if (contract.name === refreshHomeRemote.name) {
          return (
            opts.onRefreshRemote?.(input as { force?: boolean }) ?? {
              refreshedRepos: [],
              syncedCatalogs: [],
              skippedRepos: [],
              errors: [],
            }
          );
        }
        if (contract.name === updateHomeDesignState.name) {
          return (
            opts.onUpdateState?.(input) ?? {
              entry: { pinned: true, pinnedStamp: { ts: 9999, seq: 1, deviceId: opts.serverId } },
              synced: "queued",
              policyReason: null,
            }
          );
        }
        if (contract.name === pullRemoteDesign.name) {
          return (
            opts.onPullRemote?.(input) ?? {
              workspaceId: "wks_pulled",
              storageKey: "sk-pulled",
              slug: "pulled",
              alreadyLocal: false,
            }
          );
        }
        if (contract.name === getCover.name) {
          return opts.onGetCover?.(input) ?? { cover: null };
        }
        throw new Error(`Unexpected RPC ${contract.name}`);
      },
      openScreen: (target: unknown) => opts.opened?.push(target),
    } as unknown as PluginClientContext;
  }

  test("archiving shows at once, survives a lost answer, is taken back when refused, and is undone in order", async () => {
    let seq = 0;
    let entry: HomeCatalogEntry = {};
    let answer: "saved" | "lost" | "refused" = "saved";
    const writes: unknown[] = [];
    const host = makeMockClient({
      serverId: "srv_a",
      label: "Host A",
      onListHome: async () => ({
        hasSyncRepos: false,
        projects: [
          makeProject({
            designs: [
              makeDesign({ slug: "films", designId: "d-films1", title: "Films", archived: entry.archived === true, catalogEntry: entry }),
            ],
          }),
        ],
      }),
      onUpdateState: async (input) => {
        const { patch } = input as { patch: { archived: boolean } };
        writes.push(patch.archived);
        if (answer === "refused") throw new Error("disk full");
        entry = { archived: patch.archived, archivedStamp: { ts: 10_000 + ++seq, seq, deviceId: "dev-a" }, slug: "films", designId: "d-films1" };
        if (answer === "lost") throw new Error("RPC timeout");
        return { entry, synced: "local_only", policyReason: null };
      },
    });
    connectDesignHostBridge(host);
    await refreshAllOnlineHosts({
      hosts: [{ serverId: "srv_a", label: "Host A", status: "online" }],
      preferredHostId: "srv_a",
      waitForPending: true,
    });
    const card = () => getCrossHostHomeState().home!.projects[0]!.designs[0]!;
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

    answer = "lost";
    archiveHomeDesign(card(), true);
    expect(card().archived).toBe(true);
    // Pressed before the answer: the change is made after the first one, not lost to it.
    getArchiveNotice()!.act();
    expect(card().archived).toBe(false);
    await settle();
    expect(writes).toEqual([true, false]);
    expect(card().archived).toBe(false);
    expect(entry.archived).toBe(false);
    expect(getArchiveNotice()).toBeNull();

    answer = "refused";
    archiveHomeDesign(card(), true);
    expect(card().archived).toBe(true);
    await settle();
    expect(card().archived).toBe(false);
    expect(getArchiveNotice()).toMatchObject({ archived: true, failure: "disk full" });

    answer = "saved";
    getArchiveNotice()!.act();
    await settle();
    expect(card().archived).toBe(true);
    expect(getArchiveNotice()).toMatchObject({ archived: true, failure: null });
  });

  test("single-commit aggregation, zero re-emit on an unchanged refresh, graceful single-host failure, and cross-host open/cover routing", async () => {
    const openedOnB: unknown[] = [];
    let hostAFetchCount = 0;
    let hostBFetchCount = 0;
    let volatileFetchedAt = 1000;

    const clientA = makeMockClient({
      serverId: "srv_a",
      label: "Host A",
      onListHome: async () => {
        hostAFetchCount += 1;
        volatileFetchedAt += 500;
        return {
          hasSyncRepos: true,
          projects: [
            makeProject({
              projectKey: "prj:a",
              repositoryId: "acme/app",
              remoteLastFetchedAt: volatileFetchedAt,
              designs: [makeDesign({ slug: "shared", designId: "d-shared1", title: "Shared", updatedAt: 1000, contentDigest: "d-old" })],
            }),
          ],
        };
      },
      onRefreshRemote: async () => ({
        refreshedRepos: ["acme/app"],
        syncedCatalogs: [],
        skippedRepos: [],
        errors: [],
      }),
    });

    const clientB = makeMockClient({
      serverId: "srv_b",
      label: "Host B",
      opened: openedOnB,
      onListHome: async () => {
        hostBFetchCount += 1;
        return {
          hasSyncRepos: true,
          projects: [
            makeProject({
              projectKey: "prj:b",
              repositoryId: "acme/app",
              designs: [
                makeDesign({
                  slug: "shared",
                  designId: "d-shared1",
                  title: "Shared",
                  workspaceId: "wks_b_1",
                  storageKey: "sk-b-1",
                  updatedAt: 3000,
                  contentDigest: "d-new",
                }),
              ],
            }),
            makeProject({
              projectKey: "prj:b_only",
              project: "pub-repo",
              repositoryId: "acme/pub",
              syncPolicy: "blocked_public",
              designs: [
                makeDesign({
                  slug: "only-on-b",
                  designId: "d-onlyb1",
                  title: "Only On B",
                  repositoryId: "acme/pub",
                  syncScope: "local_only",
                  workspaceId: "wks_b_pub",
                  storageKey: "sk-b-pub",
                  updatedAt: 4000,
                  contentDigest: "d-pub",
                }),
              ],
            }),
          ],
        };
      },
      onGetCover: async () => ({ cover: { id: "m", title: "M", file: "m.html", width: 800, html: "<body>B Cover</body>", error: null, version: "v1", source: "s1" } }),
    });

    const stopA = connectDesignHostBridge(clientA).disconnect;
    const stopB = connectDesignHostBridge(clientB).disconnect;

    const hosts: PluginHostSummary[] = [
      { serverId: "srv_a", label: "Host A", status: "online" },
      { serverId: "srv_b", label: "Host B", status: "online" },
      // Client-only host without plugin installed MUST NOT stall aggregation!
      { serverId: "srv_client_only", label: "Client Only", status: "online" },
    ];

    let emissions = 0;
    const unsub = subscribeCrossHostHomeStore(() => {
      emissions += 1;
    });

    await refreshAllOnlineHosts({ hosts, preferredHostId: "srv_a", waitForPending: true });
    expect(emissions).toBe(1);
    const state = getCrossHostHomeState();
    expect(state.home?.projects.flatMap((p) => p.designs).map((d) => d.slug).sort()).toEqual([
      "only-on-b",
      "shared",
    ]);

    // Asking one computer again leaves the others alone, and an unchanged answer redraws nothing.
    const emissionsBefore = emissions;
    await refreshAllOnlineHosts({ hosts, preferredHostId: "srv_a", onlyServerIds: ["srv_a"] });
    expect(emissions).toBe(emissionsBefore);
    expect(hostAFetchCount).toBe(2);
    expect(hostBFetchCount).toBe(1);

    // Cross-host cover routes strictly to Host B
    const cover = await getCoverFrom([{ serverId: "srv_b", request: { workspaceId: "wks_b_pub", slug: "only-on-b" } }]);
    expect(cover?.cover?.html).toContain("B Cover");

    // A design on another computer opens on that computer's own page, whatever host is selected.
    await openDesignOnHost("srv_b", {
      navigation: undefined,
      source: "local",
      workspaceId: "wks_b_pub",
      storageKey: "sk-b-pub",
      slug: "only-on-b",
    });
    expect(openedOnB).toEqual([
      { screenId: "design", params: { storageKey: "sk-b-pub", slug: "only-on-b", serverId: "srv_b" } },
    ]);

    // Hot-reload safety (H6): registering a newer bundle for srv_b then running old stopB MUST NOT delete srv_b!
    const clientB2 = makeMockClient({
      serverId: "srv_b",
      label: "Host B",
      onListHome: async () => ({ projects: [], hasSyncRepos: false }),
    });
    const stopB2 = connectDesignHostBridge(clientB2).disconnect;
    stopB();
    // Stale open on old bundle aborted cleanly; newer bundle still registered!
    await refreshAllOnlineHosts({ hosts, preferredHostId: "srv_a", waitForPending: true });
    expect(getCrossHostHomeState().home?.projects.flatMap((p) => p.designs).map((d) => d.slug)).toEqual([
      "shared",
    ]);

    // Single-host RPC failure degrades gracefully while preserving healthy Host A!
    const clientFail = makeMockClient({
      serverId: "srv_fail",
      label: "Flaky Host",
      onListHome: async () => {
        throw new Error("RPC timeout");
      },
    });
    const stopFail = connectDesignHostBridge(clientFail).disconnect;
    await refreshAllOnlineHosts({
      hosts: [
        { serverId: "srv_a", label: "Host A", status: "online" },
        { serverId: "srv_fail", label: "Flaky Host", status: "online" },
      ],
      preferredHostId: "srv_a",
      waitForPending: true,
    });
    const degradedState = getCrossHostHomeState();
    expect(degradedState.home?.projects[0]?.designs[0]?.slug).toBe("shared");
    expect(degradedState.home?.projects.flatMap((p) => p.designs)).toHaveLength(1);

    // Mutation routes to owning host and immediately updates store without waiting for slow peer!
    let receivedMinTs: number | undefined;
    const clientMut = makeMockClient({
      serverId: "srv_a",
      label: "Host A",
      onListHome: async () => ({
        hasSyncRepos: true,
        projects: [
          makeProject({
            projectKey: "prj:a",
            repositoryId: "acme/app",
            designs: [
              makeDesign({
                slug: "shared",
                designId: "d-shared1",
                title: "Shared",
                pinned: true,
                pinnedAt: 20_000,
                catalogEntry: {
                  pinned: true,
                  pinnedStamp: { ts: 20_000, seq: 5, deviceId: "dev-a" },
                  slug: "shared",
                  designId: "d-shared1",
                },
              }),
            ],
          }),
        ],
      }),
      onUpdateState: async (input) => {
        const rec = input as { minStampTs?: number };
        receivedMinTs = rec.minStampTs;
        return {
          entry: {
            pinned: false,
            pinnedStamp: { ts: Math.max(20_001, (rec.minStampTs ?? 0) + 1), seq: 6, deviceId: "dev-a" },
            slug: "shared",
            designId: "d-shared1",
          },
          synced: "queued",
          policyReason: null,
        };
      },
    });
    const stopMut = connectDesignHostBridge(clientMut).disconnect;
    await refreshAllOnlineHosts({
      hosts: [{ serverId: "srv_a", label: "Host A", status: "online" }],
      preferredHostId: "srv_a",
      waitForPending: true,
    });
    const cardBeforeMut = getCrossHostHomeState().home!.projects[0]!.designs[0]!;
    expect(cardBeforeMut.pinned).toBe(true);
    await mutateHomeDesignStateCrossHost({
      card: cardBeforeMut,
      patch: { pinned: false },
      hosts: [{ serverId: "srv_a", label: "Host A", status: "online" }],
      preferredHostId: "srv_a",
    });
    expect(receivedMinTs).toBe(20_000);
    expect(getCrossHostHomeState().home!.projects[0]!.designs[0]!.pinned).toBe(false);

    // Stale open aborted cleanly if target host hot-reloads while the design is still being downloaded (H6).
    let finishPull!: (value: { workspaceId: string; storageKey: string; slug: string; alreadyLocal: boolean }) => void;
    const openedByStale: unknown[] = [];
    const clientSlowOpen = makeMockClient({
      serverId: "srv_reload",
      label: "Reloading Host",
      onListHome: async () => ({ projects: [], hasSyncRepos: false }),
      onPullRemote: () =>
        new Promise((resolve) => {
          finishPull = resolve;
        }),
      opened: openedByStale,
    });
    const bridgeSlow = connectDesignHostBridge(clientSlowOpen);
    bridgeSlow.ensureHost("srv_reload", "Reloading Host");
    const inFlightOpen = openDesignOnHost("srv_reload", {
      navigation: undefined,
      source: "remote",
      repositoryId: "acme/app",
      workspaceId: null,
      storageKey: null,
      slug: "demo",
    });
    await new Promise((r) => setTimeout(r, 10));
    const clientReloaded = makeMockClient({
      serverId: "srv_reload",
      label: "Reloading Host",
      onListHome: async () => ({ projects: [], hasSyncRepos: false }),
      opened: openedByStale,
    });
    const bridgeReloaded = connectDesignHostBridge(clientReloaded);
    bridgeReloaded.ensureHost("srv_reload", "Reloading Host");
    finishPull({ workspaceId: "wks_old", storageKey: "sk-old", slug: "demo", alreadyLocal: false });
    const openOutcome = await inFlightOpen;
    expect(openOutcome.cancelled).toBe(true);
    expect(openedByStale).toHaveLength(0);
    bridgeSlow.disconnect();
    bridgeReloaded.disconnect();

    // Stale batch cannot roll back A+B to A, and silent peer tombstones still update live LWW clock floor (High #1 & #3).
    clearCrossHostHomeStoreForTests();
    resetDesignHostBridgeForTests();
    let resolveSlowBatchA!: (value: { projects: HomeProject[]; hasSyncRepos: boolean }) => void;
    let peerTombstoneActive = false;
    let observedMinTsOnPin: number | undefined;
    const batchClientA = makeMockClient({
      serverId: "srv_batch_a",
      label: "Batch A",
      onListHome: () =>
        new Promise((resolve) => {
          if (!resolveSlowBatchA) {
            resolveSlowBatchA = resolve;
            return;
          }
          resolve({
            hasSyncRepos: true,
            projects: [
              makeProject({
                projectKey: "prj:ba",
                repositoryId: "acme/batch",
                designs: [makeDesign({ slug: "item", designId: "d-item001", title: "Item", repositoryId: "acme/batch" })],
              }),
            ],
          });
        }),
      onUpdateState: async (input) => {
        const rec = input as { minStampTs?: number };
        observedMinTsOnPin = rec.minStampTs;
        return {
          entry: {
            pinned: true,
            pinnedStamp: { ts: Math.max(20, (rec.minStampTs ?? 0) + 1), seq: 10, deviceId: "dev-ba" },
            slug: "item",
            designId: "d-item001",
          },
          synced: "queued",
          policyReason: null,
        };
      },
    });
    const batchClientB = makeMockClient({
      serverId: "srv_batch_b",
      label: "Batch B",
      onListHome: async () => ({
        hasSyncRepos: true,
        projects: [
          makeProject({
            projectKey: "prj:bb",
            repositoryId: "acme/batch",
            designs: [
              makeDesign({
                slug: "item",
                designId: "d-item001",
                title: "Item",
                repositoryId: "acme/batch",
                pinned: false,
                pinnedAt: null,
                catalogEntry: peerTombstoneActive
                  ? { pinned: false, pinnedStamp: { ts: 200, seq: 5, deviceId: "dev-bb" }, slug: "item", designId: "d-item001" }
                  : null,
              }),
            ],
          }),
          makeProject({
            projectKey: "prj:bb_only",
            project: "b-only",
            repositoryId: "acme/bonly",
            syncPolicy: "blocked_public",
            designs: [makeDesign({ slug: "b-unique", designId: "d-buniq1", title: "B Unique", repositoryId: "acme/bonly", syncScope: "local_only" })],
          }),
        ],
      }),
    });
    const bA = connectDesignHostBridge(batchClientA);
    bA.ensureHost("srv_batch_a", "Batch A");
    const slowFirstBatch = refreshAllOnlineHosts({
      hosts: [{ serverId: "srv_batch_a", label: "Batch A", status: "online" }],
      preferredHostId: "srv_batch_a",
      waitForPending: false,
    });
    // Now Batch B connects and completes A+B BEFORE slowFirstBatch returns!
    const bB = connectDesignHostBridge(batchClientB);
    bB.ensureHost("srv_batch_b", "Batch B");
    const bothBatchHosts: PluginHostSummary[] = [
      { serverId: "srv_batch_a", label: "Batch A", status: "online" },
      { serverId: "srv_batch_b", label: "Batch B", status: "online" },
    ];
    await refreshAllOnlineHosts({ hosts: bothBatchHosts, preferredHostId: "srv_batch_a", waitForPending: false });
    expect(getCrossHostHomeState().home?.projects.flatMap((p) => p.designs).map((d) => d.slug).sort()).toEqual(["b-unique", "item"]);

    // Resolve slow first batch -> MUST NOT drop srv_batch_b!
    resolveSlowBatchA({
      hasSyncRepos: true,
      projects: [
        makeProject({
          projectKey: "prj:ba",
          repositoryId: "acme/batch",
          designs: [makeDesign({ slug: "item", designId: "d-item001", title: "Item", repositoryId: "acme/batch" })],
        }),
      ],
    });
    await slowFirstBatch;
    expect(getCrossHostHomeState().home?.projects.flatMap((p) => p.designs).map((d) => d.slug).sort()).toEqual(["b-unique", "item"]);

    // Silent peer tombstone (pinned=false @ ts=200): visual digest stays unchanged (0 emissions),
    // yet mutating Pin on slow Host A still picks up minStampTs=200 and stays pinned!
    const staleCardSnapshot = getCrossHostHomeState().home!.projects.find((p) => p.projectKey === "repo:acme/batch")!.designs[0]!;
    peerTombstoneActive = true;
    let silentEmissions = 0;
    const unsubSilent = subscribeCrossHostHomeStore(() => {
      silentEmissions += 1;
    });
    await refreshAllOnlineHosts({ hosts: bothBatchHosts, preferredHostId: "srv_batch_a", waitForPending: false });
    expect(silentEmissions).toBe(0);
    unsubSilent();

    await mutateHomeDesignStateCrossHost({
      card: staleCardSnapshot,
      patch: { pinned: true },
      hosts: bothBatchHosts,
      preferredHostId: "srv_batch_a",
    });
    expect(observedMinTsOnPin).toBe(200);
    expect(getCrossHostHomeState().home!.projects.find((p) => p.projectKey === "repo:acme/batch")!.designs[0]!.pinned).toBe(true);
    bA.disconnect();
    bB.disconnect();

    // Verify client/home.tsx eliminated blind 8s polling and bare shared queryKey:["home"].
    const homeSource = await Bun.file(path.join(import.meta.dir, "..", "client", "home.tsx")).text();
    expect(homeSource).not.toContain("refetchInterval");
    expect(homeSource).not.toMatch(/queryKey\s*:\s*\[\s*["']home["']\s*\]/);

    unsub();
    stopMut();
    stopFail();
    stopB2();
    stopA();
  });

  test("cover query keys follow the content, and mountThumbnailFrame reuses iframe on resize while recreating on staticOnly/html change", () => {
    const key = (coverToken: string, staticOnly: boolean) =>
      computeHomeCoverQueryKey("web", { identityKey: "id:d-1", coverToken, staticOnly });
    expect(key("digest-1", false)).toEqual(key("digest-1", false));
    expect(key("digest-1", false)).not.toEqual(key("digest-2", false));
    // A cover that must not run scripts is never served from one that may.
    expect(key("digest-1", true)).not.toEqual(key("digest-1", false));

    const win = new Window({ url: "http://localhost/" });
    activeWin = win;
    const host = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.append(host as never);

    const mounted = mountThumbnailFrame({
      host,
      html: "<!doctype html><body><h1>Alpha</h1></body>",
      pageWidth: 1200,
      pageHeight: 800,
      width: 300,
      height: 200,
      staticOnly: false,
    });
    const frame1 = host.querySelector("iframe")!;
    expect(frame1).toBeTruthy();
    expect(frame1.getAttribute("sandbox")).toBe("allow-scripts");

    // Pure resize updates style in place without recreating iframe DOM node!
    mounted.updateSize(360, 225);
    const frameAfterResize = host.querySelector("iframe")!;
    expect(frameAfterResize).toBe(frame1);
    expect(frameAfterResize.style.transform).toContain("scale(");
    mounted.destroy();
    expect(host.querySelector("iframe")).toBeNull();

    // Remote staticOnly enforces strict empty sandbox=""
    const mountedRemote = mountThumbnailFrame({
      host,
      html: "<!doctype html><body><h1>Remote</h1></body>",
      pageWidth: 1200,
      pageHeight: 800,
      width: 300,
      height: 200,
      staticOnly: true,
    });
    const frameRemote = host.querySelector("iframe")!;
    expect(frameRemote.getAttribute("sandbox")).toBe("");
    mountedRemote.destroy();
  });

  test("readCachedRemoteRepoIndex derives per-design updatedAt so catalog-only commits do not perturb design timestamps", async () => {
    const origin = path.join(tempRoot, "m5-origin.git");
    const work = path.join(tempRoot, "m5-work");
    await mkdir(origin, { recursive: true });
    await mkdir(work, { recursive: true });
    await git(origin, ["init", "--bare", "-b", "main"]);
    await git(work, ["init", "-b", "main"]);
    await git(work, ["config", "user.name", "Test"]);
    await git(work, ["config", "user.email", "test@localhost"]);
    await writeFile(path.join(work, "README.md"), "# M5\n", "utf8");
    await git(work, ["add", "."]);
    await git(work, ["commit", "-m", "init"]);
    await git(work, ["remote", "add", "origin", origin]);
    await git(work, ["push", "-u", "origin", "main"]);
    await git(work, ["remote", "set-url", "origin", "https://github.com/acme/m5.git"]);

    const runner: CommandRunner = {
      async run(command, args, opts) {
        if (command === "gh" && args[0] === "repo" && args[1] === "view") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ isPrivate: true, visibility: "PRIVATE", nameWithOwner: "acme/m5", id: "R_m5" }),
            stderr: "",
          };
        }
        const rewritten = args.map((a) => (a === "https://github.com/acme/m5.git" ? origin : a));
        const res = await defaultCommandRunner.run(command, rewritten, {
          ...opts,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@localhost",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@localhost",
          },
        });
        if (command === "git" && args.includes("get-url") && res.exitCode === 0) {
          return {
            ...res,
            stdout: res.stdout.replace(origin, "https://github.com/acme/m5.git"),
          };
        }
        return res;
      },
      async runBuffer(command, args, opts) {
        const rewritten = args.map((a) => (a === "https://github.com/acme/m5.git" ? origin : a));
        return defaultCommandRunner.runBuffer(command, rewritten, opts);
      },
    };

    const paseoHome = path.join(tempRoot, "m5-home");
    const storage = path.join(paseoHome, EXTERNAL_DESIGN_DIR, "ws-m5");
    await mkdir(path.join(storage, "alpha"), { recursive: true });
    await writeFile(
      path.join(storage, "alpha", "design.json"),
      JSON.stringify({
        version: 1,
        designId: "d-m5alpha1",
        title: "Alpha",
        kind: "prototype",
        artboards: [{ id: "m", title: "M", file: "m.html", width: 800, height: 600 }],
      }),
      "utf8",
    );
    await writeFile(path.join(storage, "alpha", "m.html"), "<!doctype html><body>Alpha</body>", "utf8");

    await syncWorkspaceDesigns({
      storageRoot: storage,
      workspaceRoot: work,
      config: DEFAULT_CONFIG,
      paseoHome,
      runner,
    });
    const idx1 = await readCachedRemoteRepoIndex("acme/m5", { paseoHome, runner, repoNodeId: "R_m5" });
    const alphaTime1 = idx1!.designs[0]!.updatedAt;

    // Wait >1s so git commit timestamp advances, then push a catalog-only commit (no design files touched)
    await new Promise((r) => setTimeout(r, 1100));
    await mutateLocalHomeCatalog({
      paseoHome,
      scopeType: "repo",
      scopeId: "acme/m5",
      designId: "d-m5alpha1",
      slug: "alpha",
      patch: { pinned: true },
    });
    await syncCatalogWithRemote({
      repo: {
        repoRoot: work,
        remoteUrl: "https://github.com/acme/m5.git",
        owner: "acme",
        repo: "m5",
        repositoryId: "acme/m5",
        nameWithOwner: "acme/m5",
        defaultBranch: "main",
      },
      config: DEFAULT_CONFIG,
      paseoHome,
      runner,
      automatic: false,
    });

    const idx2 = await readCachedRemoteRepoIndex("acme/m5", { paseoHome, runner, repoNodeId: "R_m5" });
    expect(idx2!.commit).not.toBe(idx1!.commit);
    // Catalog-only commit MUST NOT change Alpha's updatedAt!
    expect(idx2!.designs[0]!.updatedAt).toBe(alphaTime1);
  });

  const slugsOnScreen = () =>
    (getCrossHostHomeState().home?.projects ?? []).flatMap((p) => p.designs).map((d) => d.slug).sort();
  const memoryStorage = () => {
    const values = new Map<string, string>();
    return { read: (key: string) => values.get(key) ?? null, write: (key: string, value: string) => void values.set(key, value) };
  };
  const homeWith = (projectKey: string, repositoryId: string, slug: string) => ({
    hasSyncRepos: false,
    projects: [makeProject({ projectKey, repositoryId, designs: [makeDesign({ slug, designId: `d-id${slug.replace("-", "")}`, title: slug, repositoryId })] })],
  });

  test("a disconnected computer keeps its cards, says why, and they survive a restart of the app", async () => {
    const storage = memoryStorage();
    loadHomeFromCache(createHomeCache(storage));
    let answerFromB = async () => homeWith("prj:b", "acme/b", "only-b");
    const bA = connectDesignHostBridge(
      makeMockClient({ serverId: "srv_a", label: "Host A", onListHome: async () => homeWith("prj:a", "acme/a", "only-a") }),
    );
    const bB = connectDesignHostBridge(makeMockClient({ serverId: "srv_b", label: "Host B", onListHome: () => answerFromB() }));
    bA.ensureHost("srv_a", "Host A");
    bB.ensureHost("srv_b", "Host B");
    const both = (status: PluginHostSummary["status"]): PluginHostSummary[] => [
      { serverId: "srv_a", label: "Host A", status: "online" },
      { serverId: "srv_b", label: "Host B", status },
    ];
    await refreshAllOnlineHosts({ hosts: both("online"), preferredHostId: "srv_a" });
    expect(slugsOnScreen()).toEqual(["only-a", "only-b"]);

    // B stops answering: its card stays, and only its own card is marked.
    answerFromB = async () => {
      throw new Error("timeout");
    };
    await refreshAllOnlineHosts({ hosts: both("online"), preferredHostId: "srv_a" });
    expect(slugsOnScreen()).toEqual(["only-a", "only-b"]);
    expect(getCrossHostHomeState().home?.unavailableHosts).toEqual([{ serverId: "srv_b", hostLabel: "Host B", reason: "failed" }]);

    bB.disconnect();
    await refreshAllOnlineHosts({ hosts: both("offline"), preferredHostId: "srv_a" });
    // Reconnecting takes a moment and is nothing to report yet.
    expect(getCrossHostHomeState().home?.unavailableHosts).toEqual([]);
    setSystemTime(Date.now() + 10_000);
    await refreshAllOnlineHosts({ hosts: both("connecting"), preferredHostId: "srv_a" });
    expect(slugsOnScreen()).toEqual(["only-a", "only-b"]);
    expect(getCrossHostHomeState().home?.unavailableHosts.map(({ reason }) => reason)).toEqual(["offline"]);
    const marks = getCrossHostHomeState().home!.projects.flatMap((p) => p.designs).map((d) => [d.slug, d.unavailable]);
    expect(Object.fromEntries(marks)).toEqual({ "only-a": null, "only-b": "offline" });
    bA.disconnect();

    // The next start of the app shows the whole list before any computer has answered.
    clearCrossHostHomeStoreForTests();
    resetDesignHostBridgeForTests();
    loadHomeFromCache(createHomeCache(storage));
    expect(slugsOnScreen()).toEqual(["only-a", "only-b"]);

    // Paseo lists its computers one by one while it starts; only one that stays away was removed.
    const onlyA: PluginHostSummary[] = [{ serverId: "srv_a", label: "Host A", status: "online" }];
    await refreshAllOnlineHosts({ hosts: onlyA, preferredHostId: "srv_a" });
    expect(slugsOnScreen()).toEqual(["only-a", "only-b"]);
    setSystemTime(Date.now() + 10_000);
    await refreshAllOnlineHosts({ hosts: onlyA, preferredHostId: "srv_a" });
    expect(slugsOnScreen()).toEqual(["only-a"]);
  });

  test("older versions come from every computer once, and one that cannot answer is named", async () => {
    const versions = (current: number, older: number[], chat?: string) => {
      const madeBy = chat ? { kind: "chat" as const, title: chat } : undefined;
      const version = (n: number) => ({ id: `kept::${n}`, editedAt: n, digest: String(n).repeat(16), madeBy });
      return { current: version(current), versions: older.map(version) };
    };
    const restored: unknown[] = [];
    const answering = (serverId: string, answer: ReturnType<typeof versions>) => {
      const client = makeMockClient({ serverId, label: serverId, onListHome: async () => ({ projects: [], hasSyncRepos: false }) });
      const rpc = client.rpc;
      return Object.assign(client, {
        rpc: async (contract: { name: string }, input: unknown) => {
          if (contract.name === listDesignVersions.name) return answer;
          if (contract.name === restoreDesignVersion.name) return restored.push([serverId, input]);
          return rpc(contract as never, input as never);
        },
      }) as PluginClientContext;
    };
    const hosts = { srv_a: versions(4, [3, 1]), srv_b: versions(2, [3], "On the other computer") };
    const bridges = Object.entries(hosts).map(([serverId, answer]) => {
      const bridge = connectDesignHostBridge(answering(serverId, answer));
      bridge.ensureHost(serverId, serverId);
      return bridge;
    });
    const sources = ["srv_a", "srv_b", "srv_away"].map((serverId) => ({
      serverId,
      hostLabel: serverId,
      design: { slug: "atlas", storageKey: `key-${serverId}` },
    }));

    const listed = await listVersionsFrom(sources, "4".repeat(64));
    expect(listed.versions.map(({ editedAt, source }) => [editedAt, source.serverId])).toEqual([
      [3, "srv_a"],
      [2, "srv_b"],
      [1, "srv_a"],
    ]);
    expect(listed.missing).toEqual(["srv_away"]);
    expect(listed.versions[0]!.madeBy).toEqual({ kind: "chat", title: "On the other computer" });
    await restoreVersion(listed.versions[1]!);
    expect(restored).toEqual([["srv_b", { slug: "atlas", storageKey: "key-srv_b", versionId: "kept::2" }]]);
    for (const bridge of bridges) bridge.disconnect();
  });

  test("peer current version restores cleanly across hosts and durable kept snapshots beat mutable folder entries on equal digest", async () => {
    const storageA = path.join(tempRoot, "ver-host-a");
    const storageB = path.join(tempRoot, "ver-host-b");
    const slug = "atlas";
    const manifest = {
      version: 1 as const,
      designId: "d-vercross1",
      title: "Atlas",
      kind: "prototype" as const,
      artboards: [{ id: "main", title: "Main", file: "main.html", width: 800 }],
    };
    await store.initCanvas(storageA);
    await store.initCanvas(storageB);
    await store.createDesign(storageA, slug, manifest, new Map([["main.html", "<!doctype html><body>Host A V2</body>"]]));
    await store.createDesign(storageB, slug, manifest, new Map([["main.html", "<!doctype html><body>Host B V1</body>"]]));

    const srcFor = (storageRoot: string) => ({
      location: { storageRoot } as DesignLocation,
      slug,
      otherFolders: [],
      mirror: null,
    });
    const hostClient = (serverId: string, storageRoot: string) => {
      const client = makeMockClient({ serverId, label: serverId, onListHome: async () => ({ projects: [], hasSyncRepos: false }) });
      const rpc = client.rpc;
      return Object.assign(client, {
        rpc: async (contract: { name: string }, input: { versionId?: string }) => {
          if (contract.name === listDesignVersions.name) return listDesignVersionsOnServer(srcFor(storageRoot));
          if (contract.name === restoreDesignVersion.name) {
            return restoreDesignVersionOnServer(srcFor(storageRoot), input.versionId!, Date.now());
          }
          return rpc(contract as never, input as never);
        },
      }) as PluginClientContext;
    };

    const bridgeA = connectDesignHostBridge(hostClient("srv_ver_a", storageA));
    const bridgeB = connectDesignHostBridge(hostClient("srv_ver_b", storageB));
    bridgeA.ensureHost("srv_ver_a", "Host A");
    bridgeB.ensureHost("srv_ver_b", "Host B");
    const sources = [
      { serverId: "srv_ver_a", hostLabel: "Host A", design: { slug, storageKey: "k-a" } },
      { serverId: "srv_ver_b", hostLabel: "Host B", design: { slug, storageKey: "k-b" } },
    ];

    try {
      const snapA = await captureDesignSnapshot(storageA, slug);
      const snapB = await captureDesignSnapshot(storageB, slug);
      const listed1 = await listVersionsFrom(sources, snapA.contentDigest);
      expect(listed1.versions).toHaveLength(1);
      expect(listed1.versions[0]!.id).toBe(`folder::${snapB.contentDigest.slice(0, 16)}`);

      // Restoring Host B's live current version must succeed through real readVersion (not fail with "folder::").
      await expect(restoreVersion(listed1.versions[0]!)).resolves.toBeUndefined();

      // When Host A also has a durable kept snapshot of the exact same digest as Host B's live folder (even with older editedAt),
      // listVersionsFrom must pick the durable kept: entry instead of the mutable folder: entry.
      await keepFiles(storageA, slug, snapB.files, { editedAt: 1, digest: snapB.contentDigest });
      const listed2 = await listVersionsFrom(sources, snapA.contentDigest);
      expect(listed2.versions).toHaveLength(1);
      expect(listed2.versions[0]!.id.startsWith("kept:")).toBe(true);
      expect(listed2.versions[0]!.source.serverId).toBe("srv_ver_a");

      // When Host B adds a unique comment to the same look, its newer folder entry must NOT be shadowed by Host A's comment-less kept snapshot.
      await writeFile(
        path.join(storageB, slug, "comments.json"),
        JSON.stringify({
          version: 1,
          nextNumber: 2,
          comments: [
            {
              id: "c-peer1",
              number: 1,
              body: "Keep me",
              status: "pending",
              createdAt: 2,
              anchor: { artboardId: "main", path: "body", tag: "body", text: "", html: "", rect: { x: 0, y: 0, width: 1, height: 1 } },
            },
          ],
        }),
      );
      const listed3 = await listVersionsFrom(sources, snapA.contentDigest);
      expect(listed3.versions).toHaveLength(1);
      expect(listed3.versions[0]!.source.serverId).toBe("srv_ver_b");

      // An incomplete peer folder (missing declared artboard HTML) must not be offered as restorable.
      await rm(path.join(storageB, slug, "main.html"));
      const listedIncomplete = await listVersionsFrom(
        [{ serverId: "srv_ver_b", hostLabel: "Host B", design: { slug, storageKey: "k-b" } }],
        snapA.contentDigest,
      );
      expect(listedIncomplete.current?.id).toBe("folder::");
      expect(listedIncomplete.versions.some((v) => v.id.startsWith("folder:"))).toBe(false);
    } finally {
      bridgeA.disconnect();
      bridgeB.disconnect();
    }
  });

  test("a slow computer adds its cards in one later step, and a failed first answer is never remembered as empty", async () => {
    const storage = memoryStorage();
    loadHomeFromCache(createHomeCache(storage));
    let answerSlow!: (home: { projects: HomeProject[]; hasSyncRepos: boolean }) => void;
    const bridges = [
      makeMockClient({ serverId: "srv_quick", label: "Quick", onListHome: async () => homeWith("prj:q", "acme/q", "quick") }),
      makeMockClient({ serverId: "srv_slow", label: "Slow", onListHome: () => new Promise((resolve) => (answerSlow = resolve)) }),
      makeMockClient({
        serverId: "srv_broken",
        label: "Broken",
        onListHome: async () => {
          throw new Error("timeout");
        },
      }),
    ].map((client) => connectDesignHostBridge(client));
    const ids = ["srv_quick", "srv_slow", "srv_broken"];
    ids.forEach((id, index) => bridges[index]!.ensureHost(id, id));

    const lists: string[][] = [];
    const stop = subscribeCrossHostHomeStore(() => lists.push(slugsOnScreen()));
    const refreshed = refreshAllOnlineHosts({
      hosts: ids.map((serverId) => ({ serverId, label: serverId, status: "online" })),
      preferredHostId: "srv_quick",
      slowHostMs: 20,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(lists).toEqual([["quick"]]);
    answerSlow(homeWith("prj:s", "acme/s", "slow"));
    await refreshed;
    stop();
    expect(lists).toEqual([["quick"], ["quick", "slow"]]);
    expect([...createHomeCache(storage).read().keys()].sort()).toEqual(["srv_quick", "srv_slow"]);
    // Its designs may be missing from the list, so the list says so.
    expect(getCrossHostHomeState().home?.unavailableHosts).toEqual([{ serverId: "srv_broken", hostLabel: "srv_broken", reason: "failed" }]);
    for (const bridge of bridges) bridge.disconnect();
  });

  test("mergeCatalogEntries is commutative", () => {
    const entryNewer = {
      pinned: true,
      pinnedStamp: { ts: 200, seq: 1, deviceId: "dev-a" },
      slug: "alpha",
      designId: "d-alpha1",
    };
    const entryOlder = {
      pinned: false,
      pinnedStamp: { ts: 100, seq: 1, deviceId: "dev-b" },
      slug: "beta",
      designId: "d-beta01",
    };
    expect(mergeCatalogEntries(entryNewer, entryOlder)).toEqual(mergeCatalogEntries(entryOlder, entryNewer));
    expect(mergeCatalogEntries(entryNewer, entryOlder).slug).toBe("alpha");
    expect(mergeCatalogEntries(entryNewer, entryOlder).designId).toBe("d-alpha1");

    const tieA = { slug: "zeta", designId: "d-zeta01" };
    const tieB = { slug: "alpha", designId: "d-alpha1" };
    expect(mergeCatalogEntries(tieA, tieB)).toEqual(mergeCatalogEntries(tieB, tieA));
  });
});
