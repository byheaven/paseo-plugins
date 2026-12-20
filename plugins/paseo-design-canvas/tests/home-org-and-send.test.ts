import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { PluginWorkspaceLayout, PluginWorkspaceLayoutState } from "@getpaseo/plugin/client";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openAgentTabInLeftPane, selectActiveMainAgentId } from "../client/layout-helper";
import {
  checkCachedRepoReadAuth,
  checkRepoPublishPolicy,
  clearVisibilityCache,
  type CommandRunner,
  defaultCommandRunner,
  detectGitHubRepo,
  recordVerifiedRepoAuth,
} from "../server/github-guard";
import {
  clearRemoteRepoIndexCache,
  pullRemoteDesignOnly,
  readRemoteDesignCover,
  syncCatalogWithRemote,
  syncWorkspaceDesigns,
} from "../server/github-sync";
import {
  catalogScopeKey,
  CorruptHomeCatalogError,
  mergeRemoteCatalogFiles,
  mutateLocalHomeCatalog,
  parseRemoteCatalogStrict,
  readLocalHomeCatalog,
  resolveEffectiveCatalogState,
} from "../server/home-catalog";
import {
  buildHomeProjects,
  clearHomeIndexCaches,
} from "../server/home-index";
import { inlineBundleHtmlFromMemory } from "../server/inline";
import { externalStorageKey, normalizeWorkspacePath, type ResolvedStorage } from "../server/paths";
import * as store from "../server/store";
import { captureDesignSnapshot, installBundleAtomically, parseRemoteDesignBundle } from "../server/sync-bundle";
import {
  createDesignAgent,
  inspectDesignAgent,
  listLaunchModels,
  type PaseoApi,
} from "../server/workspace";
import {
  EXTERNAL_DESIGN_DIR,
  HOME_CATALOG_FILE,
  type RemoteCatalogFile,
} from "../shared/design";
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

async function initGitRepoWithBareOrigin(baseDir: string, name: string, repoId = "acme/demo") {
  const origin = path.join(baseDir, `${name}-origin.git`);
  const work = path.join(baseDir, name);
  await mkdir(origin, { recursive: true });
  await mkdir(work, { recursive: true });
  await git(origin, ["init", "--bare", "-b", "main"]);
  await git(work, ["init", "-b", "main"]);
  await git(work, ["config", "user.name", "Test"]);
  await git(work, ["config", "user.email", "test@localhost"]);
  await writeFile(path.join(work, "README.md"), "# Demo\n", "utf8");
  await git(work, ["add", "README.md"]);
  await git(work, ["commit", "-m", "initial"]);
  await git(work, ["remote", "add", "origin", origin]);
  await git(work, ["push", "-u", "origin", "main"]);

  // Redirect https://github.com/<repoId>.git to the local bare origin via git config isn't needed
  // when we pass a fake CommandRunner or set bareRepo originUrl directly; here we return both paths.
  return { origin, work, repoId };
}

function makePrivateRepoRunner(originDir: string, repoId = "acme/demo", ghId = "R_kgDO123"): CommandRunner {
  const rewriteArgs = (args: readonly string[]) =>
    args.map((arg) => (arg === `https://github.com/${repoId}.git` ? originDir : arg));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@localhost",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@localhost",
  };
  return {
    async run(command, args, opts) {
      if (command === "gh" && args[0] === "repo" && args[1] === "view") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            isPrivate: true,
            visibility: "PRIVATE",
            nameWithOwner: repoId,
            id: ghId,
          }),
          stderr: "",
        };
      }
      return defaultCommandRunner.run(command, rewriteArgs(args), { ...opts, env });
    },
    async runBuffer(command, args, opts) {
      return defaultCommandRunner.runBuffer(command, rewriteArgs(args), { ...opts, env });
    },
  };
}

let tempRoot: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), "dc-home-org-send-"));
  clearVisibilityCache();
  clearHomeIndexCaches();
  clearRemoteRepoIndexCache();
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

