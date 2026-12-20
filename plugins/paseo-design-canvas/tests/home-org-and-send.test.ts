import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { PluginWorkspaceLayout, PluginWorkspaceLayoutState } from "@getpaseo/plugin/client";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  openAgentTabInLeftPane,
  resolveEffectiveTargetAgent,
  selectActiveMainAgentId,
} from "../client/layout-helper";
import { LockOwnershipLostError, LockTimeoutError, withCrossProcessLock } from "../server/fs-lock";
import {
  checkCachedRepoReadAuth,
  checkRepoPublishPolicy,
  clearVisibilityCache,
  type CommandRunner,
  defaultCommandRunner,
  detectGitHubRepo,
  invalidateVerifiedRepoAuth,
  rebindRepoIdentity,
  recordVerifiedRepoAuth,
} from "../server/github-guard";
import {
  clearRemoteRepoIndexCache,
  pullRemoteDesignOnly,
  readCachedRemoteRepoIndex,
  readRemoteDesignCover,
  syncCatalogWithRemote,
  syncWorkspaceDesigns,
} from "../server/github-sync";
import { registerHandlers } from "../server/handlers";
import {
  CatalogRepoIdentityMismatchError,
  catalogScopeKey,
  CorruptHomeCatalogError,
  mergeRemoteCatalogFiles,
  mergeRemoteScopeIntoLocalCatalog,
  mutateLocalHomeCatalog,
  parseRemoteCatalogStrict,
  readLocalHomeCatalog,
  resolveEffectiveCatalogState,
} from "../server/home-catalog";
import {
  buildHomeIndex,
  buildHomeProjects,
  clearHomeIndexCaches,
  pullAndPrepareRemoteDesign,
  refreshHomeRemoteRepos,
} from "../server/home-index";
import { inlineBundleHtmlFromMemory } from "../server/inline";
import { checkLivingDesigns } from "../server/living";
import { externalStorageKey, normalizeWorkspacePath, type ResolvedStorage } from "../server/paths";
import * as store from "../server/store";
import { captureDesignSnapshot, installBundleAtomically, parseRemoteDesignBundle } from "../server/sync-bundle";
import {
  createDesignAgent,
  inspectDesignAgent,
  listLaunchModels,
  type PaseoApi,
  verifyWorkspaceAgent,
} from "../server/workspace";
import {
  EXTERNAL_DESIGN_DIR,
  HOME_CATALOG_FILE,
  type RemoteCatalogFile,
} from "../shared/design";
import { getSyncStatus, updateHomeDesignState } from "../shared/rpc";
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
      const res = await defaultCommandRunner.run(command, rewriteArgs(args), { ...opts, env });
      if (command === "git" && args.includes("get-url") && res.exitCode === 0) {
        return {
          ...res,
          stdout: res.stdout
            .split(/\r?\n/)
            .map((line) => (line.trim() === originDir ? `https://github.com/${repoId}.git` : line))
            .join("\n"),
        };
      }
      return res;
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

  test("quarantines corrupt local home-catalog.json for recovery while refusing corrupt remote catalog JSON", async () => {
    const paseoHome = path.join(tempRoot, "paseo-corrupt");
    const rootDir = path.join(paseoHome, EXTERNAL_DESIGN_DIR);
    await mkdir(rootDir, { recursive: true });
    await writeFile(path.join(rootDir, HOME_CATALOG_FILE), "{bad json", "utf8");

    const recovered = await readLocalHomeCatalog(paseoHome);
    expect(recovered.scopes).toEqual({});
    const backups = (await readdir(rootDir)).filter((f) => f.startsWith("home-catalog.corrupt-") && f.endsWith(".json"));
    expect(backups).toHaveLength(1);
    expect(await readFile(path.join(rootDir, backups[0]!), "utf8")).toBe("{bad json");

    const mutated = await mutateLocalHomeCatalog({
      paseoHome,
      scopeType: "local",
      scopeId: "ws-recovered",
      slug: "alpha",
      patch: { pinned: true },
    });
    expect(mutated.entry.pinned).toBe(true);
    expect((await lstat(path.join(rootDir, HOME_CATALOG_FILE))).isFile()).toBe(true);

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

describe("Cross-family PR #59 review regressions (C1-C2, H1-H13, M1-M5)", () => {
  test("C1: getSyncStatus is a pure read and never schedules background pushes for unrelated local drafts", async () => {
    const { origin, work } = await initGitRepoWithBareOrigin(tempRoot, "c1-repo", "acme/c1");
    await git(work, ["remote", "set-url", "origin", "https://github.com/acme/c1.git"]);
    const paseoHome = path.join(tempRoot, "c1-home");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = paseoHome;
    try {
      const storage = path.join(paseoHome, EXTERNAL_DESIGN_DIR, await externalStorageKey(work, "wks_c1"));
      await store.initCanvas(storage, { workspaceId: "wks_c1", workspaceRoot: work });
      await mkdir(path.join(storage, "draft"), { recursive: true });
      await writeFile(
        path.join(storage, "draft", "design.json"),
        JSON.stringify({
          version: 1,
          designId: "d-draft001",
          title: "Unrelated Draft",
          kind: "prototype",
          artboards: [{ id: "main", title: "Main", file: "main.html", width: 1280, height: 800 }],
        }),
        "utf8",
      );
      await writeFile(path.join(storage, "draft", "main.html"), "<!doctype html><body>Draft</body>", "utf8");

      const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      const fakeServer = {
        handle(def: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) {
          handlers.set(def.name, fn);
        },
      };
      const fakePaseo = {
        workspaces: {
          ref: () => ({
            id: "wks_c1",
            directory: work,
            refresh: async () => ({ id: "wks_c1", workspaceDirectory: work, projectDisplayName: "C1", name: "main" }),
          }),
          list: async () => ({ entries: [] }),
        },
      };
      registerHandlers(fakeServer as never, {
        getConfig: () => ({ ...DEFAULT_CONFIG, githubSyncMode: "auto-private" }),
        getReadyConfig: async () => ({ ...DEFAULT_CONFIG, githubSyncMode: "auto-private" }),
      });

      const statusFn = handlers.get(getSyncStatus.name)!;
      const status = (await statusFn({ workspaceId: "wks_c1", refreshVisibility: false }, { paseo: fakePaseo })) as {
        designs: Array<{ slug: string }>;
      };
      expect(status.designs.map((d) => d.slug)).toEqual(["draft"]);

      await new Promise((r) => setTimeout(r, 150));
      const refs = await git(origin, ["show-ref"]).catch(() => "");
      expect(refs).not.toContain("design-canvas");
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  test("C2: remotely pulled Living manifest never auto-spawns background agents, and watchPaths edit revokes local auth", async () => {
    const { origin, work } = await initGitRepoWithBareOrigin(tempRoot, "c2-repo", "acme/c2");
    await mkdir(path.join(work, "src"), { recursive: true });
    await writeFile(path.join(work, "src", "app.tsx"), "export const v = 1;\n", "utf8");
    await git(work, ["add", "."]);
    await git(work, ["commit", "-m", "v1"]);
    const baseSha = (await git(work, ["rev-parse", "HEAD"])).trim();
    await git(work, ["push", "origin", "main"]);
    await git(work, ["remote", "set-url", "origin", "https://github.com/acme/c2.git"]);
    const runner = makePrivateRepoRunner(origin, "acme/c2", "R_kgDOc2");

    const homeA = path.join(tempRoot, "c2-home-a");
    const homeB = path.join(tempRoot, "c2-home-b");
    const storageA = path.join(homeA, EXTERNAL_DESIGN_DIR, "ws-a");
    const storageB = path.join(homeB, EXTERNAL_DESIGN_DIR, "ws-b");
    await mkdir(path.join(storageA, "hero"), { recursive: true });
    await writeFile(
      path.join(storageA, "hero", "design.json"),
      JSON.stringify({
        version: 1,
        designId: "d-c2hero01",
        title: "Hero",
        kind: "prototype",
        artboards: [{ id: "main", title: "Main", file: "main.html", width: 1280, height: 800 }],
        living: { watchPaths: ["src/**"], reflectedCommit: baseSha },
      }),
      "utf8",
    );
    await writeFile(path.join(storageA, "hero", "main.html"), "<!doctype html><body>Hero</body>", "utf8");

    await syncWorkspaceDesigns({
      storageRoot: storageA,
      workspaceRoot: work,
      config: DEFAULT_CONFIG,
      paseoHome: homeA,
      runner,
    });

    const repo = (await detectGitHubRepo(work, { runner }))!;
    await pullRemoteDesignOnly({
      repo,
      storageRoot: storageB,
      workspaceId: "wks_b",
      workspaceRoot: work,
      slug: "hero",
      expectedDesignId: "d-c2hero01",
      config: DEFAULT_CONFIG,
      paseoHome: homeB,
      runner,
    });

    await writeFile(path.join(work, "src", "app.tsx"), "export const v = 2;\n", "utf8");
    await git(work, ["add", "."]);
    await git(work, ["commit", "-m", "v2"]);
    await git(work, ["push", origin, "main:refs/heads/main"]);
    await git(work, ["fetch", origin, "+refs/heads/main:refs/remotes/origin/main"]);

    let spawnCount = 0;
    const fakePaseo = {
      providers: {
        snapshot: async () => ({
          entries: [{ provider: "codex", enabled: true, models: [{ id: "gpt-6", isDefault: true }] }],
        }),
      },
      workspaces: {
        ref: () => ({
          agents: {
            create: async () => {
              spawnCount += 1;
              return { id: `bg-${spawnCount}` };
            },
          },
        }),
      },
      agents: { ref: () => ({ refresh: async () => ({ agent: { status: "running" } }) }) },
    } as unknown as PaseoApi;

    const checkedRemote = await checkLivingDesigns({
      storageRoot: storageB,
      workspaceRoot: work,
      workspaceId: "wks_b",
      config: { ...DEFAULT_CONFIG, livingCatchupEnabled: true },
      triggerCatchup: true,
      paseo: fakePaseo,
      paseoHome: homeB,
      runner,
    });
    expect(checkedRemote.items[0]?.status).toBe("stale");
    expect(spawnCount).toBe(0);

    await store.setLivingDesign(
      storageB,
      "hero",
      { watchPaths: ["src/**"], reflectedCommit: baseSha },
      { repositoryId: "acme/c2", repoNodeId: "R_kgDOc2", source: "local_tool" },
    );
    const tampered = (await store.readManifest(storageB, "hero")).manifest!;
    await store.writeManifest(storageB, "hero", {
      ...tampered,
      living: { watchPaths: ["src/**", "README.md"], reflectedCommit: baseSha },
    });
    await checkLivingDesigns({
      storageRoot: storageB,
      workspaceRoot: work,
      workspaceId: "wks_b",
      config: { ...DEFAULT_CONFIG, livingCatchupEnabled: true },
      triggerCatchup: true,
      paseo: fakePaseo,
      paseoHome: homeB,
      runner,
    });
    expect(spawnCount).toBe(0);
  });

  test("H1: missing GitHub id/nameWithOwner fails closed; immutable repo ID change blocks until explicit rebind", async () => {
    const paseoHome = path.join(tempRoot, "h1-home");
    const repo = {
      repoRoot: tempRoot,
      remoteUrl: "https://github.com/acme/recreated.git",
      owner: "acme",
      repo: "recreated",
      repositoryId: "acme/recreated",
      nameWithOwner: "acme/recreated",
      defaultBranch: "main",
    };
    const makeRunner = (payload: Record<string, unknown>): CommandRunner => ({
      async run() {
        return { exitCode: 0, stdout: JSON.stringify(payload), stderr: "" };
      },
      async runBuffer() {
        return { exitCode: 0, stdout: Buffer.from(JSON.stringify(payload)), stderr: "" };
      },
    });

    const missingId = await checkRepoPublishPolicy(repo, DEFAULT_CONFIG, {
      runner: makeRunner({ isPrivate: true, visibility: "PRIVATE", nameWithOwner: "acme/recreated" }),
      refreshVisibility: true,
      paseoHome,
    });
    expect(missingId.allowed).toBe(false);

    const missingName = await checkRepoPublishPolicy(repo, DEFAULT_CONFIG, {
      runner: makeRunner({ isPrivate: true, visibility: "PRIVATE", id: "R_v1" }),
      refreshVisibility: true,
      paseoHome,
    });
    expect(missingName.allowed).toBe(false);

    const v1 = await checkRepoPublishPolicy(repo, DEFAULT_CONFIG, {
      runner: makeRunner({ isPrivate: true, visibility: "PRIVATE", nameWithOwner: "acme/recreated", id: "R_v1" }),
      refreshVisibility: true,
      paseoHome,
    });
    expect(v1.allowed).toBe(true);
    expect(v1.repoNodeId).toBe("R_v1");

    const v2Blocked = await checkRepoPublishPolicy(repo, DEFAULT_CONFIG, {
      runner: makeRunner({ isPrivate: true, visibility: "PRIVATE", nameWithOwner: "acme/recreated", id: "R_v2" }),
      refreshVisibility: true,
      paseoHome,
    });
    expect(v2Blocked.allowed).toBe(false);
    expect(v2Blocked.reason).toMatch(/changed/i);

    const cachedAfterMismatch = await checkCachedRepoReadAuth("acme/recreated", DEFAULT_CONFIG, { paseoHome });
    expect(cachedAfterMismatch.allowed).toBe(false);

    await mutateLocalHomeCatalog({
      scopeType: "repo",
      scopeId: "acme/recreated",
      repoNodeId: "R_v1",
      designId: "d-old00001",
      slug: "old",
      patch: { pinned: true },
      paseoHome,
    });
    await expect(
      mergeRemoteScopeIntoLocalCatalog({
        repositoryId: "acme/recreated",
        repoNodeId: "R_v2",
        remoteCatalog: null,
        paseoHome,
      }),
    ).rejects.toBeInstanceOf(CatalogRepoIdentityMismatchError);

    await rebindRepoIdentity("acme/recreated", "R_v2", paseoHome);
    const v2Allowed = await checkRepoPublishPolicy(repo, DEFAULT_CONFIG, {
      runner: makeRunner({ isPrivate: true, visibility: "PRIVATE", nameWithOwner: "acme/recreated", id: "R_v2" }),
      refreshVisibility: true,
      paseoHome,
    });
    expect(v2Allowed.allowed).toBe(true);
    expect(v2Allowed.repoNodeId).toBe("R_v2");
  });

  test("H2: rejects multi-pushurl remotes, mismatched target workspace repo, and config-off flip during catalog fetch", async () => {
    const { origin, work } = await initGitRepoWithBareOrigin(tempRoot, "h2-repo-a", "acme/repo-a");
    const { work: workB } = await initGitRepoWithBareOrigin(tempRoot, "h2-repo-b", "acme/repo-b");
    await git(work, ["remote", "set-url", "origin", "https://github.com/acme/repo-a.git"]);
    await git(workB, ["remote", "set-url", "origin", "https://github.com/acme/repo-b.git"]);

    await git(work, ["remote", "set-url", "--add", "--push", "origin", "https://github.com/acme/repo-a.git"]);
    await git(work, ["remote", "set-url", "--add", "--push", "origin", "https://github.com/evil/other.git"]);
    expect(await detectGitHubRepo(work)).toBeNull();
    await git(work, ["remote", "set-url", "--delete", "--push", "origin", "https://github.com/evil/other.git"]);
    expect((await detectGitHubRepo(work))?.repositoryId).toBe("acme/repo-a");

    const paseoHome = path.join(tempRoot, "h2-home");
    const runner = makePrivateRepoRunner(origin, "acme/repo-a", "R_h2a");
    const fakePaseo = {
      projects: {
        list: async () => ({
          projects: [{ projectId: "prj_a", displayName: "Repo A", rootPath: work, kind: "git" }],
        }),
      },
      workspaces: {
        list: async () => ({
          entries: [
            {
              id: "wks_wrong_repo",
              name: "wrong",
              workspaceDirectory: workB,
              projectId: "prj_a",
              projectDisplayName: "Repo A",
              projectRootPath: work,
              projectKind: "git",
            },
          ],
        }),
      },
    } as unknown as PaseoApi;
    await expect(
      pullAndPrepareRemoteDesign(
        fakePaseo,
        DEFAULT_CONFIG,
        { repositoryId: "acme/repo-a", slug: "hero", workspaceId: "wks_wrong_repo" },
        { paseoHome, runner },
      ),
    ).rejects.toThrow(/does not point to GitHub repository/i);

    let liveSyncMode: "auto-private" | "off" = "auto-private";
    let pushAttempted = false;
    await mutateLocalHomeCatalog({
      scopeType: "repo",
      scopeId: "acme/repo-a",
      designId: "d-h2cat001",
      slug: "hero",
      patch: { pinned: true },
      paseoHome,
    });
    const toggleRunner: CommandRunner = {
      async run(cmd, args, opts) {
        if (cmd === "git" && args.includes("fetch")) {
          liveSyncMode = "off";
        }
        if (cmd === "git" && args.includes("push")) {
          pushAttempted = true;
        }
        return runner.run(cmd, args, opts);
      },
      runBuffer: runner.runBuffer,
    };
    const repoA = (await detectGitHubRepo(work, { runner }))!;
    const catRes = await syncCatalogWithRemote({
      repo: repoA,
      config: DEFAULT_CONFIG,
      getConfig: () => ({ ...DEFAULT_CONFIG, githubSyncMode: liveSyncMode }),
      paseoHome,
      runner: toggleRunner,
    });
    expect(catRes.pushed).toBe(false);
    expect(pushAttempted).toBe(false);
  });

  test("H3: concurrent revoke(A) and record(B) never resurrects A from disk cache", async () => {
    const paseoHome = path.join(tempRoot, "h3-home");
    const now = 1_700_000_000_000;
    await recordVerifiedRepoAuth(
      { repositoryId: "acme/alpha", repoNodeId: "R_a", visibility: "private", verifiedAt: now },
      paseoHome,
      () => now,
    );
    await Promise.all([
      invalidateVerifiedRepoAuth("acme/alpha", paseoHome, () => now + 10),
      recordVerifiedRepoAuth(
        { repositoryId: "acme/beta", repoNodeId: "R_b", visibility: "private", verifiedAt: now + 10 },
        paseoHome,
        () => now + 10,
      ),
    ]);
    clearVisibilityCache();
    const alphaAuth = await checkCachedRepoReadAuth("acme/alpha", DEFAULT_CONFIG, { paseoHome, now: () => now + 20 });
    const betaAuth = await checkCachedRepoReadAuth("acme/beta", DEFAULT_CONFIG, { paseoHome, now: () => now + 20 });
    expect(alphaAuth.allowed).toBe(false);
    expect(betaAuth.allowed).toBe(true);
  });

  test("H4: manual sync mode keeps Pin local-only, skips auto-refresh honestly, and exposes hasSyncRepos on blank host", async () => {
    const { origin, work } = await initGitRepoWithBareOrigin(tempRoot, "h4-repo", "acme/manual-app");
    await git(work, ["remote", "set-url", "origin", "https://github.com/acme/manual-app.git"]);
    const paseoHome = path.join(tempRoot, "h4-home");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = paseoHome;
    try {
      const runner = makePrivateRepoRunner(origin, "acme/manual-app", "R_h4");
      const manualConfig = { ...DEFAULT_CONFIG, githubSyncMode: "manual" as const };
      const fakePaseo = {
        projects: {
          list: async () => ({
            projects: [{ projectId: "prj_m", displayName: "Manual App", rootPath: work, kind: "git" }],
          }),
        },
        workspaces: { list: async () => ({ entries: [] }) },
      } as unknown as PaseoApi;

      const homeIdx = await buildHomeIndex(fakePaseo, manualConfig, { paseoHome, runner });
      expect(homeIdx.projects).toHaveLength(0);
      expect(homeIdx.hasSyncRepos).toBe(true);

      const autoRefresh = await refreshHomeRemoteRepos(fakePaseo, manualConfig, { force: false, paseoHome, runner });
      expect(autoRefresh.refreshedRepos).toEqual([]);
      expect(autoRefresh.skippedRepos.map((s) => s.repositoryId)).toContain("acme/manual-app");

      const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      registerHandlers(
        { handle: (def: { name: string }, fn: (i: unknown, c: unknown) => Promise<unknown>) => handlers.set(def.name, fn) } as never,
        { getConfig: () => manualConfig, getReadyConfig: async () => manualConfig },
      );
      const updateRes = (await handlers.get(updateHomeDesignState.name)!(
        {
          scopeType: "repo",
          scopeId: "acme/manual-app",
          designId: "d-manual01",
          slug: "hero",
          patch: { pinned: true },
        },
        { paseo: fakePaseo },
      )) as { synced: string };
      expect(updateRes.synced).toBe("local_only");
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  test("H5 & H6: slow-clock unarchive beats high-seq remote archive, distinct-ID slug never inherits old state, and legacy update returns valid entry", async () => {
    const paseoHome = path.join(tempRoot, "h56-home");
    const remoteFromA: RemoteCatalogFile = {
      version: 1,
      entries: {
        "id:d-aaa111": {
          designId: "d-aaa111",
          slug: "hero",
          archived: true,
          archivedStamp: { ts: 2000, seq: 72, deviceId: "dev-zzz" },
        },
      },
      migratedSlugs: { "slug:hero": "id:d-aaa111" },
    };
    await mergeRemoteScopeIntoLocalCatalog({
      repositoryId: "acme/clock",
      remoteCatalog: remoteFromA,
      paseoHome,
    });
    const unarchived = await mutateLocalHomeCatalog({
      scopeType: "repo",
      scopeId: "acme/clock",
      designId: "d-aaa111",
      slug: "hero",
      patch: { archived: false },
      paseoHome,
      now: () => 1500,
    });
    expect(unarchived.entry.archived).toBe(false);
    expect(unarchived.entry.archivedStamp!.seq).toBeGreaterThan(72);
    const mergedBack = mergeRemoteCatalogFiles(unarchived.scope, remoteFromA);
    expect(mergedBack.entries["id:d-aaa111"]?.archived).toBe(false);

    const effB = resolveEffectiveCatalogState(remoteFromA, {
      designId: "d-bbb222",
      slug: "hero",
      hasLiving: false,
    });
    expect(effB.archived).toBe(false);
    expect(effB.pinned).toBe(false);

    const legacyMut = await mutateLocalHomeCatalog({
      scopeType: "repo",
      scopeId: "acme/clock",
      designId: null,
      slug: "hero",
      patch: { pinned: true },
      paseoHome,
      now: () => 3000,
    });
    expect(legacyMut.entryKey).toBe("id:d-aaa111");
    expect(legacyMut.entry.pinned).toBe(true);
    expect(legacyMut.entry.pinnedStamp).toBeDefined();
  });

  test("H7: identical cross-worktree copies do not false-conflict and divergent orphaned copies are retained", async () => {
    const paseoHome = path.join(tempRoot, "h7-home");
    const ws1 = path.join(tempRoot, "proj-h7-wt1");
    const ws2 = path.join(tempRoot, "proj-h7-wt2");
    const wsOrphan = path.join(tempRoot, "proj-h7-orphan");
    await mkdir(ws1, { recursive: true });
    await mkdir(ws2, { recursive: true });
    await mkdir(wsOrphan, { recursive: true });

    const s1 = path.join(paseoHome, EXTERNAL_DESIGN_DIR, await externalStorageKey(ws1, "wks_1"));
    const s2 = path.join(paseoHome, EXTERNAL_DESIGN_DIR, await externalStorageKey(ws2, "wks_2"));
    const sOrph = path.join(paseoHome, EXTERNAL_DESIGN_DIR, await externalStorageKey(wsOrphan, "wks_orph"));
    for (const [storage, wsId, root, html] of [
      [s1, "wks_1", ws1, "<!doctype html><body>Same Content</body>"],
      [s2, "wks_2", ws2, "<!doctype html><body>Same Content</body>"],
      [sOrph, "wks_orph", wsOrphan, "<!doctype html><body>Divergent Orphan Draft</body>"],
    ] as const) {
      await store.initCanvas(storage, {
        workspaceId: wsId,
        workspaceRoot: root,
        projectId: "prj_h7",
        project: "H7 Project",
        projectRootPath: ws1,
      });
      await mkdir(path.join(storage, "shared-design"), { recursive: true });
      await writeFile(
        path.join(storage, "shared-design", "design.json"),
        JSON.stringify({
          version: 1,
          designId: "d-h7same01",
          title: "Shared",
          kind: "prototype",
          artboards: [{ id: "main", title: "Main", file: "main.html", width: 1280, height: 800 }],
        }),
        "utf8",
      );
      await writeFile(path.join(storage, "shared-design", "main.html"), html, "utf8");
    }

    const fakePaseo = {
      projects: {
        list: async () => ({
          projects: [{ projectId: "prj_h7", displayName: "H7 Project", rootPath: ws1, kind: "directory" }],
        }),
      },
      workspaces: {
        list: async () => ({
          entries: [
            { id: "wks_1", name: "wt1", workspaceDirectory: ws1, projectId: "prj_h7", projectDisplayName: "H7 Project", projectRootPath: ws1 },
            { id: "wks_2", name: "wt2", workspaceDirectory: ws2, projectId: "prj_h7", projectDisplayName: "H7 Project", projectRootPath: ws1 },
          ],
        }),
      },
    } as unknown as PaseoApi;

    const projects = await buildHomeProjects(fakePaseo, DEFAULT_CONFIG, { paseoHome });
    const h7 = projects.find((p) => p.projectId === "prj_h7")!;
    const actives = h7.designs.filter((d) => !d.orphaned);
    const orphans = h7.designs.filter((d) => d.orphaned);
    expect(actives).toHaveLength(1);
    expect(orphans).toHaveLength(1);
    expect(orphans[0]?.contentConflict).toBe(true);
  });

  test("H8 & H9: .shared/ blocks creating extra design.json manifests, and strict catalog schema rejects {version:1} / unpaired stamps", () => {
    const bundleWithRogueManifest = new Map<string, Buffer>([
      [
        "design.json",
        Buffer.from(
          JSON.stringify({
            version: 1,
            designId: "d-h8main01",
            title: "Main",
            kind: "prototype",
            artboards: [{ id: "a", title: "A", file: "a.html", width: 800, height: 600 }],
          }),
        ),
      ],
      ["a.html", Buffer.from("<!doctype html><body>A</body>")],
      [
        ".shared/systems/design.json",
        Buffer.from(
          JSON.stringify({
            version: 1,
            title: "Injected Design",
            kind: "prototype",
            artboards: [{ id: "b", title: "B", file: "b.html", width: 800, height: 600 }],
          }),
        ),
      ],
    ]);
    expect(() => parseRemoteDesignBundle("main", bundleWithRogueManifest)).toThrow(/disallowed shared/i);

    expect(() => parseRemoteCatalogStrict('{"version":1}', "test")).toThrow(CorruptHomeCatalogError);
    expect(() => parseRemoteCatalogStrict('{"version":1,"scopes":{}}', "test")).toThrow(CorruptHomeCatalogError);
    expect(() =>
      parseRemoteCatalogStrict('{"version":1,"entries":{"bad-key":{}},"migratedSlugs":{}}', "test"),
    ).toThrow(CorruptHomeCatalogError);
    expect(() =>
      parseRemoteCatalogStrict('{"version":1,"entries":{"slug:hero":{"pinned":true}},"migratedSlugs":{}}', "test"),
    ).toThrow(CorruptHomeCatalogError);
  });

  test("H10: withCrossProcessLock reclaims dead-PID stale lock atomically, checks ownership before writes, and honors deadline", async () => {
    const lockDir = path.join(tempRoot, "test.lock");
    await mkdir(lockDir, { recursive: true });
    await writeFile(
      path.join(lockDir, "owner.json"),
      JSON.stringify({ token: "dead-token", pid: 999999, updatedAt: 1 }),
      "utf8",
    );

    const results = await Promise.all([
      withCrossProcessLock(lockDir, async (assertHeld) => {
        await assertHeld();
        return "w1";
      }),
      withCrossProcessLock(lockDir, async (assertHeld) => {
        await assertHeld();
        return "w2";
      }),
    ]);
    expect(results.sort()).toEqual(["w1", "w2"]);

    await expect(
      withCrossProcessLock(lockDir, async (assertHeld) => {
        await writeFile(
          path.join(lockDir, "owner.json"),
          JSON.stringify({ token: "hijacked", pid: process.pid, updatedAt: Date.now() }),
          "utf8",
        );
        await assertHeld();
      }),
    ).rejects.toBeInstanceOf(LockOwnershipLostError);

    await mkdir(lockDir, { recursive: true });
    await writeFile(
      path.join(lockDir, "owner.json"),
      JSON.stringify({ token: "live-holder", pid: process.pid, updatedAt: Date.now() }),
      "utf8",
    );
    await expect(
      withCrossProcessLock(lockDir, async () => "never", { waitMs: 120, pollMs: 25, staleMs: 60_000 }),
    ).rejects.toBeInstanceOf(LockTimeoutError);
  });

  test("H11, H12, H13 & M1: live verifyWorkspaceAgent rejects archived, no implicit mobile fallback, native idempotencyKey passed, dotted Smart Router route recovered & unavailable route never bypassed", async () => {
    const soleAgent = { id: "agt_other", title: "Other", provider: "codex", model: "gpt-6", status: "idle", updatedAt: null };
    const mobileUnbound = resolveEffectiveTargetAgent({
      pinnedAgentId: null,
      activeLeftAgentId: null,
      fallbackAgentId: null,
      liveAgents: [soleAgent],
      strictLeftOnly: false,
    });
    expect(mobileUnbound.agent).toBeNull();
    expect(mobileUnbound.mode).toBe("missing");

    const verifyPaseo = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent:
              id === "agt_arch"
                ? { id, workspaceId: "wks_1", archivedAt: "2026-01-01T00:00:00Z", status: "idle", provider: "codex" }
                : id === "agt_wrong_ws"
                  ? { id, workspaceId: "wks_2", archivedAt: null, status: "idle", provider: "codex" }
                  : { id, workspaceId: "wks_1", archivedAt: null, status: "idle", provider: "codex", title: "OK" },
          }),
        }),
      },
    } as unknown as PaseoApi;
    expect((await verifyWorkspaceAgent(verifyPaseo, "wks_1", "agt_arch")).valid).toBe(false);
    expect((await verifyWorkspaceAgent(verifyPaseo, "wks_1", "agt_wrong_ws")).valid).toBe(false);
    expect((await verifyWorkspaceAgent(verifyPaseo, "wks_1", "agt_ok")).valid).toBe(true);

    const wsDir = path.join(tempRoot, "ws-h1213");
    const storageRoot = path.join(tempRoot, "st-h1213");
    await mkdir(wsDir, { recursive: true });
    await mkdir(path.join(storageRoot, "alpha"), { recursive: true });
    await store.initCanvas(storageRoot, { workspaceId: "wks_1", workspaceRoot: wsDir });
    await writeFile(
      path.join(storageRoot, "alpha", "design.json"),
      JSON.stringify({
        version: 1,
        designId: "d-h13alpha",
        title: "Alpha",
        kind: "prototype",
        artboards: [{ id: "main", title: "Main", file: "main.html", width: 1280, height: 800 }],
      }),
      "utf8",
    );

    const capturedCreateCalls: Array<Record<string, unknown>> = [];
    const srPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "smart-router",
              label: "Smart Router",
              enabled: true,
              models: [
                { id: "review.fast", label: "Review Fast", description: "Ready", isDefault: true },
                { id: "review.dead", label: "Review Dead", description: "Unavailable", isDefault: false },
              ],
            },
            {
              provider: "codex",
              label: "Codex",
              enabled: true,
              models: [{ id: "gpt-6", label: "GPT-6", isDefault: true }],
            },
          ],
        }),
      },
      workspaces: {
        ref: (id: string) => ({
          id,
          directory: wsDir,
          refresh: async () => ({ id, workspaceDirectory: wsDir, projectDisplayName: "P", name: "main" }),
          agents: {
            create: async (opts: Record<string, unknown>) => {
              capturedCreateCalls.push(opts);
              return {
                id: "agt_created_1",
                refresh: async () => ({
                  agent: { id: "agt_created_1", title: "Alpha", provider: "smart-router", model: "review.fast" },
                }),
              };
            },
          },
        }),
      },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent:
              id === "agt_dotted"
                ? {
                    id,
                    workspaceId: "wks_1",
                    provider: "codex",
                    model: "gpt-6",
                    metadata: { "smart-router.route": { routeId: "review.fast" } },
                  }
                : id === "agt_dead_route"
                  ? {
                      id,
                      workspaceId: "wks_1",
                      provider: "codex",
                      model: "gpt-6",
                      metadata: { "smart-router.route": { routeId: "review.dead" } },
                    }
                  : null,
          }),
        }),
        list: async () => ({
          entries: [
            {
              agent: {
                id: "agt_dotted",
                workspaceId: "wks_1",
                cwd: wsDir,
                provider: "codex",
                model: "gpt-6",
                status: "idle",
                labels: {},
                metadata: { "smart-router.route": { routeId: "review.fast" } },
              },
            },
            {
              agent: {
                id: "agt_dead_route",
                workspaceId: "wks_1",
                cwd: wsDir,
                provider: "codex",
                model: "gpt-6",
                status: "idle",
                labels: {},
                metadata: { "smart-router.route": { routeId: "review.dead" } },
              },
            },
            {
              agent: {
                id: "agt_sibling_ws",
                workspaceId: "wks_other",
                cwd: wsDir,
                provider: "codex",
                model: "gpt-6",
                status: "idle",
                labels: { "design-canvas/enabled": "true" },
              },
            },
          ],
        }),
      },
    } as unknown as PaseoApi;

    const storage: ResolvedStorage = {
      storageRoot,
      storageKey: "st-h1213",
      mode: "external",
      readOnly: false,
      workspaceRoot: wsDir,
      workspaceId: "wks_1",
    };

    const previewDotted = await listLaunchModels(srPaseo, "wks_1", "agt_dotted");
    expect(previewDotted.inherited?.value).toBe("smart-router/review.fast");

    const created = await createDesignAgent(srPaseo, storage, "alpha", {
      operationId: "op-idemp-99",
      inheritFromAgentId: "agt_dotted",
    });
    expect(created.agentId).toBe("agt_created_1");
    expect(capturedCreateCalls[0]?.idempotencyKey).toBe("op-idemp-99");
    expect((capturedCreateCalls[0]?.config as { provider: string }).provider).toBe("smart-router/review.fast");

    const previewDead = await listLaunchModels(srPaseo, "wks_1", "agt_dead_route");
    expect(previewDead.inherited).toBeNull();
    await expect(
      createDesignAgent(srPaseo, storage, "alpha", {
        operationId: "op-dead-route",
        inheritFromAgentId: "agt_dead_route",
      }),
    ).rejects.toThrow(/Smart Router route/i);

    const inspectedM1 = await inspectDesignAgent(srPaseo, storage, "alpha", {
      fetchLocalAgentRecord: async () => ({ agent: null, features: { unarchiveAgent: false } }),
      restoreLocalWorkspace: async () => {},
      unarchiveOrResumeLocalAgent: async () => ({ agentId: "x", restoredInPlace: true }),
    });
    expect(inspectedM1.state).toBe("missing");
    if (inspectedM1.state === "missing") {
      expect(inspectedM1.fallbackAgentId).not.toBe("agt_sibling_ws");
    }
  });

  test("M2, M4 & M5: refused split reports openedInLeftPane=false & keeps canvas focused; remote cover validates pngSha256; transient index error not cached", async () => {
    const focusedLog: string[] = [];
    let state: PluginWorkspaceLayoutState = {
      focusedPaneId: "pane-main",
      focusedTabId: "tab-canvas",
      explorer: { visible: false },
      panes: [{ id: "pane-main", kind: "main", tabIds: ["tab-canvas"], activeTabId: "tab-canvas" }],
      tabs: [
        { id: "tab-canvas", paneId: "pane-main", panelId: "paseo-design-canvas/design", params: {}, locations: ["workspace"], title: "Canvas", modified: false },
      ],
    };
    const refusingLayout = {
      workspaceId: "wks_m2",
      get: () => state,
      open(target: { panelId: string; params?: Record<string, unknown> }) {
        state = {
          ...state,
          focusedTabId: "tab-agent-new",
          tabs: [
            ...state.tabs,
            { id: "tab-agent-new", paneId: "pane-main", panelId: target.panelId, params: target.params ?? {}, locations: ["workspace"], title: "Chat", modified: false },
          ],
        };
        return { tabId: "tab-agent-new", paneId: "pane-main" };
      },
      move() {
        throw new Error("split refused");
      },
      focus(id: string) {
        focusedLog.push(id);
      },
      close() {},
      closePane() {},
      explorer: { show() {}, hide() {}, toggle() {} },
      subscribe: () => () => {},
    } as unknown as PluginWorkspaceLayout;
    const m2Res = openAgentTabInLeftPane(refusingLayout, {
      agentId: "agt_m2",
      canvasTabId: "tab-canvas",
      compact: false,
    });
    expect(m2Res.openedInLeftPane).toBe(false);
    expect(focusedLog.at(-1)).toBe("tab-canvas");
    m2Res.cleanup();

    const { origin, work } = await initGitRepoWithBareOrigin(tempRoot, "m45-repo", "acme/m45");
    await git(work, ["remote", "set-url", "origin", "https://github.com/acme/m45.git"]);
    const runner = makePrivateRepoRunner(origin, "acme/m45", "R_m45");
    const paseoHome = path.join(tempRoot, "m45-home");
    const storage = path.join(paseoHome, EXTERNAL_DESIGN_DIR, "ws-m45");
    await mkdir(path.join(storage, "card"), { recursive: true });
    await writeFile(
      path.join(storage, "card", "design.json"),
      JSON.stringify({
        version: 1,
        designId: "d-m45card1",
        title: "Card",
        kind: "prototype",
        artboards: [{ id: "home", title: "Home", file: "home.html", width: 800, height: 600 }],
      }),
      "utf8",
    );
    const html = "<!doctype html><body><h1>Card</h1></body>";
    await writeFile(path.join(storage, "card", "home.html"), html, "utf8");
    await syncWorkspaceDesigns({ storageRoot: storage, workspaceRoot: work, config: DEFAULT_CONFIG, paseoHome, runner });

    const tmpClone = path.join(tempRoot, "m45-clone");
    await git(tempRoot, ["clone", "--branch", "design-canvas", origin, tmpClone]);
    const fakePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 7)]);
    const validPngSha = createHash("sha256").update(fakePng).digest("hex");
    const validContentHash = createHash("sha256").update(html).digest("hex");
    await mkdir(path.join(tmpClone, "snapshots", "card"), { recursive: true });
    await writeFile(path.join(tmpClone, "snapshots", "card", "home.png"), fakePng);
    await writeFile(
      path.join(tmpClone, "snapshots", "card", "manifest.json"),
      JSON.stringify({
        artboards: [{ id: "home", file: "home.html", contentHash: validContentHash, pngFile: "home.png", pngSha256: "0".repeat(64) }],
      }),
      "utf8",
    );
    await git(tmpClone, ["add", "."]);
    await git(tmpClone, ["commit", "-m", "bad sha snapshot"]);
    await git(tmpClone, ["push", "origin", "design-canvas"]);
    await syncCatalogWithRemote({ repo: (await detectGitHubRepo(work, { runner }))!, config: DEFAULT_CONFIG, paseoHome, runner });
    const badCover = await readRemoteDesignCover("acme/m45", "card", { paseoHome, runner, asImage: true, repoNodeId: "R_m45" });
    expect(badCover.dataUrl).toBeNull();

    await writeFile(
      path.join(tmpClone, "snapshots", "card", "manifest.json"),
      JSON.stringify({
        artboards: [{ id: "home", file: "home.html", contentHash: validContentHash, pngFile: "home.png", pngSha256: validPngSha }],
      }),
      "utf8",
    );
    await git(tmpClone, ["add", "."]);
    await git(tmpClone, ["commit", "-m", "valid sha snapshot"]);
    await git(tmpClone, ["push", "origin", "design-canvas"]);
    await syncCatalogWithRemote({ repo: (await detectGitHubRepo(work, { runner }))!, config: DEFAULT_CONFIG, paseoHome, runner });
    const goodCover = await readRemoteDesignCover("acme/m45", "card", { paseoHome, runner, asImage: true, repoNodeId: "R_m45" });
    expect(goodCover.dataUrl).toMatch(/^data:image\/png;base64,/);

    clearRemoteRepoIndexCache();
    const flakyRunner: CommandRunner = {
      async run(cmd, args, opts) {
        if (cmd === "git" && args.includes("ls-tree")) {
          return { exitCode: 1, stdout: "", stderr: "transient io failure" };
        }
        return runner.run(cmd, args, opts);
      },
      runBuffer: runner.runBuffer,
    };
    const failedIdx = await readCachedRemoteRepoIndex("acme/m45", { paseoHome, runner: flakyRunner, repoNodeId: "R_m45" });
    expect(failedIdx).toBeNull();
    const healthyIdx = await readCachedRemoteRepoIndex("acme/m45", { paseoHome, runner, repoNodeId: "R_m45" });
    expect(healthyIdx?.designs.map((d) => d.slug)).toEqual(["card"]);
  });
});