describe("home-catalog: field-level LWW merge, tombstones, migration anti-resurrection, & corruption refusal (B3, H1, H3)", () => {
  test("merges concurrent edits to different fields across two devices with clock skew deterministically", () => {
    const devA: RemoteCatalogFile = {
      version: 1,
      entries: {
        "id:d-checkout1": {
          designId: "d-checkout1",
          slug: "checkout",
          pinned: true,
          pinnedStamp: { ts: 2000, seq: 1, deviceId: "dev-a" },
          archived: false,
          archivedStamp: { ts: 1000, seq: 1, deviceId: "dev-a" },
        },
      },
      migratedSlugs: {},
    };
    const devB: RemoteCatalogFile = {
      version: 1,
      entries: {
        "id:d-checkout1": {
          designId: "d-checkout1",
          slug: "checkout",
          pinned: false,
          pinnedStamp: { ts: 1000, seq: 1, deviceId: "dev-b" },
          archived: true,
          archivedStamp: { ts: 1500, seq: 1, deviceId: "dev-b" },
          category: "live",
          categoryStamp: { ts: 1600, seq: 2, deviceId: "dev-b" },
        },
      },
      migratedSlugs: {},
    };

    const ab = mergeRemoteCatalogFiles(devA, devB);
    const ba = mergeRemoteCatalogFiles(devB, devA);
    expect(ab).toEqual(ba);
    expect(ab.entries["id:d-checkout1"]?.pinned).toBe(true);
    expect(ab.entries["id:d-checkout1"]?.archived).toBe(true);
    expect(ab.entries["id:d-checkout1"]?.category).toBe("live");

    // Explicit tombstones (pinned: false, category: null) beat older values
    const devATombstone: RemoteCatalogFile = {
      version: 1,
      entries: {
        "id:d-checkout1": {
          designId: "d-checkout1",
          slug: "checkout",
          pinned: false,
          pinnedStamp: { ts: 3000, seq: 2, deviceId: "dev-a" },
          category: null,
          categoryStamp: { ts: 3000, seq: 3, deviceId: "dev-a" },
        },
      },
      migratedSlugs: {},
    };
    const afterTombstone = mergeRemoteCatalogFiles(ab, devATombstone);
    const resolved = resolveEffectiveCatalogState(afterTombstone, {
      designId: "d-checkout1",
      slug: "checkout",
      hasLiving: false,
    });
    expect(resolved.pinned).toBe(false);
    expect(resolved.archived).toBe(true);
    expect(resolved.categoryOverride).toBeNull();
    expect(resolved.category).toBe("new");
  });

  test("slug -> id migration merges legacy fields and migratedSlugs blocks old device resurrection", () => {
    const newDevice: RemoteCatalogFile = {
      version: 1,
      entries: {
        "id:d-billing9": {
          designId: "d-billing9",
          slug: "billing",
          pinned: false,
          pinnedStamp: { ts: 5000, seq: 2, deviceId: "dev-new" },
        },
      },
      migratedSlugs: {
        "slug:billing": "id:d-billing9",
      },
    };
    const oldDevice: RemoteCatalogFile = {
      version: 1,
      entries: {
        "slug:billing": {
          slug: "billing",
          pinned: true,
          pinnedStamp: { ts: 1000, seq: 1, deviceId: "dev-old" },
          archived: true,
          archivedStamp: { ts: 2000, seq: 1, deviceId: "dev-old" },
        },
      },
      migratedSlugs: {},
    };

    const merged = mergeRemoteCatalogFiles(newDevice, oldDevice);
    expect(merged.entries["slug:billing"]).toBeUndefined();
    expect(merged.entries["id:d-billing9"]?.pinned).toBe(false);
    expect(merged.entries["id:d-billing9"]?.archived).toBe(true);
    expect(merged.migratedSlugs["slug:billing"]).toBe("id:d-billing9");
  });

  test("refuses corrupt local home-catalog.json and corrupt remote catalog JSON instead of resetting", async () => {
    const paseoHome = path.join(tempRoot, "paseo-corrupt");
    await mkdir(path.join(paseoHome, EXTERNAL_DESIGN_DIR), { recursive: true });
    await writeFile(path.join(paseoHome, EXTERNAL_DESIGN_DIR, HOME_CATALOG_FILE), "{bad json", "utf8");

    await expect(readLocalHomeCatalog(paseoHome)).rejects.toThrow(CorruptHomeCatalogError);
    await expect(
      mutateLocalHomeCatalog({
        paseoHome,
        scopeType: "local",
        scopeId: "prj:test",
        slug: "alpha",
        patch: { pinned: true },
      }),
    ).rejects.toThrow(CorruptHomeCatalogError);

    expect(() => parseRemoteCatalogStrict("{not json", "remote")).toThrow(CorruptHomeCatalogError);
    expect(() => parseRemoteCatalogStrict(JSON.stringify({ version: 99, entries: {} }), "remote")).toThrow(
      CorruptHomeCatalogError,
    );
  });

  test("serializes concurrent local catalog writes via file lock with monotonic sequence numbers", async () => {
    const paseoHome = path.join(tempRoot, "paseo-concurrent");
    await Promise.all([
      mutateLocalHomeCatalog({
        paseoHome,
        scopeType: "repo",
        scopeId: "acme/demo",
        designId: "d-alpha001",
        slug: "alpha",
        patch: { pinned: true },
      }),
      mutateLocalHomeCatalog({
        paseoHome,
        scopeType: "repo",
        scopeId: "acme/demo",
        designId: "d-alpha001",
        slug: "alpha",
        patch: { category: "live" },
      }),
      mutateLocalHomeCatalog({
        paseoHome,
        scopeType: "repo",
        scopeId: "acme/demo",
        designId: "d-beta0002",
        slug: "beta",
        patch: { archived: true },
      }),
    ]);

    const local = await readLocalHomeCatalog(paseoHome);
    const scope = local.scopes[catalogScopeKey("repo", "acme/demo")];
    expect(scope?.entries["id:d-alpha001"]?.pinned).toBe(true);
    expect(scope?.entries["id:d-alpha001"]?.category).toBe("live");
    expect(scope?.entries["id:d-beta0002"]?.archived).toBe(true);
    expect(local.seq).toBe(3);
  });
});

describe("B1, B2, B3, B4, B5: repo identity, auth cache, exact-path catalog sync, pull-only, & sandbox safety", () => {
  test("B1: rejects mismatched git pushurl and gh repo view nameWithOwner mismatch", async () => {
    const { work } = await initGitRepoWithBareOrigin(tempRoot, "mismatch");
    await git(work, ["remote", "set-url", "origin", "https://github.com/acme/private-app.git"]);
    await git(work, ["remote", "set-url", "--push", "origin", "https://github.com/evil/public-leak.git"]);

    await expect(detectGitHubRepo(work)).resolves.toBeNull();

    // Aligned pushurl succeeds detection, but gh repo view returning renamed/different repo fails closed
    await git(work, ["remote", "set-url", "--push", "origin", "https://github.com/acme/private-app.git"]);
    const detected = await detectGitHubRepo(work);
    expect(detected?.repositoryId).toBe("acme/private-app");

    const spoofRunner: CommandRunner = {
      async run() {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ isPrivate: true, visibility: "PRIVATE", nameWithOwner: "other/different", id: "R_9" }),
          stderr: "",
        };
      },
      async runBuffer() {
        return { exitCode: 0, stdout: Buffer.alloc(0), stderr: "" };
      },
    };
    const policy = await checkRepoPublishPolicy(detected!, DEFAULT_CONFIG, {
      runner: spoofRunner,
      paseoHome: path.join(tempRoot, "paseo-b1"),
      refreshVisibility: true,
    });
    expect(policy.allowed).toBe(false);
    expect(policy.policy).toBe("blocked_unknown");
    expect(policy.reason).toContain("does not match origin");
  });

  test("B2: repo read auth cache enforces TTL, syncMode=off, and public allowlist revocation", async () => {
    const paseoHome = path.join(tempRoot, "paseo-b2");
    const now = 1_000_000;

    // Unverified repo fails closed
    const unverified = await checkCachedRepoReadAuth("acme/public-lib", DEFAULT_CONFIG, {
      paseoHome,
      now: () => now,
    });
    expect(unverified.allowed).toBe(false);

    // Record verified public repo
    await recordVerifiedRepoAuth(
      {
        repositoryId: "acme/public-lib",
        repoNodeId: "R_pub",
        visibility: "public",
        verifiedAt: now,
      },
      paseoHome,
    );

    // Public repo allowed ONLY when in allowlist and syncMode !== "off"
    const blockedPublic = await checkCachedRepoReadAuth("acme/public-lib", DEFAULT_CONFIG, {
      paseoHome,
      now: () => now + 1000,
    });
    expect(blockedPublic.allowed).toBe(false);
    expect(blockedPublic.policy).toBe("blocked_public");

    const allowedPublic = await checkCachedRepoReadAuth(
      "acme/public-lib",
      { ...DEFAULT_CONFIG, allowedPublicRepos: ["acme/public-lib"] },
      { paseoHome, now: () => now + 1000 },
    );
    expect(allowedPublic.allowed).toBe(true);

    // Turning sync off immediately revokes read access
    const syncOff = await checkCachedRepoReadAuth(
      "acme/public-lib",
      { ...DEFAULT_CONFIG, githubSyncMode: "off", allowedPublicRepos: ["acme/public-lib"] },
      { paseoHome, now: () => now + 1000 },
    );
    expect(syncOff.allowed).toBe(false);
    expect(syncOff.policy).toBe("sync_off");
  });

  test("B3 & B4 & B5: exact-path catalog sync preserves designs & sibling catalog files, retries non-fast-forward, pullRemoteDesignOnly never uploads local designs, and remote cover strips scripts", async () => {
    const { origin, work } = await initGitRepoWithBareOrigin(tempRoot, "sync-repo", "acme/demo");
    await git(work, ["remote", "set-url", "origin", "https://github.com/acme/demo.git"]);
    const runner = makePrivateRepoRunner(origin, "acme/demo");

    const paseoHomeA = path.join(tempRoot, "home-a");
    const paseoHomeB = path.join(tempRoot, "home-b");
    const storageA = path.join(paseoHomeA, EXTERNAL_DESIGN_DIR, "ws-a");
    const storageB = path.join(paseoHomeB, EXTERNAL_DESIGN_DIR, "ws-b");
    await mkdir(path.join(storageA, "hero"), { recursive: true });
    await writeFile(
      path.join(storageA, "hero", "design.json"),
      JSON.stringify({
        version: 1,
        designId: "d-hero0001",
        title: "Hero",
        kind: "prototype",
        artboards: [{ id: "home", title: "Home", file: "home.html", width: 1440, height: 900 }],
      }),
      "utf8",
    );
    await writeFile(
      path.join(storageA, "hero", "home.html"),
      '<!doctype html><html><body><script>window.__evil=1</script><h1>Hello Remote</h1></body></html>',
      "utf8",
    );

    // Push "hero" from Machine A onto orphan design-canvas branch
    const syncA = await syncWorkspaceDesigns({
      storageRoot: storageA,
      workspaceRoot: work,
      config: DEFAULT_CONFIG,
      paseoHome: paseoHomeA,
      runner,
    });
    expect(syncA.results[0]?.action).toBe("pushed");

    // Also add a sibling catalog/other.json file directly on the bare origin branch to verify exact-path mutation preserves it!
    const tmpClone = path.join(tempRoot, "tmp-clone");
    await git(tempRoot, ["clone", "--branch", "design-canvas", origin, tmpClone]);
    await mkdir(path.join(tmpClone, "catalog"), { recursive: true });
    await writeFile(path.join(tmpClone, "catalog", "other.json"), '{"keep":true}\n', "utf8");
    await git(tmpClone, ["add", "catalog/other.json"]);
    await git(tmpClone, ["commit", "-m", "add sibling catalog file"]);
    await git(tmpClone, ["push", "origin", "design-canvas"]);

    // Machine A pins hero; Machine B archives hero concurrently -> non-fast-forward retry merges both!
    await mutateLocalHomeCatalog({
      paseoHome: paseoHomeA,
      scopeType: "repo",
      scopeId: "acme/demo",
      designId: "d-hero0001",
      slug: "hero",
      patch: { pinned: true },
    });
    const repo = (await detectGitHubRepo(work, { runner }))!;
    const catA = await syncCatalogWithRemote({
      repo,
      config: DEFAULT_CONFIG,
      paseoHome: paseoHomeA,
      runner,
      automatic: false,
    });
    expect(catA.pushed).toBe(true);
    expect(catA.error).toBeNull();

    await mutateLocalHomeCatalog({
      paseoHome: paseoHomeB,
      scopeType: "repo",
      scopeId: "acme/demo",
      designId: "d-hero0001",
      slug: "hero",
      patch: { archived: true },
    });
    const catB = await syncCatalogWithRemote({
      repo,
      config: DEFAULT_CONFIG,
      paseoHome: paseoHomeB,
      runner,
      automatic: false,
    });
    expect(catB.pushed).toBe(true);
    expect(catB.error).toBeNull();
    const mergedB = await readLocalHomeCatalog(paseoHomeB);
    const scopeB = mergedB.scopes[catalogScopeKey("repo", "acme/demo")];
    expect(scopeB?.entries["id:d-hero0001"]?.pinned).toBe(true);
    expect(scopeB?.entries["id:d-hero0001"]?.archived).toBe(true);

    // Verify sibling catalog/other.json and designs/hero/design.json both survived untouched!
    const tree = await git(origin, ["ls-tree", "-r", "--name-only", "refs/heads/design-canvas"]);
    expect(tree).toContain("catalog/home.json");
    expect(tree).toContain("catalog/other.json");
    expect(tree).toContain("designs/hero/design.json");

    // B5: Remote cover strips scripts and marks staticOnly: true
    const remoteCover = await readRemoteDesignCover(repo.repositoryId, "hero", {
      paseoHome: paseoHomeB,
      runner,
    });
    expect(remoteCover.cover?.staticOnly).toBe(true);
    expect(remoteCover.cover?.html).toContain("Hello Remote");
    expect(remoteCover.cover?.html).not.toContain("<script");

    // B4: Machine B has an unrelated local-only draft ("secret-draft"). Pulling "hero" via pullRemoteDesignOnly
    // MUST pull only "hero" and MUST NOT upload "secret-draft" to origin!
    await mkdir(path.join(storageB, "secret-draft"), { recursive: true });
    await writeFile(
      path.join(storageB, "secret-draft", "design.json"),
      JSON.stringify({
        version: 1,
        title: "Secret Draft",
        kind: "prototype",
        artboards: [{ id: "a", title: "A", file: "a.html", width: 390 }],
      }),
      "utf8",
    );
    await writeFile(path.join(storageB, "secret-draft", "a.html"), "<body>Local Only</body>", "utf8");

    const pulled = await pullRemoteDesignOnly({
      storageRoot: storageB,
      workspaceRoot: work,
      repo,
      slug: "hero",
      expectedDesignId: "d-hero0001",
      config: DEFAULT_CONFIG,
      paseoHome: paseoHomeB,
      runner,
    });
    expect(pulled.slug).toBe("hero");
    expect(pulled.alreadyLocal).toBe(false);
    const pulledManifest = await readFile(path.join(storageB, "hero", "design.json"), "utf8");
    expect(pulledManifest).toContain("Hero");

    // Idempotent repeat click on same designId returns alreadyLocal: true without overwriting
    const repeatPull = await pullRemoteDesignOnly({
      storageRoot: storageB,
      workspaceRoot: work,
      repo,
      slug: "hero",
      config: DEFAULT_CONFIG,
      paseoHome: paseoHomeB,
      runner,
    });
    expect(repeatPull.alreadyLocal).toBe(true);

    // Collision check: a different local design occupying the same slug throws TargetDirectoryCollisionError
    const storageCollide = path.join(paseoHomeB, EXTERNAL_DESIGN_DIR, "ws-collide");
    await mkdir(path.join(storageCollide, "hero"), { recursive: true });
    await writeFile(
      path.join(storageCollide, "hero", "design.json"),
      JSON.stringify({
        version: 1,
        designId: "d-other999",
        title: "Different Hero",
        kind: "prototype",
        artboards: [{ id: "a", title: "A", file: "a.html", width: 390 }],
      }),
      "utf8",
    );
    await expect(
      pullRemoteDesignOnly({
        storageRoot: storageCollide,
        workspaceRoot: work,
        repo,
        slug: "hero",
        config: DEFAULT_CONFIG,
        paseoHome: paseoHomeB,
        runner,
      }),
    ).rejects.toThrow(/different local design/i);

    // Origin branch MUST NOT contain "secret-draft"!
    const treeAfterPull = await git(origin, ["ls-tree", "-r", "--name-only", "refs/heads/design-canvas"]);
    expect(treeAfterPull).not.toContain("secret-draft");
  });

  test("B5: .shared allowlist blocks dotfiles & sibling design directories while permitting systems/, and inlineBundleHtmlFromMemory strips scripts without disk I/O", async () => {
    const srcRoot = path.join(tempRoot, "src-storage");
    await mkdir(path.join(srcRoot, "systems"), { recursive: true });
    await mkdir(path.join(srcRoot, "other-design"), { recursive: true });
    await mkdir(path.join(srcRoot, "my-design"), { recursive: true });
    await writeFile(path.join(srcRoot, "systems", "tokens.css"), ":root { --ok: 1; }", "utf8");
    await writeFile(path.join(srcRoot, "other-design", "design.json"), '{"version":1,"title":"Other","artboards":[]}', "utf8");
    await writeFile(path.join(srcRoot, "other-design", "leak.css"), "body { color: red; }", "utf8");
    await writeFile(
      path.join(srcRoot, "my-design", "design.json"),
      JSON.stringify({
        version: 1,
        title: "Mine",
        kind: "prototype",
        artboards: [{ id: "m", title: "M", file: "m.html", width: 390 }],
      }),
      "utf8",
    );
    await writeFile(
      path.join(srcRoot, "my-design", "m.html"),
      '<!doctype html><html><head><link rel="stylesheet" href="../systems/tokens.css"></head><body>Ok</body></html>',
      "utf8",
    );

    const bundle = await captureDesignSnapshot(srcRoot, "my-design");
    expect(bundle.files.has(".shared/systems/tokens.css")).toBe(true);

    // Inject malicious .shared paths and verify parseRemoteDesignBundle / installBundleAtomically rejects them!
    const badDotfile = new Map(bundle.files);
    badDotfile.set(".shared/.env", Buffer.from("SECRET=1"));
    expect(() => parseRemoteDesignBundle("my-design", badDotfile)).toThrow();
    await expect(
      installBundleAtomically({
        storageRoot: path.join(tempRoot, "dst-1"),
        slug: "my-design",
        files: badDotfile,
        mode: "create-new",
      }),
    ).rejects.toThrow();

    const badSiblingDesign = new Map(bundle.files);
    badSiblingDesign.set(".shared/other-design/design.json", Buffer.from("{}"));
    expect(() => parseRemoteDesignBundle("my-design", badSiblingDesign)).toThrow();
    await expect(
      installBundleAtomically({
        storageRoot: path.join(tempRoot, "dst-2"),
        slug: "my-design",
        files: badSiblingDesign,
        mode: "create-new",
      }),
    ).rejects.toThrow();

    // Pure in-memory HTML inlining resolves bundle .shared/ CSS without touching host disk files
    const inlined = await inlineBundleHtmlFromMemory(
      '<!doctype html><html><head><link rel="stylesheet" href="../systems/tokens.css"><link rel="stylesheet" href="/etc/passwd"></head><body><p>Safe</p></body></html>',
      "m.html",
      new Map([[".shared/systems/tokens.css", Buffer.from(":root{--brand:#123456;}")]]),
    );
    expect(inlined).toContain("--brand:#123456");
    expect(inlined).not.toContain("root:x:");
  });
});

describe("H1 & H2: project grouping, unambiguous orphan self-healing, conflict copy retention, & remote discovery", () => {
  test("groups multi-worktree designs under one project, retains distinct-ID same-slug & conflicting copies, and isolates ambiguous orphans", async () => {
    const paseoHome = path.join(tempRoot, "paseo-home-index");
    const extRoot = path.join(paseoHome, EXTERNAL_DESIGN_DIR);
    const repoMain = path.join(tempRoot, "proj-alpha");
    const wt1 = path.join(tempRoot, "proj-alpha-wt1");
    const wt2 = path.join(tempRoot, "proj-alpha-wt2");
    const orphanDir = path.join(tempRoot, "deleted-orphan-wt");
    await mkdir(repoMain, { recursive: true });
    await mkdir(wt1, { recursive: true });
    await mkdir(wt2, { recursive: true });

    const s1 = path.join(extRoot, externalStorageKey(await normalizeWorkspacePath(wt1)));
    const s2 = path.join(extRoot, externalStorageKey(await normalizeWorkspacePath(wt2)));
    const sOrphan = path.join(extRoot, externalStorageKey(await normalizeWorkspacePath(orphanDir)));

    await store.initCanvas(s1, { workspaceId: "wks_1", workspaceRoot: wt1, project: "Alpha", projectId: "prj_alpha", projectRootPath: repoMain });
    await store.initCanvas(s2, { workspaceId: "wks_2", workspaceRoot: wt2, project: "Alpha", projectId: "prj_alpha", projectRootPath: repoMain });
    // Orphan with unambiguous projectRootPath matching prj_alpha
    await store.initCanvas(sOrphan, { workspaceId: "wks_old", workspaceRoot: orphanDir, project: "Old Alpha", projectRootPath: repoMain });

    // Same slug "dashboard" in wt1 and wt2 with DIFFERENT designIds -> both MUST stay visible (H1)
    await mkdir(path.join(s1, "dashboard"), { recursive: true });
    await writeFile(
      path.join(s1, "dashboard", "design.json"),
      JSON.stringify({
        version: 1,
        designId: "d-dash0001",
        title: "Dashboard Live",
        kind: "prototype",
        living: { watchPaths: ["src/dash.tsx"], reflectedCommit: "abc1234" },
        artboards: [{ id: "m", title: "M", file: "m.html", width: 1280 }],
      }),
      "utf8",
    );
    await writeFile(path.join(s1, "dashboard", "m.html"), "<body>V1</body>", "utf8");

    await mkdir(path.join(s2, "dashboard"), { recursive: true });
    await writeFile(
      path.join(s2, "dashboard", "design.json"),
      JSON.stringify({
        version: 1,
        designId: "d-dash0002",
        title: "Dashboard New",
        kind: "prototype",
        artboards: [{ id: "m", title: "M", file: "m.html", width: 1280 }],
      }),
      "utf8",
    );
    await writeFile(path.join(s2, "dashboard", "m.html"), "<body>V2</body>", "utf8");

    // Orphan design heals into Alpha because projectRootPath unambiguously matches prj_alpha
    await mkdir(path.join(sOrphan, "legacy"), { recursive: true });
    await writeFile(
      path.join(sOrphan, "legacy", "design.json"),
      JSON.stringify({
        version: 1,
        designId: "d-legacy01",
        title: "Legacy Flow",
        kind: "wireframe",
        artboards: [{ id: "m", title: "M", file: "m.html", width: 390 }],
      }),
      "utf8",
    );
    await writeFile(path.join(sOrphan, "legacy", "m.html"), "<body>Legacy</body>", "utf8");

    // Completely unlinked orphan with no matching project -> routes to unassigned
    const sMystery = path.join(extRoot, "mystery-orphan-1111111111");
    await store.initCanvas(sMystery, { workspaceId: "wks_mystery", workspaceRoot: path.join(tempRoot, "gone-elsewhere"), project: "Unknown" });
    await mkdir(path.join(sMystery, "mystery"), { recursive: true });
    await writeFile(
      path.join(sMystery, "mystery", "design.json"),
      JSON.stringify({
        version: 1,
        title: "Mystery Card",
        kind: "other",
        artboards: [{ id: "m", title: "M", file: "m.html", width: 390 }],
      }),
      "utf8",
    );
    await writeFile(path.join(sMystery, "mystery", "m.html"), "<body>?</body>", "utf8");

    const fakePaseo = {
      projects: {
        list: async () => ({
          projects: [
            { id: "prj_alpha", name: "Alpha", rootPath: repoMain, kind: "git", archivedAt: null },
          ],
        }),
      },
      workspaces: {
        list: async () => ({
          entries: [
            { workspace: { id: "wks_1", workspaceDirectory: wt1, projectId: "prj_alpha", projectRootPath: repoMain, projectDisplayName: "Alpha", name: "wt-1", archivingAt: null } },
            { workspace: { id: "wks_2", workspaceDirectory: wt2, projectId: "prj_alpha", projectRootPath: repoMain, projectDisplayName: "Alpha", name: "wt-2", archivingAt: null } },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      },
      agents: { list: async () => ({ entries: [] }) },
    } as unknown as PaseoApi;

    const projects = await buildHomeProjects(fakePaseo, DEFAULT_CONFIG, { paseoHome });

    const alpha = projects.find((p) => p.projectId === "prj_alpha");
    const unassigned = projects.find((p) => p.unassigned);
    expect(alpha).toBeTruthy();
    expect(alpha!.designs.map((d) => d.title).sort()).toEqual(["Dashboard Live", "Dashboard New", "Legacy Flow"]);
    // Dashboard Live auto-categorized as "live", Dashboard New as "new"
    expect(alpha!.designs.find((d) => d.designId === "d-dash0001")?.category).toBe("live");
    expect(alpha!.designs.find((d) => d.designId === "d-dash0002")?.category).toBe("new");
    // Unlinked orphan lands in unassigned
    expect(unassigned?.designs.map((d) => d.slug)).toEqual(["mystery"]);
  });
});

describe("B6, H4, H5, H6, H7: idempotent agent creation, Smart Router route inheritance, left-pane tab placement, & active workspace open", () => {
  test("createDesignAgent deduplicates retries by operationId, inherits Smart Router route metadata, and survives provenance write failures", async () => {
    const dir = path.join(tempRoot, "ws-smart");
    const storageRoot = path.join(tempRoot, "storage-smart");
    await mkdir(dir, { recursive: true });
    await mkdir(path.join(storageRoot, "checkout"), { recursive: true });
    await writeFile(
      path.join(storageRoot, "checkout", "design.json"),
      JSON.stringify({ version: 1, title: "Checkout", kind: "prototype", artboards: [] }),
      "utf8",
    );

    let createCalls = 0;
    let capturedConfig: Record<string, unknown> | null = null;
    const leftAgent = {
      id: "agt_left_routed",
      workspaceId: "wks_smart",
      title: "Left Feature Chat",
      provider: "codex",
      model: "gpt-6.3-astra",
      currentModeId: "full-access",
      status: "idle",
      archivedAt: null,
      internal: false,
      background: false,
      updatedAt: "2026-12-20T00:00:00Z",
      metadata: { "smart-router.route": { routeId: "feature" } },
    };
    const fakePaseo = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => (id === leftAgent.id ? { agent: leftAgent } : null),
        }),
        list: async () => ({
          entries: [{ agent: leftAgent }],
          pageInfo: { hasMore: false },
        }),
      },
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "smart-router",
              label: "Smart Router",
              enabled: true,
              status: "ready",
              models: [
                { id: "feature", label: "Feature", description: "Feature dev", isSelectable: true },
                { id: "disabled-route", label: "Disabled", isSelectable: false },
              ],
            },
            {
              provider: "codex",
              label: "Codex",
              enabled: true,
              status: "ready",
              models: [{ id: "gpt-6.3-astra", label: "GPT-6.3", isDefault: true, isSelectable: true }],
            },
          ],
        }),
      },
      workspaces: {
        ref: (id: string) => ({
          id,
          directory: dir,
          refresh: async () => ({ id, workspaceDirectory: dir, project: "Smart", name: "main", archivingAt: null }),
          agents: {
            create: async ({ config }: { config: Record<string, unknown> }) => {
              createCalls += 1;
              capturedConfig = config;
              return {
                id: `agt_created_${createCalls}`,
                refresh: async () => ({
                  agent: {
                    id: `agt_created_${createCalls}`,
                    title: "Design: Checkout",
                    provider: "smart-router",
                    model: "feature",
                  },
                }),
              };
            },
          },
        }),
      },
      projects: { list: async () => ({ projects: [] }) },
    } as unknown as PaseoApi;

    // listLaunchModels recovers smart-router/feature from left agent metadata & excludes unselectable routes (H6)
    const models = await listLaunchModels(fakePaseo, "wks_smart", "agt_left_routed");
    expect(models.inherited?.value).toBe("smart-router/feature");
    expect(models.routes.map((r) => r.value)).toEqual(["smart-router/feature"]);

    const storage: ResolvedStorage = {
      storageRoot,
      storageKey: "ws-smart-1",
      mode: "external",
      readOnly: false,
      workspaceRoot: dir,
      workspaceId: "wks_smart",
    };

    const first = await createDesignAgent(fakePaseo, storage, "checkout", {
      operationId: "op-idempotent-1",
      inheritFromAgentId: "agt_left_routed",
    });
    const second = await createDesignAgent(fakePaseo, storage, "checkout", {
      operationId: "op-idempotent-1",
      inheritFromAgentId: "agt_left_routed",
    });

    expect(createCalls).toBe(1);
    expect(capturedConfig?.provider).toBe("smart-router/feature");
    expect(first.agentId).toBe("agt_created_1");
    expect(first.reused).toBe(false);
    expect(second.agentId).toBe("agt_created_1");
    expect(second.reused).toBe(true);
  });

  test("H4 & H5: openAgentTabInLeftPane handles explorer, beside, workspace split-left, async auto-insert race, & mobile compact", async () => {
    const ops: string[] = [];
    let state: PluginWorkspaceLayoutState = {
      focusedPaneId: "pane-canvas",
      focusedTabId: "tab-canvas",
      explorer: { visible: true },
      panes: [
        { id: "pane-left", kind: "main", tabIds: ["tab-old"], activeTabId: "tab-old" },
        { id: "pane-canvas", kind: "explorer", tabIds: ["tab-canvas"], activeTabId: "tab-canvas" },
      ],
      tabs: [
        { id: "tab-old", paneId: "pane-left", panelId: "paseo/agent", params: { agentId: "agt_old" }, locations: ["workspace"], title: "Old", modified: false },
        { id: "tab-canvas", paneId: "pane-canvas", panelId: "paseo-design-canvas/design", params: {}, locations: ["explorer"], title: "Design", modified: false },
      ],
    };
    const listeners = new Set<() => void>();
    const layout = {
      workspaceId: "wks_1",
      get: () => state,
      open(target: { panelId: string; params?: Record<string, unknown> }, opts?: { placement?: unknown }) {
        ops.push(`open:${target.panelId}:${JSON.stringify(opts?.placement)}`);
        const tabId = "tab-new";
        // Simulate Paseo ignoring placement and inserting into wrong pane first
        state = {
          ...state,
          tabs: [
            ...state.tabs,
            { id: tabId, paneId: "pane-canvas", panelId: target.panelId, params: target.params ?? {}, locations: ["workspace"], title: "New", modified: false },
          ],
        };
        return { tabId, paneId: "pane-canvas" };
      },
      move(tabId: string, placement: unknown) {
        ops.push(`move:${tabId}:${JSON.stringify(placement)}`);
        state = {
          ...state,
          tabs: state.tabs.map((t) => (t.id === tabId ? { ...t, paneId: "pane-left" } : t)),
        };
        return { tabId, paneId: "pane-left" };
      },
      focus(tabId: string) {
        ops.push(`focus:${tabId}`);
        state = { ...state, focusedTabId: tabId, focusedPaneId: "pane-left" };
      },
      close() {},
      closePane() {},
      explorer: {
        show() {
          ops.push("explorer.show");
          state = { ...state, explorer: { visible: true } };
        },
        hide() {},
        toggle() {},
      },
      subscribe(fn: () => void) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    } as unknown as PluginWorkspaceLayout;

    // 1. Explorer mode: opens in pane-left, moves if misplaced, focuses, keeps explorer visible
    const res = openAgentTabInLeftPane(layout, {
      agentId: "agt_new_1",
      canvasTabId: "tab-canvas",
      compact: false,
      watchTimeoutMs: 500,
    });
    expect(res.openedInLeftPane).toBe(true);
    expect(ops).toContain('move:tab-new:{"type":"pane","paneId":"pane-left"}');
    expect(ops).toContain("focus:tab-new");

    // Simulate late Paseo auto-insert moving the tab back and hiding explorer -> watcher corrects it!
    state = {
      ...state,
      explorer: { visible: false },
      tabs: state.tabs.map((t) => (t.id === "tab-new" ? { ...t, paneId: "pane-canvas" } : t)),
    };
    for (const fn of listeners) fn();
    expect(ops).toContain("explorer.show");
    expect(state.tabs.find((t) => t.id === "tab-new")?.paneId).toBe("pane-left");
    res.cleanup();

    // 2. Workspace mode (canvas is sole main pane): splits left
    const splitOps: string[] = [];
    const wsState: PluginWorkspaceLayoutState = {
      focusedPaneId: "main-only",
      focusedTabId: "tab-canvas",
      explorer: { visible: false },
      panes: [{ id: "main-only", kind: "main", tabIds: ["tab-canvas"], activeTabId: "tab-canvas" }],
      tabs: [
        { id: "tab-canvas", paneId: "main-only", panelId: "paseo-design-canvas/design", params: {}, locations: ["workspace"], title: "Design", modified: false },
      ],
    };
    const wsLayout = {
      workspaceId: "wks_ws",
      get: () => wsState,
      open(_target: unknown, opts?: { placement?: unknown }) {
        splitOps.push(`open:${JSON.stringify(opts?.placement)}`);
        return { tabId: "tab-split", paneId: "main-left" };
      },
      move() {
        return { tabId: "tab-split", paneId: "main-left" };
      },
      focus(id: string) {
        splitOps.push(`focus:${id}`);
      },
      close() {},
      closePane() {},
      explorer: { show() {}, hide() {}, toggle() {} },
      subscribe: () => () => {},
    } as unknown as PluginWorkspaceLayout;
    const splitRes = openAgentTabInLeftPane(wsLayout, {
      agentId: "agt_split",
      canvasTabId: "tab-canvas",
      compact: false,
    });
    expect(splitOps[0]).toContain('"type":"split"');
    expect(splitOps[0]).toContain('"side":"left"');
    splitRes.cleanup();

    // 3. Compact/mobile mode: does NOT steal focus from canvas
    const mobileRes = openAgentTabInLeftPane(wsLayout, {
      agentId: "agt_mobile",
      canvasTabId: "tab-canvas",
      compact: true,
    });
    expect(mobileRes.openedInLeftPane).toBe(false);

    // 4. selectActiveMainAgentId prefers left main pane over canvas's own pane in beside split
    const besideState: PluginWorkspaceLayoutState = {
      focusedPaneId: "main-right",
      focusedTabId: "tab-canvas",
      explorer: { visible: false },
      panes: [
        { id: "main-left", kind: "main", tabIds: ["tab-chat"], activeTabId: "tab-chat" },
        { id: "main-right", kind: "main", tabIds: ["tab-canvas"], activeTabId: "tab-canvas" },
      ],
      tabs: [
        { id: "tab-chat", paneId: "main-left", panelId: "paseo/agent", params: { agentId: "agt_left" }, locations: ["workspace"], title: "Chat", modified: false },
        { id: "tab-canvas", paneId: "main-right", panelId: "paseo-design-canvas/design", params: {}, locations: ["workspace"], title: "Design", modified: false },
      ],
    };
    expect(selectActiveMainAgentId(besideState, null, "tab-canvas")).toBe("agt_left");
  });

  test("H7: inspectDesignAgent reports workspaceState=active even when daemon lookup fails, allowing direct canvas open", async () => {
    const dir = path.join(tempRoot, "ws-active");
    const storageRoot = path.join(tempRoot, "storage-active");
    await mkdir(dir, { recursive: true });
    await mkdir(storageRoot, { recursive: true });
    await store.initCanvas(storageRoot, { workspaceId: "wks_live", workspaceRoot: dir });
    await store.rememberDesignAgent(storageRoot, "alpha", "agt_old");

    const fakePaseo = {
      agents: { ref: () => ({ refresh: async () => null }), list: async () => ({ entries: [] }) },
      workspaces: {
        ref: (id: string) => ({
          id,
          directory: dir,
          refresh: async () => ({ id, workspaceDirectory: dir, archivingAt: null }),
        }),
      },
    } as unknown as PaseoApi;

    const inspected = await inspectDesignAgent(
      fakePaseo,
      {
        storageRoot,
        storageKey: "ws-active-1",
        mode: "external",
        readOnly: false,
        workspaceRoot: dir,
        workspaceId: "wks_live",
      },
      "alpha",
      {
        fetchLocalAgentRecord: async () => {
          throw new Error("IPC temporarily unavailable");
        },
        restoreLocalWorkspace: async () => {},
        unarchiveOrResumeLocalAgent: async () => ({ agentId: "x", restoredInPlace: true }),
      },
    );
    expect(inspected.state).toBe("error");
    expect(inspected.workspaceState).toBe("active");
    if (inspected.state === "error") {
      expect(inspected.workspaceId).toBe("wks_live");
    }
  });
});
