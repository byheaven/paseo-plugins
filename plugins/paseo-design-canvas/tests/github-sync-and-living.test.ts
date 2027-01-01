import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Window } from "happy-dom";
import en from "../client/locales/en.json";
import { type CanvasApi, mountCanvas, type Translate } from "../client/web/canvas";
import {
  COMMENTS_FILE,
  type LivingDesign,
  type Manifest,
  MANIFEST_FILE,
  manifestSchema,
  safeWatchPathSchema,
} from "../shared/design";
import {
  DEFAULT_DESIGN_CANVAS_CONFIG,
  type DesignCanvasConfig,
  parseDesignCanvasConfig,
} from "../shared/settings";
import { TWEAKS_CSS, TWEAKS_FILE } from "../shared/tweaks";
import { applyLivingCandidate, getSyncStatus } from "../shared/rpc";
import { registerHandlers } from "../server/handlers";
import { listKeptVersions, readKeptVersion } from "../server/history";
import {
  checkRepoPublishPolicy,
  clearVisibilityCache,
  type CommandOptions,
  type CommandResult,
  type CommandRunner,
  defaultCommandRunner,
  detectActivePullRequest,
  parseGitHubRemoteUrl,
  stripRemoteUrlCredentials,
} from "../server/github-guard";
import {
  classifyThreeWay,
  deleteRemoteDesignBundle,
  DESIGN_CANVAS_BRANCH,
  fetchDesignBranch,
  listRemoteDesignSlugs,
  readRemoteDesignBundle,
  resolveDesignConflict,
  scheduleAutoSync,
  syncWorkspaceDesigns,
} from "../server/github-sync";
import {
  CANDIDATE_READY_MARKER,
  checkLivingDesigns,
  evaluateAutoInstallSafety,
  inspectLivingForWorktree,
  installLivingCandidate,
  matchWatchPaths,
  resolveCandidateDir,
  startLivingRefresh,
} from "../server/living";
import {
  classifyPublicRenderError,
  MAX_PR_CARD_CHARS,
  PR_CARD_SENTINEL,
  publishPrDecisionCard,
  upsertDesignSectionInCard,
} from "../server/pr-card";
import * as store from "../server/store";
import {
  captureDesignSnapshot,
  installBundleAtomically,
  SharedDependencyConflictError,
  TargetDirectoryCollisionError,
} from "../server/sync-bundle";

let tempRoot = "";

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-dc-pr2-"));
  clearVisibilityCache();
});

afterEach(async () => {
  clearVisibilityCache();
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
});

async function runGit(cwd: string, args: string[]): Promise<string> {
  const res = await defaultCommandRunner.run("git", ["-C", cwd, ...args]);
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${res.stderr}`);
  }
  return res.stdout.trim();
}

/** Creates a real bare origin repo + two independent cloned business worktrees with an initial commit on main. */
async function setupBareGitAndWorktrees(): Promise<{
  bareOrigin: string;
  worktreeA: string;
  worktreeB: string;
  initialCommit: string;
}> {
  const bareOrigin = path.join(tempRoot, "origin.git");
  const worktreeA = path.join(tempRoot, "repo-a");
  const worktreeB = path.join(tempRoot, "repo-b");
  await mkdir(bareOrigin, { recursive: true });
  await defaultCommandRunner.run("git", ["init", "--bare", "-b", "main", bareOrigin]);

  await defaultCommandRunner.run("git", ["clone", bareOrigin, worktreeA]);
  await runGit(worktreeA, ["config", "user.name", "Test Author"]);
  await runGit(worktreeA, ["config", "user.email", "test-a@localhost"]);
  await mkdir(path.join(worktreeA, "src", "ui"), { recursive: true });
  await writeFile(path.join(worktreeA, "src", "ui", "Button.tsx"), "export const Button = () => 'v1';\n", "utf8");
  await writeFile(path.join(worktreeA, "README.md"), "# Demo\n", "utf8");
  await runGit(worktreeA, ["add", "."]);
  await runGit(worktreeA, ["commit", "-m", "initial commit"]);
  await runGit(worktreeA, ["push", "-u", "origin", "main"]);
  const initialCommit = await runGit(worktreeA, ["rev-parse", "HEAD"]);

  await defaultCommandRunner.run("git", ["clone", bareOrigin, worktreeB]);
  await runGit(worktreeB, ["config", "user.name", "Test Author B"]);
  await runGit(worktreeB, ["config", "user.email", "test-b@localhost"]);

  return { bareOrigin, worktreeA, worktreeB, initialCommit };
}

/** Creates a realistic design on disk under `<storageRoot>/<slug>/`. */
async function createSampleDesign(
  storageRoot: string,
  slug: string,
  opts?: {
    title?: string;
    htmlBody?: string;
    sharedCss?: string;
    living?: LivingDesign;
    extraManifestField?: Record<string, unknown>;
  },
): Promise<string> {
  await store.initCanvas(storageRoot);
  const dir = path.join(storageRoot, slug);
  await mkdir(dir, { recursive: true });
  if (opts?.sharedCss) {
    const sysDir = path.join(storageRoot, "systems");
    await mkdir(sysDir, { recursive: true });
    await writeFile(path.join(sysDir, "brand.css"), opts.sharedCss, "utf8");
  }
  const manifest: Record<string, unknown> = {
    version: 1,
    designId: store.generateDesignId(),
    title: opts?.title ?? `Design ${slug}`,
    kind: "prototype",
    artboards: [{ id: "desktop", title: "Desktop", file: "desktop.html", width: 1280, height: 800 }],
    ...(opts?.living ? { living: opts.living } : {}),
    ...(opts?.extraManifestField ?? {}),
  };
  await writeFile(path.join(dir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const linkShared = opts?.sharedCss ? '<link rel="stylesheet" href="../systems/brand.css">' : "";
  await writeFile(
    path.join(dir, "desktop.html"),
    `<!doctype html><html><head>${linkShared}</head><body><main data-dc-id="hero">${opts?.htmlBody ?? "Hello v1"}</main></body></html>\n`,
    "utf8",
  );
  if (opts?.living) {
    await store.recordLivingAuth(storageRoot, slug, {
      authorized: true,
      repositoryId: null,
      repoNodeId: null,
      designId: manifest.designId as string,
      livingConfigHash: store.computeLivingConfigHash(opts.living),
      authorizedAt: Date.now(),
      source: "local_tool",
    });
  }
  return dir;
}

/** Creates a hybrid CommandRunner that runs REAL `git` commands and stubs ONLY `gh` API calls. */
function makeHybridRunner(
  ghHandler: (args: readonly string[], options?: CommandOptions) => CommandResult | Promise<CommandResult>,
): CommandRunner {
  return {
    async run(cmd, args, options) {
      if (cmd === "gh") return ghHandler(args, options);
      return defaultCommandRunner.run(cmd, args, options);
    },
    async runBuffer(cmd, args, options) {
      if (cmd === "gh") {
        const res = await ghHandler(args, options);
        return { stdout: Buffer.from(res.stdout, "utf8"), stderr: res.stderr, exitCode: res.exitCode };
      }
      return defaultCommandRunner.runBuffer(cmd, args, options);
    },
  };
}

const PRIVATE_GH_RUNNER = makeHybridRunner((args) => {
  if (args[0] === "repo" && args[1] === "view") {
    return {
      stdout: JSON.stringify({
        id: "R_kgDOprivate1",
        visibility: "PRIVATE",
        isPrivate: true,
        nameWithOwner: "acme/private-app",
        defaultBranchRef: { name: "main" },
      }),
      stderr: "",
      exitCode: 0,
    };
  }
  return { stdout: "", stderr: `unexpected gh call: ${args.join(" ")}`, exitCode: 1 };
});

test("opening a workspace schedules a sync once and rechecks policy before reading local designs", async () => {
  const policy = Promise.withResolvers<void>();
  let starts = 0;
  const input = {
    storageRoot: tempRoot,
    workspaceRoot: tempRoot,
    async getReadyConfig() {
      starts++;
      return parseDesignCanvasConfig({ githubSyncMode: "auto-private" });
    },
    getConfig() {
      policy.resolve();
      return parseDesignCanvasConfig({ githubSyncMode: "off" });
    },
    reason: "open" as const,
  };
  jest.useFakeTimers({ now: 100_000 });
  try {
    scheduleAutoSync(input);
    await jest.advanceTimersByTimeAsync(1_199);
    scheduleAutoSync(input);
    expect(starts).toBe(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(starts).toBe(1);
    await policy.promise;
    await jest.advanceTimersByTimeAsync(1_200);
    expect(starts).toBe(1);
  } finally {
    jest.useRealTimers();
  }
});

test("a second edit resets auto-sync, which rechecks the current policy at the deadline", async () => {
  const reads: number[] = [];
  const input = {
    storageRoot: tempRoot,
    workspaceRoot: tempRoot,
    getConfig() {
      reads.push(Date.now());
      return parseDesignCanvasConfig({ githubSyncMode: "off" });
    },
    reason: "mutation" as const,
  };
  jest.useFakeTimers({ now: 100_000 });
  try {
    scheduleAutoSync(input);
    await jest.advanceTimersByTimeAsync(5_999);
    scheduleAutoSync(input);
    await jest.advanceTimersByTimeAsync(5_999);
    expect(reads).toEqual([]);
    await jest.advanceTimersByTimeAsync(1);
    expect(reads).toEqual([111_999]);
  } finally {
    jest.useRealTimers();
  }
});

describe("Portable bundle, manifest compatibility, and snapshot atomicity", () => {
  test("manifestSchema preserves unknown fields and supports designId + living metadata", () => {
    const raw = {
      version: 1,
      designId: "d-abcdef123456",
      title: "Checkout",
      kind: "prototype",
      artboards: [{ id: "main", title: "Main", file: "main.html", width: 390 }],
      living: { watchPaths: ["src/ui/**", "README.md"], reflectedCommit: null },
      futureExtension: { nested: true },
    };
    const parsed = manifestSchema.parse(raw) as Manifest & { futureExtension?: { nested: boolean } };
    expect(parsed.designId).toBe("d-abcdef123456");
    expect(parsed.living?.watchPaths).toEqual(["src/ui/**", "README.md"]);
    expect(parsed.living?.reflectedCommit).toBeNull();
    expect(parsed.futureExtension).toEqual({ nested: true });
  });

  test("captures cross-design systems/ dependencies, refuses outbound symlinks, and installs atomically", async () => {
    const storageA = path.join(tempRoot, "storage-a");
    const storageB = path.join(tempRoot, "storage-b");
    await createSampleDesign(storageA, "snapshots", {
      title: "Snapshots Slug Safety",
      htmlBody: "Brand V1",
      sharedCss: ":root { --brand: #ff6600; }",
    });

    const snap = await captureDesignSnapshot(storageA, "snapshots");
    expect(snap.files.has("design.json")).toBe(true);
    expect(snap.files.has(".shared/systems/brand.css")).toBe(true);
    expect(snap.artboards[0]?.inlinedHtml).toContain("--brand: #ff6600");

    // Restoring onto fresh machine B restores both the design AND systems/brand.css
    const installed = await installBundleAtomically(storageB, "snapshots", snap.files);
    expect(installed.contentDigest).toBe(snap.contentDigest);
    expect(await readFile(path.join(storageB, "systems", "brand.css"), "utf8")).toContain("#ff6600");

    // Refuses outbound symlink inside design directory
    const secretFile = path.join(tempRoot, "host-secret.txt");
    await writeFile(secretFile, "SECRET", "utf8");
    await symlink(secretFile, path.join(storageA, "snapshots", "leak.txt"));
    await expect(captureDesignSnapshot(storageA, "snapshots")).rejects.toThrow(/symlink/i);
  });
});

describe("Fail-closed public repo safety guard and fork PR protection", () => {
  test("parses GitHub HTTPS/SSH remotes and rejects non-GitHub hosts", () => {
    expect(parseGitHubRemoteUrl("git@github.com:Acme/App.git")).toEqual({
      owner: "Acme",
      repo: "App",
      repositoryId: "acme/app",
      nameWithOwner: "Acme/App",
    });
    expect(parseGitHubRemoteUrl("https://github.com/acme/app")).toEqual({
      owner: "acme",
      repo: "app",
      repositoryId: "acme/app",
      nameWithOwner: "acme/app",
    });
    expect(parseGitHubRemoteUrl("https://gitlab.com/acme/app.git")).toBeNull();
    expect(parseGitHubRemoteUrl("https://github.com/acme/app/extra")).toBeNull();
  });

  test("blocks public repos by default, allows allowlisted public repos, and fails closed when visibility is unknown", async () => {
    const repo = {
      repoRoot: tempRoot,
      remoteUrl: "https://github.com/acme/public-lib.git",
      owner: "acme",
      repo: "public-lib",
      repositoryId: "acme/public-lib",
      nameWithOwner: "acme/public-lib",
      defaultBranch: "main",
    };

    const publicRunner = makeHybridRunner(() => ({
      stdout: JSON.stringify({
        id: "R_kgDOpublic1",
        nameWithOwner: "acme/public-lib",
        visibility: "PUBLIC",
        isPrivate: false,
        defaultBranchRef: { name: "main" },
      }),
      stderr: "",
      exitCode: 0,
    }));

    const blocked = await checkRepoPublishPolicy(repo, DEFAULT_DESIGN_CANVAS_CONFIG, {
      runner: publicRunner,
      refreshVisibility: true,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.policy).toBe("blocked_public");

    const allowConfig: DesignCanvasConfig = {
      ...DEFAULT_DESIGN_CANVAS_CONFIG,
      allowedPublicRepos: ["Acme/Public-Lib"],
    };
    const allowed = await checkRepoPublishPolicy(repo, allowConfig, {
      runner: publicRunner,
      refreshVisibility: false,
    });
    expect(allowed.allowed).toBe(true);
    expect(allowed.policy).toBe("allowed_public");

    const offlineRunner = makeHybridRunner(() => ({
      stdout: "",
      stderr: "error connecting to api.github.com",
      exitCode: 1,
    }));
    const unknown = await checkRepoPublishPolicy(repo, DEFAULT_DESIGN_CANVAS_CONFIG, {
      runner: offlineRunner,
      refreshVisibility: true,
    });
    expect(unknown.allowed).toBe(false);
    expect(unknown.policy).toBe("blocked_unknown");
  });

  test("rejects cross-repository fork PRs explicitly and uses valid gh pr list --head for branch lookup", async () => {
    const { worktreeA } = await setupBareGitAndWorktrees();
    const repo = {
      repoRoot: worktreeA,
      remoteUrl: "https://github.com/acme/private-app.git",
      owner: "acme",
      repo: "private-app",
      repositoryId: "acme/private-app",
      nameWithOwner: "acme/private-app",
      defaultBranch: "main",
    };
    const seenArgs: string[][] = [];
    const forkRunner = makeHybridRunner((args) => {
      seenArgs.push([...args]);
      if (args[0] === "pr" && args[1] === "list") {
        return {
          stdout: JSON.stringify([
            {
              number: 77,
              url: "https://github.com/acme/private-app/pull/77",
              state: "OPEN",
              headRefName: "main",
              baseRefName: "main",
              isCrossRepository: true,
            },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: "unexpected gh call", exitCode: 1 };
    });
    await expect(detectActivePullRequest(worktreeA, repo, { runner: forkRunner })).rejects.toThrow(
      /cross-repository fork PR/i,
    );
    expect(seenArgs[0]).toContain("list");
    expect(seenArgs[0]).toContain("--head");
    expect(seenArgs[0]).toContain("main");
  });
});

describe("3-way digest sync on real bare Git orphan branch (zero working-tree mutation)", () => {
  test("classifyThreeWay covers every B/L/R transition safely without silent overwrite", () => {
    expect(classifyThreeWay("a", "a", "a")).toBe("noop");
    expect(classifyThreeWay("a", "b", "a")).toBe("push_local");
    expect(classifyThreeWay("a", "a", "b")).toBe("pull_remote");
    expect(classifyThreeWay("a", "b", "b")).toBe("baseline_aligned");
    expect(classifyThreeWay("a", "b", "c")).toBe("conflict");
    expect(classifyThreeWay(null, "b", "c")).toBe("conflict");
    expect(classifyThreeWay("a", null, "a")).toBe("local_missing_remote_exists");
    expect(classifyThreeWay(null, null, "a")).toBe("pull_remote");
  });

  test("a design with video never leaves this computer, not even its poster", async () => {
    const { bareOrigin, worktreeA } = await setupBareGitAndWorktrees();
    const storageRoot = path.join(tempRoot, "storage-video");
    await createSampleDesign(storageRoot, "checkout", { title: "Checkout", htmlBody: "Checkout" });
    await createSampleDesign(storageRoot, "films", { title: "Films", htmlBody: "Poster" });
    const { manifest } = await store.readManifest(storageRoot, "films");
    const video = {
      sourceId: `v-${"a".repeat(32)}`,
      fileName: "teaser.mp4",
      duration: 12,
      width: 1920,
      height: 1080,
      fps: 30,
      bytes: 1000,
    };
    await store.writeManifest(storageRoot, "films", {
      ...manifest!,
      version: 2,
      artboards: manifest!.artboards.map((artboard) => ({ ...artboard, video })),
    });
    const remoteOverride = { remoteUrl: bareOrigin, nameWithOwner: "acme/private-app", defaultBranch: "main" };
    const input = {
      storageRoot,
      workspaceRoot: worktreeA,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseoHome: path.join(tempRoot, "paseo-home-video"),
      runner: PRIVATE_GH_RUNNER,
      remoteOverride,
    };

    const { results } = await syncWorkspaceDesigns(input);

    expect(results.map(({ slug, action }) => `${slug}:${action}`).sort()).toEqual(["checkout:pushed", "films:noop"]);
    const pushed = await runGit(bareOrigin, ["ls-tree", "-r", "--name-only", DESIGN_CANVAS_BRANCH]);
    expect(pushed).toContain("designs/checkout/");
    expect(pushed).not.toContain("films");
  });

  test("Worktree A & B coexist independently, fresh machine restores both, the newest edit wins and the other is kept, and local trash leaves remote intact", async () => {
    const { bareOrigin, worktreeA, worktreeB, initialCommit } = await setupBareGitAndWorktrees();
    const paseoHomeA = path.join(tempRoot, "paseo-home-a");
    const paseoHomeB = path.join(tempRoot, "paseo-home-b");
    const paseoHomeC = path.join(tempRoot, "paseo-home-c");
    const storageA = path.join(tempRoot, "storage-a");
    const storageB = path.join(tempRoot, "storage-b");
    const storageC = path.join(tempRoot, "storage-c");
    const remoteOverride = { remoteUrl: bareOrigin, nameWithOwner: "acme/private-app", defaultBranch: "main" };

    // Worktree A creates `checkout` with shared systems/brand.css and pushes
    await createSampleDesign(storageA, "checkout", {
      title: "Checkout Flow",
      htmlBody: "Checkout v1",
      sharedCss: ":root { --accent: #2563eb; }",
    });
    const syncA1 = await syncWorkspaceDesigns({
      storageRoot: storageA,
      workspaceRoot: worktreeA,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseoHome: paseoHomeA,
      runner: PRIVATE_GH_RUNNER,
      remoteOverride,
    });
    expect(syncA1.results).toEqual([
      expect.objectContaining({ slug: "checkout", action: "pushed" }),
    ]);

    // Worktree B creates `pricing` ONLY (without pulling checkout) and pushes
    await createSampleDesign(storageB, "pricing", {
      title: "Pricing Page",
      htmlBody: "Pricing v1",
    });
    const syncB1 = await syncWorkspaceDesigns({
      storageRoot: storageB,
      workspaceRoot: worktreeB,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      allowPullNew: false,
      paseoHome: paseoHomeB,
      runner: PRIVATE_GH_RUNNER,
      remoteOverride,
    });
    expect(syncB1.results).toEqual([
      expect.objectContaining({ slug: "pricing", action: "pushed" }),
    ]);

    // Verify business repos A and B stayed 100% untouched (zero working-tree / index / HEAD / branch mutation!)
    expect(await runGit(worktreeA, ["status", "--porcelain"])).toBe("");
    expect(await runGit(worktreeA, ["rev-parse", "HEAD"])).toBe(initialCommit);
    expect(await runGit(worktreeA, ["branch", "--list", DESIGN_CANVAS_BRANCH])).toBe("");
    expect(await runGit(worktreeB, ["status", "--porcelain"])).toBe("");
    expect(await runGit(worktreeB, ["rev-parse", "HEAD"])).toBe(initialCommit);

    // Fresh Machine C syncs and recovers BOTH `checkout` (including systems/brand.css!) AND `pricing`
    const syncC = await syncWorkspaceDesigns({
      storageRoot: storageC,
      workspaceRoot: worktreeA,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      allowPullNew: true,
      paseoHome: paseoHomeC,
      runner: PRIVATE_GH_RUNNER,
      remoteOverride,
    });
    expect(syncC.results.map((r) => `${r.slug}:${r.action}`).sort()).toEqual([
      "checkout:pulled",
      "pricing:pulled",
    ]);
    expect(await readFile(path.join(storageC, "systems", "brand.css"), "utf8")).toContain("#2563eb");

    // Divergent offline edit: Machine A and Machine C both edit `checkout` independently
    await writeFile(
      path.join(storageC, "checkout", "desktop.html"),
      '<!doctype html><html><head><link rel="stylesheet" href="../systems/brand.css"></head><body><main data-dc-id="hero">Machine C Edit</main></body></html>\n',
      "utf8",
    );
    const pushC = await syncWorkspaceDesigns({
      storageRoot: storageC,
      workspaceRoot: worktreeA,
      slug: "checkout",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseoHome: paseoHomeC,
      runner: PRIVATE_GH_RUNNER,
      remoteOverride,
    });
    expect(pushC.results[0]?.action).toBe("pushed");

    await writeFile(
      path.join(storageA, "checkout", "desktop.html"),
      '<!doctype html><html><head><link rel="stylesheet" href="../systems/brand.css"></head><body><main data-dc-id="hero">Machine A Offline Edit</main></body></html>\n',
      "utf8",
    );
    const newestWins = await syncWorkspaceDesigns({
      storageRoot: storageA,
      workspaceRoot: worktreeA,
      slug: "checkout",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseoHome: paseoHomeA,
      runner: PRIVATE_GH_RUNNER,
      remoteOverride,
    });
    expect(newestWins.results[0]?.action).toBe("pushed");
    expect(await readFile(path.join(storageA, "checkout", "desktop.html"), "utf8")).toContain("Machine A Offline Edit");

    // Machine C's earlier edit is replaced, and stays recoverable
    const kept = await listKeptVersions(storageA, "checkout");
    expect(kept).toHaveLength(1);
    const replaced = await readKeptVersion(storageA, "checkout", kept[0]!.id);
    expect([...replaced.values()].join("\n")).toContain("Machine C Edit");

    // Machine C pulls cleanly now (L == B_C, R != B_C) and receives Machine A's resolved version
    const pullC = await syncWorkspaceDesigns({
      storageRoot: storageC,
      workspaceRoot: worktreeA,
      slug: "checkout",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseoHome: paseoHomeC,
      runner: PRIVATE_GH_RUNNER,
      remoteOverride,
    });
    expect(pullC.results[0]?.action).toBe("pulled");
    expect(await readFile(path.join(storageC, "checkout", "desktop.html"), "utf8")).toContain("Machine A Offline Edit");

    // Local trash NEVER auto-deletes remote copy!
    await store.trashDesign(storageA, "checkout", Date.now());
    const afterTrashSync = await syncWorkspaceDesigns({
      storageRoot: storageA,
      workspaceRoot: worktreeA,
      slug: "checkout",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseoHome: paseoHomeA,
      runner: PRIVATE_GH_RUNNER,
      remoteOverride,
    });
    expect(afterTrashSync.results[0]?.action).toBe("local_missing_remote_exists");

    // Confirm remote STILL has both `checkout` and `pricing`
    const { findExistingBareSyncRepo } = await import("../server/github-sync");
    const bareDirA = await findExistingBareSyncRepo("acme/private-app", paseoHomeA);
    expect(bareDirA).toBeTruthy();
    const bareFetch = await fetchDesignBranch(bareDirA!);
    expect(bareFetch.commit).toBeTruthy();
    const slugsBeforeDelete = await listRemoteDesignSlugs(bareDirA!, bareFetch.commit!);
    expect(slugsBeforeDelete).toEqual(["checkout", "pricing"]);

    // Explicit remote delete removes ONLY `checkout` and keeps `pricing`
    const delRes = await deleteRemoteDesignBundle({
      storageRoot: storageA,
      workspaceRoot: worktreeA,
      slug: "checkout",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseoHome: paseoHomeA,
      runner: PRIVATE_GH_RUNNER,
      remoteOverride,
    });
    expect(delRes.deleted).toBe(true);
    expect(await listRemoteDesignSlugs(bareDirA!, delRes.commit!)).toEqual(["pricing"]);
    expect(await readRemoteDesignBundle(bareDirA!, delRes.commit!, "checkout")).toBeNull();
  }, 10_000);
});

describe("Single PR Decision Card, immutable atomic snapshots, PNG reuse, and pagination", () => {
  test("publishes two designs into ONE comment, reuses unchanged PNGs, preserves decision trail, and discovers paginated comments", async () => {
    const { bareOrigin, worktreeA } = await setupBareGitAndWorktrees();
    const storage = path.join(tempRoot, "storage-pr");
    const paseoHome = path.join(tempRoot, "paseo-home-pr");
    const remoteOverride = { remoteUrl: bareOrigin, nameWithOwner: "acme/private-app", defaultBranch: "main" };

    await createSampleDesign(storage, "checkout", { title: "Checkout", htmlBody: "Checkout Screen" });
    await createSampleDesign(storage, "pricing", { title: "Pricing", htmlBody: "Pricing Screen" });

    // Add 2 comments on checkout and resolve #1 with a decision note
    const c1 = await store.addComment(
      storage,
      "checkout",
      "Increase primary button contrast",
      {
        artboardId: "desktop",
        dcId: "hero",
        path: "main",
        tag: "main",
        text: "Checkout Screen",
        html: "<main>Checkout Screen</main>",
        rect: { x: 0, y: 0, width: 100, height: 40 },
      },
      1000,
    );
    await store.addComment(
      storage,
      "checkout",
      "Check spacing on tablet",
      {
        artboardId: "desktop",
        dcId: "hero",
        path: "main",
        tag: "main",
        text: "Checkout Screen",
        html: "<main>Checkout Screen</main>",
        rect: { x: 0, y: 0, width: 100, height: 40 },
      },
      1001,
    );
    await store.resolveComments(storage, "checkout", [{ comment: c1.number, note: "Switched button fill to #1d4ed8 (7.2:1 contrast)" }], 1002);

    // In-memory fake GitHub PR comments store
    const commentsStore: Array<{ id: number; body: string; html_url: string }> = [
      { id: 10, body: "Unrelated reviewer comment on page 1", html_url: "https://github.com/acme/private-app/pull/42#issuecomment-10" },
    ];
    let nextCommentId = 100;
    let createCalls = 0;
    let patchCalls = 0;

    const prRunner = makeHybridRunner((args, options) => {
      if (args[0] === "repo" && args[1] === "view") {
        return {
          stdout: JSON.stringify({
            id: "R_kgDOprivate1",
            nameWithOwner: "acme/private-app",
            visibility: "PRIVATE",
            isPrivate: true,
            defaultBranchRef: { name: "main" },
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "pr" && args[1] === "list") {
        return {
          stdout: JSON.stringify([
            {
              number: 42,
              url: "https://github.com/acme/private-app/pull/42",
              state: "OPEN",
              headRefName: "main",
              baseRefName: "main",
              isCrossRepository: false,
            },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "api") {
        if (args.includes("--paginate")) {
          const page1 = commentsStore.slice(0, 1);
          const page2 = commentsStore.slice(1);
          return { stdout: JSON.stringify([page1, page2]), stderr: "", exitCode: 0 };
        }
        const methodIdx = args.indexOf("-X");
        const method = methodIdx >= 0 ? args[methodIdx + 1] : "GET";
        let body = "";
        if (args.includes("--input") && options?.stdin) {
          const parsedInput = JSON.parse(String(options.stdin)) as { body?: string };
          body = parsedInput.body ?? "";
        }
        if (method === "POST") {
          createCalls++;
          const created = {
            id: nextCommentId++,
            body,
            html_url: `https://github.com/acme/private-app/pull/42#issuecomment-${nextCommentId - 1}`,
          };
          commentsStore.push(created);
          return { stdout: JSON.stringify(created), stderr: "", exitCode: 0 };
        }
        if (method === "PATCH") {
          patchCalls++;
          const endpoint = args.find((a) => a.includes("issues/comments/")) ?? "";
          const id = Number(endpoint.split("/").pop());
          const found = commentsStore.find((c) => c.id === id);
          if (!found) return { stdout: "", stderr: "404 Not Found", exitCode: 1 };
          found.body = body;
          return { stdout: JSON.stringify(found), stderr: "", exitCode: 0 };
        }
        const endpoint = args[1] ?? "";
        if (endpoint.includes("issues/comments/")) {
          const id = Number(endpoint.split("/").pop());
          const found = commentsStore.find((c) => c.id === id);
          if (!found) return { stdout: "", stderr: "404 Not Found", exitCode: 1 };
          return { stdout: JSON.stringify(found), stderr: "", exitCode: 0 };
        }
      }
      return { stdout: "", stderr: `unhandled gh ${args.join(" ")}`, exitCode: 1 };
    });

    let renderCalls = 0;
    const fakeRenderPng = async () => {
      renderCalls++;
      return { png: Buffer.from("89504e470d0a1a0aFAKEPNGDATA", "hex"), width: 1280, height: 800, scale: 1 as const };
    };

    // 1) Publish `checkout` -> creates 1 comment, renders 1 PNG
    const pub1 = await publishPrDecisionCard({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      slug: "checkout",
      paseoHome,
      runner: prRunner,
      renderPng: fakeRenderPng,
      remoteOverride,
    });
    expect(pub1.renderedArtboards).toBe(1);
    expect(pub1.reusedArtboards).toBe(0);
    expect(createCalls).toBe(1);
    expect(patchCalls).toBe(0);
    expect(commentsStore).toHaveLength(2);
    expect(commentsStore[1]!.body).toContain(PR_CARD_SENTINEL);
    expect(commentsStore[1]!.body).toContain(`/blob/${pub1.commit}/snapshots/checkout/desktop.png?raw=true`);
    expect(commentsStore[1]!.body).toContain("Switched button fill to #1d4ed8");
    expect(commentsStore[1]!.body).toContain(c1.id);

    // 2) Publish `pricing` on the SAME PR -> patches the SAME comment, preserving `checkout`!
    const pub2 = await publishPrDecisionCard({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      slug: "pricing",
      paseoHome,
      runner: prRunner,
      renderPng: fakeRenderPng,
      remoteOverride,
    });
    expect(pub2.commentId).toBe(pub1.commentId);
    expect(createCalls).toBe(1);
    expect(patchCalls).toBe(1);
    expect(commentsStore).toHaveLength(2);
    expect(commentsStore[1]!.body).toContain("<!-- dc-design:checkout:start -->");
    expect(commentsStore[1]!.body).toContain("<!-- dc-design:pricing:start -->");

    // 3) Re-publish `checkout` unchanged -> REUSES PNG (renderCalls stays 2, reusedArtboards === 1)!
    // Also wipe cached `prCards` in canvas.json first to prove paginated fallback finds the existing comment on page 2!
    await store.updateCanvasMetadata(storage, (c) => ({ ...c, prCards: {} }));
    const pub3 = await publishPrDecisionCard({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      slug: "checkout",
      paseoHome,
      runner: prRunner,
      renderPng: fakeRenderPng,
      remoteOverride,
    });
    expect(pub3.commentId).toBe(pub1.commentId);
    expect(createCalls).toBe(1);
    expect(patchCalls).toBe(2);
    expect(pub3.renderedArtboards).toBe(0);
    expect(pub3.reusedArtboards).toBe(1);
    expect(pub3.renderDegraded).toBe(false);
    expect(renderCalls).toBe(2);

    // Pure section upsert test: preserves sibling sections cleanly
    const merged = upsertDesignSectionInCard(commentsStore[1]!.body, "checkout", "<!-- dc-design:checkout:start -->\nUPDATED\n<!-- dc-design:checkout:end -->");
    expect(merged).toContain("UPDATED");
    expect(merged).toContain("<!-- dc-design:pricing:start -->");

    // 4) Modify checkout HTML and fail Chrome PNG render -> MUST emit explicit warning and NEVER carry over stale PNG!
    await writeFile(
      path.join(storage, "checkout", "desktop.html"),
      '<!doctype html><html><head></head><body><main data-dc-id="hero">Checkout V2 Render Fail</main></body></html>\n',
      "utf8",
    );
    const pubFailPng = await publishPrDecisionCard({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      slug: "checkout",
      paseoHome,
      runner: prRunner,
      renderPng: async () => {
        throw new Error("PNG export requires Google Chrome or Chromium at /private/tmp/secret-path");
      },
      remoteOverride,
    });
    expect(pubFailPng.renderedArtboards).toBe(0);
    expect(pubFailPng.renderDegraded).toBe(true);
    expect(pubFailPng.renderErrors[0]?.category).toBe("unavailable");
    expect(JSON.stringify(pubFailPng.renderErrors)).not.toContain("secret-path");
    expect(pubFailPng.reusedArtboards).toBe(0);
    // Warning uses safe public category without leaking host paths!
    expect(pubFailPng.warnings.some((w) => w.includes("Chrome unavailable on host"))).toBe(true);
    expect(pubFailPng.warnings.join(" ")).not.toContain("/private/tmp/secret-path");
    expect(commentsStore[1]!.body).not.toContain(`/blob/${pubFailPng.commit}/snapshots/checkout/desktop.png?raw=true`);
    expect(commentsStore[1]!.body).not.toContain("/private/tmp/secret-path");
    expect(commentsStore[1]!.body).toContain("Preview PNGs were not rendered");
  });
});

describe("Living Design dual-trigger and completion-time overwrite protection", () => {
  test("matchWatchPaths matches exact files, directories, and globs deterministically", () => {
    const files = ["src/ui/Button.tsx", "src/ui/nested/Card.tsx", "src/api/auth.ts", "README.md"];
    expect(matchWatchPaths(files, ["src/ui/"])).toEqual(["src/ui/Button.tsx", "src/ui/nested/Card.tsx"]);
    expect(matchWatchPaths(files, ["src/ui/*.tsx"])).toEqual(["src/ui/Button.tsx"]);
    expect(matchWatchPaths(files, ["src/**/*.tsx", "README.md"])).toEqual([
      "README.md",
      "src/ui/Button.tsx",
      "src/ui/nested/Card.tsx",
    ]);
  });

  test("Trigger A reports unknown when reflectedCommit is null, fresh when matching HEAD, and stale on committed or dirty changes", async () => {
    const { worktreeA, initialCommit } = await setupBareGitAndWorktrees();

    const unknownReport = await inspectLivingForWorktree(worktreeA, "checkout", {
      watchPaths: ["src/ui/**"],
      reflectedCommit: null,
    });
    expect(unknownReport.status).toBe("unknown");

    const freshReport = await inspectLivingForWorktree(worktreeA, "checkout", {
      watchPaths: ["src/ui/**"],
      reflectedCommit: initialCommit,
    });
    expect(freshReport.status).toBe("fresh");

    // Uncommitted dirty edit to a watched file flips to stale immediately
    await writeFile(path.join(worktreeA, "src", "ui", "Button.tsx"), "export const Button = () => 'v2-dirty';\n", "utf8");
    const dirtyReport = await inspectLivingForWorktree(worktreeA, "checkout", {
      watchPaths: ["src/ui/**"],
      reflectedCommit: initialCommit,
    });
    expect(dirtyReport.status).toBe("stale");
    expect(dirtyReport.changedDirtyPaths).toEqual(["src/ui/Button.tsx"]);

    // Commit it -> now flagged in changedCommittedPaths
    await runGit(worktreeA, ["add", "."]);
    await runGit(worktreeA, ["commit", "-m", "update button"]);
    const committedReport = await inspectLivingForWorktree(worktreeA, "checkout", {
      watchPaths: ["src/ui/**"],
      reflectedCommit: initialCommit,
    });
    expect(committedReport.status).toBe("stale");
    expect(committedReport.changedCommittedPaths).toEqual(["src/ui/Button.tsx"]);
    expect(committedReport.changedDirtyPaths).toEqual([]);
  });

  test("recapture at the tracked branch stays fresh in an older worktree until that branch advances", async () => {
    const { worktreeA, worktreeB, initialCommit } = await setupBareGitAndWorktrees();
    const { createDesignTools } = await import("../server/tools");
    const config = { ...DEFAULT_DESIGN_CANVAS_CONFIG, storageMode: "workspace", githubSyncMode: "off" } as const;
    const byName = Object.fromEntries(createDesignTools({ getConfig: () => config }).map((t) => [t.name, t]));
    const ctx = { agent: { id: "ag-1", cwd: worktreeB, workspaceId: "ws-1" } } as never;
    const slug = "button-spec";
    const storageRoot = path.join(worktreeB, "design");
    const sourceRef = "release/ui";
    await createSampleDesign(storageRoot, slug, {
      living: { watchPaths: ["src/ui"], sourceRef, reflectedCommit: initialCommit },
    });
    const advance = async (label: string) => {
      await writeFile(path.join(worktreeA, "src/ui/Button.tsx"), `export const Button = () => '${label}';\n`);
      await runGit(worktreeA, ["commit", "-am", label]);
      await runGit(worktreeA, ["push", "origin", `HEAD:refs/heads/${sourceRef}`]);
      await runGit(worktreeB, ["fetch", "origin"]);
      return runGit(worktreeB, ["rev-parse", `origin/${sourceRef}`]);
    };
    const captured = await advance("v2");
    await byName.design_set_living!.execute({ slug, markReflected: true, reflectedCommit: captured }, ctx);
    await checkLivingDesigns({ storageRoot, workspaceRoot: worktreeB, slug, config });
    expect((await store.readCanvasFileStrict(storageRoot)).livingState?.[slug]).toMatchObject({
      status: "fresh", targetCommit: captured,
    });
    const read = await byName.design_read!.execute({ slug }, ctx);
    expect(read.text).toContain("Living Design status: fresh");
    expect(read.text).not.toContain("Changed since");
    expect(read.structuredContent).toMatchObject({
      livingStatus: { status: "fresh", headCommit: initialCommit, changedCommittedPaths: [] },
      livingImpact: { status: "fresh", targetCommit: captured },
    });
    const list = await byName.design_list!.execute({}, ctx);
    expect(list.text).not.toContain("LIVING STALE");
    expect(list.structuredContent).toMatchObject({ designs: [{ livingStatus: "fresh", livingChangedPaths: [] }] });

    await advance("v3");
    const newer = await byName.design_read!.execute({ slug }, ctx);
    expect(newer.text).toContain("Living Design status: stale");
    expect(newer.text).toContain("src/ui/Button.tsx");
  });

  test("a divergent worktree reports its own commits and dirty files without undoing the captured changes", async () => {
    const { worktreeA, worktreeB } = await setupBareGitAndWorktrees();
    await writeFile(path.join(worktreeA, "src/ui/Button.tsx"), "export const Button = () => 'captured';\n");
    await writeFile(path.join(worktreeA, "src/ui/Label.tsx"), "export const Label = () => 'upstream';\n");
    await runGit(worktreeA, ["add", "."]);
    await runGit(worktreeA, ["commit", "-am", "captured"]);
    await runGit(worktreeA, ["push", "origin", "main"]);
    await runGit(worktreeB, ["fetch", "origin"]);
    const reflectedCommit = await runGit(worktreeB, ["rev-parse", "origin/main"]);
    const living = { watchPaths: ["src/ui"], reflectedCommit };
    await writeFile(path.join(worktreeB, "src/ui/Button.tsx"), "export const Button = () => 'captured';\n");
    await runGit(worktreeB, ["commit", "-am", "same change before squash"]);
    expect((await inspectLivingForWorktree(worktreeB, "ui", living)).status).toBe("fresh");
    await writeFile(path.join(worktreeB, "src/ui/Card.tsx"), "export const Card = () => 'local';\n");
    await runGit(worktreeB, ["add", "."]);
    await runGit(worktreeB, ["commit", "-m", "local"]);
    await writeFile(path.join(worktreeB, "src/ui/Badge.tsx"), "export const Badge = () => 'dirty';\n");
    const report = await inspectLivingForWorktree(worktreeB, "ui", living);
    expect(report.status).toBe("stale");
    expect(report.changedCommittedPaths).toEqual(["src/ui/Card.tsx"]);
    expect(report.changedDirtyPaths).toEqual(["src/ui/Badge.tsx"]);
  });

  test("overwrite protection: blocks candidate install on mid-run open comment (even with force), corrupt comments.json, or concurrent HTML edit, and preserves resolved comments on apply", async () => {
    const { worktreeA, initialCommit } = await setupBareGitAndWorktrees();
    const storage = path.join(tempRoot, "storage-living");
    const paseoHome = path.join(tempRoot, "paseo-home-living");

    await createSampleDesign(storage, "checkout", {
      title: "Checkout",
      htmlBody: "Original Live Design",
      living: { watchPaths: ["src/ui/**"], reflectedCommit: initialCommit },
    });

    // Advance main with a watched file change
    await writeFile(path.join(worktreeA, "src", "ui", "Button.tsx"), "export const Button = () => 'v2';\n", "utf8");
    await runGit(worktreeA, ["add", "."]);
    await runGit(worktreeA, ["commit", "-m", "v2 button"]);
    await runGit(worktreeA, ["push", "origin", "main"]);
    const newMainSha = await runGit(worktreeA, ["rev-parse", "HEAD"]);

    // Capture startDigest BEFORE candidate work finishes
    const startSnap = await captureDesignSnapshot(storage, "checkout");
    const candidateDir = await resolveCandidateDir(storage, "checkout", newMainSha, paseoHome);
    await writeFile(
      path.join(candidateDir, MANIFEST_FILE),
      await readFile(path.join(storage, "checkout", MANIFEST_FILE), "utf8"),
      "utf8",
    );
    await writeFile(
      path.join(candidateDir, "desktop.html"),
      '<!doctype html><html><head></head><body><main data-dc-id="hero">Refreshed Candidate V2</main></body></html>\n',
      "utf8",
    );
    await writeFile(
      path.join(candidateDir, CANDIDATE_READY_MARKER),
      JSON.stringify({ targetCommit: newMainSha, selectedArtboardIds: ["desktop"], completedAt: 1999 }),
      "utf8",
    );

    // Case 1: User adds a comment while background refresh was running -> MUST block with blocked_by_open_comments!
    const added = await store.addComment(
      storage,
      "checkout",
      "Keep the old hero layout please",
      {
        artboardId: "desktop",
        dcId: "hero",
        path: "main",
        tag: "main",
        text: "Original Live Design",
        html: "<main>Original Live Design</main>",
        rect: { x: 0, y: 0, width: 100, height: 40 },
      },
      2000,
    );
    const blockedComment = await installLivingCandidate({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      slug: "checkout",
      candidateDir,
      targetCommit: newMainSha,
      expectedStartDigest: startSnap.contentDigest,
    });
    expect(blockedComment.status).toBe("blocked_by_open_comments");
    expect(await readFile(path.join(storage, "checkout", "desktop.html"), "utf8")).toContain("Original Live Design");

    // Even explicit force=true MUST NOT overwrite open comments!
    const blockedCommentEvenForce = await installLivingCandidate({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      slug: "checkout",
      candidateDir,
      targetCommit: newMainSha,
      expectedStartDigest: startSnap.contentDigest,
      force: true,
    });
    expect(blockedCommentEvenForce.status).toBe("blocked_by_open_comments");

    // Case 2: Corrupt comments.json -> MUST return blocked_by_unreadable_state (never fall back to 0 comments!)
    const savedComments = await readFile(path.join(storage, "checkout", COMMENTS_FILE), "utf8");
    await writeFile(path.join(storage, "checkout", COMMENTS_FILE), "{not valid json", "utf8");
    const corruptCheck = await evaluateAutoInstallSafety(storage, "checkout", startSnap.contentDigest);
    expect(corruptCheck.safe).toBe(false);
    if (!corruptCheck.safe) expect(corruptCheck.status).toBe("blocked_by_unreadable_state");

    // Restore comments.json and resolve the open comment
    await writeFile(path.join(storage, "checkout", COMMENTS_FILE), savedComments, "utf8");
    await store.resolveComments(storage, "checkout", [{ comment: added.number, note: "Done" }], 2005);

    // Case 3: Local content changed since `startSnap.contentDigest` (because comments.json changed / HTML edited) -> blocked_by_local_changes!
    const blockedLocal = await installLivingCandidate({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      slug: "checkout",
      candidateDir,
      targetCommit: newMainSha,
      expectedStartDigest: startSnap.contentDigest,
    });
    expect(blockedLocal.status).toBe("blocked_by_local_changes");
    expect(await readFile(path.join(storage, "checkout", "desktop.html"), "utf8")).toContain("Original Live Design");

    // Case 4: Fresh startDigest with 0 open comments and no concurrent edit -> installs cleanly & updates reflectedCommit!
    const freshSnap = await captureDesignSnapshot(storage, "checkout");
    const applied = await installLivingCandidate({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      slug: "checkout",
      candidateDir,
      targetCommit: newMainSha,
      expectedStartDigest: freshSnap.contentDigest,
    });
    expect(applied.status).toBe("applied");
    expect(applied.appliedCommit).toBe(newMainSha);
    expect(await readFile(path.join(storage, "checkout", "desktop.html"), "utf8")).toContain("Refreshed Candidate V2");
    // Historical resolved comment MUST be preserved even though candidateDir omitted comments.json!
    const preservedComments = await store.readComments(storage, "checkout");
    expect(preservedComments.comments).toHaveLength(1);
    expect(preservedComments.comments[0]?.status).toBe("resolved");
    expect(preservedComments.comments[0]?.resolution).toBe("Done");
    const updatedManifest = (await store.readManifest(storage, "checkout")).manifest!;
    expect(updatedManifest.living?.reflectedCommit).toBe(newMainSha);

    // Verify checkLivingDesigns now reports `fresh`!
    const postCheck = await checkLivingDesigns({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseoHome,
    });
    expect(postCheck.items[0]?.status).toBe("fresh");
  });

  test("agent tools surface Trigger A staleness and index.server.ts guards background sessions from recursion", async () => {
    const { worktreeA } = await setupBareGitAndWorktrees();
    const { createDesignTools } = await import("../server/tools");
    const extRoot = path.join(tempRoot, "ext-tools");
    const tools = createDesignTools({
      getConfig: () => ({ ...DEFAULT_DESIGN_CANVAS_CONFIG, storageMode: "external", externalRoot: extRoot }),
    });
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    const agent = { id: "ag-1", cwd: worktreeA, workspaceId: "ws-1", title: "Dev", provider: "codex" };
    const ctx = { agent } as never;

    await byName.design_create!.execute(
      {
        slug: "button-spec",
        title: "Button Spec",
        kind: "prototype",
        artboards: [{ id: "main", title: "Main", width: 390 }],
      },
      ctx,
    );

    // Enable living tracking WITHOUT markReflected -> baseline stays unknown
    const setUnreflected = await byName.design_set_living!.execute(
      { slug: "button-spec", watchPaths: ["src/ui/**"] },
      ctx,
    );
    expect(setUnreflected.text).toContain("reflectedCommit=unknown");

    // Mark reflected -> fresh
    const setReflected = await byName.design_set_living!.execute(
      { slug: "button-spec", watchPaths: ["src/ui/**"], markReflected: true },
      ctx,
    );
    expect(setReflected.text).not.toContain("reflectedCommit=unknown");

    // Edit watched file -> design_list and design_read immediately report STALE!
    await writeFile(path.join(worktreeA, "src", "ui", "Button.tsx"), "export const Button = () => 'changed';\n", "utf8");
    const listed = await byName.design_list!.execute({}, ctx);
    expect(listed.text).toContain("[LIVING STALE: src/ui/Button.tsx]");
    const readOut = await byName.design_read!.execute({ slug: "button-spec" }, ctx);
    expect(readOut.text).toContain("Living Design status: stale");
    expect(readOut.text).toContain("src/ui/Button.tsx");

    // Verify background-session recursion guard in index.server.ts
    const entrySrc = await readFile(path.join(import.meta.dir, "..", "index.server.ts"), "utf8");
    expect(entrySrc).toContain("request.background");
  });
});

describe("Concurrency, identity, policy, and UI regression guards", () => {
  test("safeWatchPathSchema accepts trailing slashes and parseDesignCanvasConfig preserves githubSyncMode=off even on invalid sibling field", () => {
    expect(safeWatchPathSchema.parse("src/ui/")).toBe("src/ui");
    expect(safeWatchPathSchema.parse("src/ui/**")).toBe("src/ui/**");
    const recovered = parseDesignCanvasConfig({
      githubSyncMode: "off",
      externalRoot: "x".repeat(600),
      livingCatchupEnabled: false,
    });
    expect(recovered.githubSyncMode).toBe("off");
    expect(recovered.livingCatchupEnabled).toBe(false);
    expect(recovered.externalRoot).toBe("");
    expect(stripRemoteUrlCredentials("https://user:secret_tok@github.com/acme/app.git")).toBe(
      "https://github.com/acme/app.git",
    );
    expect(classifyPublicRenderError(new Error("Headless Chrome timed out in /tmp/host-dir"))).toBe(
      "PNG render timed out",
    );
  });

  test("classifyThreeWay detects remote deletion and cross-designId slug reuse instead of silent overwrite", () => {
    expect(classifyThreeWay("d1", "d1", null)).toBe("remote_deleted_conflict");
    expect(classifyThreeWay("d1", "d2", null)).toBe("remote_deleted_conflict");
    expect(
      classifyThreeWay("d1", "d2", "d1", {
        baselineDesignId: "d-old111",
        localDesignId: "d-new222",
        remoteDesignId: "d-old111",
      }),
    ).toBe("conflict");
  });

  test("a design still being written is pushed only once every page exists", async () => {
    const { bareOrigin, worktreeA } = await setupBareGitAndWorktrees();
    const storageRoot = path.join(tempRoot, "storage-writing");
    const dir = await createSampleDesign(storageRoot, "checkout", { htmlBody: "v1" });
    const page = await readFile(path.join(dir, "desktop.html"), "utf8");
    await rm(path.join(dir, "desktop.html"));
    const sync = async () => {
      const { results } = await syncWorkspaceDesigns({
        storageRoot,
        workspaceRoot: worktreeA,
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseoHome: path.join(tempRoot, "paseo-home-writing"),
        runner: PRIVATE_GH_RUNNER,
        remoteOverride: { remoteUrl: bareOrigin, nameWithOwner: "acme/private-app", defaultBranch: "main" },
      });
      return results.map(({ slug, action, error }) => [slug, action, error]);
    };
    expect(await sync()).toEqual([["checkout", "noop", null]]);
    await writeFile(path.join(dir, "desktop.html"), page);
    expect(await sync()).toEqual([["checkout", "pushed", null]]);
  });

  test("installBundleAtomically refuses colliding non-design folders and differing shared dependencies", async () => {
    const storageA = path.join(tempRoot, "coll-a");
    const storageB = path.join(tempRoot, "coll-b");
    await createSampleDesign(storageA, "systems", {
      title: "Systems Design",
      htmlBody: "Body",
      sharedCss: ":root { --c: blue; }",
    });
    const snap = await captureDesignSnapshot(storageA, "systems");

    // Non-design folder named `systems/` already exists on Machine B -> MUST refuse to wipe it!
    await store.initCanvas(storageB);
    await mkdir(path.join(storageB, "systems"), { recursive: true });
    await writeFile(path.join(storageB, "systems", "brand.css"), ":root { --c: red; }", "utf8");
    await expect(
      installBundleAtomically(storageB, "systems", snap.files, { mode: "create-new" }),
    ).rejects.toThrow(TargetDirectoryCollisionError);
    expect(await readFile(path.join(storageB, "systems", "brand.css"), "utf8")).toContain("red");

    // Shared dependency conflict: install under slug `checkout` while `systems/brand.css` differs -> SharedDependencyConflictError!
    await createSampleDesign(storageA, "checkout", {
      title: "Checkout",
      htmlBody: "Body",
      sharedCss: ":root { --c: blue; }",
    });
    const checkoutSnap = await captureDesignSnapshot(storageA, "checkout");
    await expect(
      installBundleAtomically(storageB, "checkout", checkoutSnap.files, { mode: "create-new" }),
    ).rejects.toThrow(SharedDependencyConflictError);
    expect(await readFile(path.join(storageB, "systems", "brand.css"), "utf8")).toContain("red");
  });

  test("publishPrDecisionCard refuses to overwrite remote edits when design diverged or is in conflict, and card body respects size budget", async () => {
    const { bareOrigin, worktreeA, worktreeB } = await setupBareGitAndWorktrees();
    const storageA = path.join(tempRoot, "pr-guard-a");
    const storageB = path.join(tempRoot, "pr-guard-b");
    const paseoHomeA = path.join(tempRoot, "home-guard-a");
    const paseoHomeB = path.join(tempRoot, "home-guard-b");
    const remoteOverride = { remoteUrl: bareOrigin, nameWithOwner: "acme/private-app", defaultBranch: "main" };

    await createSampleDesign(storageA, "checkout", { title: "Checkout", htmlBody: "V1" });
    await syncWorkspaceDesigns({
      storageRoot: storageA,
      workspaceRoot: worktreeA,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseoHome: paseoHomeA,
      runner: PRIVATE_GH_RUNNER,
      remoteOverride,
    });
    await syncWorkspaceDesigns({
      storageRoot: storageB,
      workspaceRoot: worktreeB,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseoHome: paseoHomeB,
      runner: PRIVATE_GH_RUNNER,
      remoteOverride,
    });
    // Worktree B edits and pushes V2
    await writeFile(
      path.join(storageB, "checkout", "desktop.html"),
      '<!doctype html><html><head></head><body><main data-dc-id="hero">V2 From B</main></body></html>\n',
      "utf8",
    );
    await syncWorkspaceDesigns({
      storageRoot: storageB,
      workspaceRoot: worktreeB,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseoHome: paseoHomeB,
      runner: PRIVATE_GH_RUNNER,
      remoteOverride,
    });
    // Worktree A edits locally and tries to publish PR directly without syncing -> MUST be refused!
    await writeFile(
      path.join(storageA, "checkout", "desktop.html"),
      '<!doctype html><html><head></head><body><main data-dc-id="hero">V2 From A</main></body></html>\n',
      "utf8",
    );
    const prListRunner = makeHybridRunner((args) => {
      if (args[0] === "repo" && args[1] === "view") {
        return {
          stdout: JSON.stringify({
            id: "R_kgDOprivate1",
            nameWithOwner: "acme/private-app",
            visibility: "PRIVATE",
            isPrivate: true,
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "pr" && args[1] === "list") {
        return {
          stdout: JSON.stringify([
            {
              number: 99,
              url: "https://github.com/acme/private-app/pull/99",
              state: "OPEN",
              headRefName: "main",
              baseRefName: "main",
              isCrossRepository: false,
            },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "[]", stderr: "", exitCode: 0 };
    });
    await expect(
      publishPrDecisionCard({
        storageRoot: storageA,
        workspaceRoot: worktreeA,
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        slug: "checkout",
        paseoHome: paseoHomeA,
        runner: prListRunner,
        remoteOverride,
      }),
    ).rejects.toThrow(/diverged|conflict|newer/i);

    // Oversized multi-design PR card trims verbose decision trails cleanly under GitHub's ceiling
    const hugeDetails = `<details>\n<summary>Decision trail (25 resolved)</summary>\n\n${"- item ".repeat(12_000)}\n</details>`;
    const bounded = upsertDesignSectionInCard(null, "huge", `<!-- dc-design:huge:start -->\n${hugeDetails}\n<!-- dc-design:huge:end -->`);
    expect(bounded.length).toBeLessThanOrEqual(MAX_PR_CARD_CHARS);
    expect(bounded).toContain("trimmed to fit GitHub comment size limit");
  });

  test("network timeout preserves unresolvedConflict, incomplete candidate is rejected, concurrent catch-up spawns only 1 agent, and Trigger B ignores local-only edits", async () => {
    const { worktreeA, initialCommit } = await setupBareGitAndWorktrees();
    const storage = path.join(tempRoot, "living-hard");
    const paseoHome = path.join(tempRoot, "living-hard-home");

    await createSampleDesign(storage, "checkout", {
      title: "Checkout",
      htmlBody: "Live V1",
      living: { watchPaths: ["src/ui/"], reflectedCommit: initialCommit },
    });

    // Incomplete candidate (design.json only, missing desktop.html) MUST be rejected!
    const incompleteDir = await resolveCandidateDir(storage, "checkout", initialCommit, paseoHome, "inc");
    await writeFile(
      path.join(incompleteDir, MANIFEST_FILE),
      await readFile(path.join(storage, "checkout", MANIFEST_FILE), "utf8"),
      "utf8",
    );
    await writeFile(
      path.join(incompleteDir, CANDIDATE_READY_MARKER),
      JSON.stringify({ targetCommit: initialCommit, selectedArtboardIds: ["desktop"], completedAt: 1 }),
      "utf8",
    );
    const startSnap = await captureDesignSnapshot(storage, "checkout");
    const failedIncomplete = await installLivingCandidate({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      slug: "checkout",
      candidateDir: incompleteDir,
      targetCommit: initialCommit,
      expectedStartDigest: startSnap.contentDigest,
      requireReadyMarker: true,
      paseoHome,
    });
    expect(failedIncomplete.status).toBe("failed");
    expect(await readFile(path.join(storage, "checkout", "desktop.html"), "utf8")).toContain("Live V1");

    // Local feature-branch edit WITHOUT advancing origin/main MUST NOT spawn Trigger B background refresh!
    await writeFile(path.join(worktreeA, "src", "ui", "Button.tsx"), "export const Button = () => 'local-only';\n", "utf8");
    let spawnedCount = 0;
    const fakePaseo = {
      providers: {
        snapshot: async () => ({
          entries: [{ provider: "codex", enabled: true, models: [{ id: "gpt-6-mini", isDefault: true }] }],
        }),
      },
      workspaces: {
        ref: () => ({
          agents: {
            create: async () => {
              spawnedCount += 1;
              const id = `bg-${spawnedCount}`;
              return { id, current: () => ({ id, provider: "codex", model: "gpt-6-mini", status: "idle" }) };
            },
          },
        }),
      },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, provider: "codex", model: "gpt-6-mini", status: "running" } }),
          send: async () => {},
          archive: async () => {},
        }),
      },
    } as never;

    await checkLivingDesigns({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      workspaceId: "ws-1",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: fakePaseo,
      paseoHome,
    });
    expect(spawnedCount).toBe(0);

    // Now push a real change to origin/main: checkLivingDesigns stays strictly zero-LLM (spawns 0 agents),
    // and 3 CONCURRENT user-triggered startLivingRefresh calls spawn AT MOST 1 agent!
    await runGit(worktreeA, ["add", "."]);
    await runGit(worktreeA, ["commit", "-m", "advance main"]);
    await runGit(worktreeA, ["push", "origin", "main"]);

    const checkedZeroLlm = await checkLivingDesigns({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      workspaceId: "ws-1",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: fakePaseo,
      paseoHome,
    });
    expect(spawnedCount).toBe(0);
    expect(checkedZeroLlm.items[0]?.status).toBe("stale");

    const concurrent = await Promise.all([
      startLivingRefresh({
        storageRoot: storage,
        workspaceRoot: worktreeA,
        workspaceId: "ws-1",
        slug: "checkout",
        artboardIds: ["desktop"],
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo: fakePaseo,
        paseoHome,
      }),
      startLivingRefresh({
        storageRoot: storage,
        workspaceRoot: worktreeA,
        workspaceId: "ws-1",
        slug: "checkout",
        artboardIds: ["desktop"],
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo: fakePaseo,
        paseoHome,
      }),
      startLivingRefresh({
        storageRoot: storage,
        workspaceRoot: worktreeA,
        workspaceId: "ws-1",
        slug: "checkout",
        artboardIds: ["desktop"],
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo: fakePaseo,
        paseoHome,
      }),
    ]);
    expect(spawnedCount).toBe(1);
    expect(concurrent.every((r) => r.status === "running")).toBe(true);

    // Verify unresolvedConflict survives offline sync errors and keeps Living safety blocked!
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      syncState: {
        checkout: {
          repositoryId: "acme/private-app",
          baseCommit: initialCommit,
          baseContentDigest: startSnap.contentDigest,
          lastSuccessfulSyncAt: 1000,
          lastStatus: "conflict",
          unresolvedConflict: true,
          conflictRemoteCommit: initialCommit,
          conflictRemoteDigest: startSnap.contentDigest,
        },
      },
    }));
    const offlineRunner = makeHybridRunner(() => ({ stdout: "", stderr: "network down", exitCode: 1 }));
    await syncWorkspaceDesigns({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      slug: "checkout",
      paseoHome,
      runner: offlineRunner,
      remoteOverride: { remoteUrl: "https://github.com/acme/private-app.git", nameWithOwner: "acme/private-app", defaultBranch: "main" },
    });
    const safetyAfterOffline = await evaluateAutoInstallSafety(storage, "checkout", startSnap.contentDigest);
    expect(safetyAfterOffline.safe).toBe(false);
    if (!safetyAfterOffline.safe) expect(safetyAfterOffline.status).toBe("blocked_by_conflict");
  });

  test("desktop UI keeps GitHub sync in the menu and reports its errors honestly", async () => {
    const win = new Window({ url: "http://localhost/" });
    const host = win.document.createElement("div") as unknown as HTMLElement;
    Object.defineProperty(host, "clientWidth", { value: 1100 });
    Object.defineProperty(host, "clientHeight", { value: 700 });
    win.document.body.append(host as never);

    const dict = en as Record<string, string>;
    const t: Translate = (key, values) =>
      (dict[key] ?? key).replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => values?.[k] ?? "");
    const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

    let statusCalls = 0;

    const api: CanvasApi = {
      listDesigns: async () => ({
        initialized: true,
        designs: [{ slug: "checkout", title: "Checkout", kind: "prototype", artboards: 1, openComments: 1, error: null }],
        version: "lv1",
      }),
      getDesign: async () => ({
        slug: "checkout",
        storagePath: "/tmp/ext",
        readOnly: false,
        manifest: {
          version: 1,
          title: "Checkout",
          kind: "prototype",
          artboards: [{ id: "main", title: "Main", file: "main.html", width: 390, height: 844 }],
        },
        error: null,
        artboards: [
          {
            id: "main",
            title: "Main",
            file: "main.html",
            width: 390,
            height: 844,
            html: "<!doctype html><body><main>Hi</main></body>",
            error: null,
            version: "v1",
            source: "s1",
          },
        ],
        comments: [],
        tweakValues: {},
        version: "dv1",
      }),
      getDesignVersion: async () => "dv1",
      addComment: async () => { throw new Error("unused"); },
      updateComment: async () => { throw new Error("unused"); },
      deleteComment: async () => {},
      markSent: async () => {},
      moveElement: async () => ({ source: "s2", version: "v2" }),
      editText: async () => ({ source: "s2", version: "v2" }),
      saveTweaks: async () => ({ values: {}, versions: {} }),
      moveArtboard: async () => {},
      sendToAgent: async () => {},
      renameDesign: async () => {},
      deleteDesign: async () => ".trash/checkout",
      exportDesign: async () => ({ fileName: "checkout.zip", base64: "" }),
      importDesign: async () => ({ slug: "checkout", title: "Checkout", kept: [] }),
      pickZip: async () => null,
      getSyncStatus: async () => {
        statusCalls += 1;
        return {
          repositoryId: "acme/private-app",
          defaultBranch: "main",
          policy: "allowed_private",
          policyReason: null,
          activePrNumber: null,
          activePrUrl: null,
          designs: [
            {
              slug: "checkout",
              status: "synced",
              baseCommit: "1111111111111111111111111111111111111111",
              lastSuccessfulSyncAt: 1000,
              lastError: null,
              conflictRemoteCommit: null,
              livingStatus: null,
              livingCandidateReady: false,
            },
          ],
        };
      },
      syncDesigns: async () => ({
        repositoryId: "acme/private-app",
        policy: "allowed_private",
        policyReason: null,
        remoteCommit: null,
        results: [{ slug: "checkout", action: "error", commit: null, error: "git fetch failed" }],
      }),
    };

    const handle = mountCanvas({
      host,
      t,
      api,
      theme: {
        surface0: "#fff",
        surface1: "#f5f5f5",
        surface2: "#eee",
        border: "#ddd",
        foreground: "#111",
        foregroundMuted: "#666",
        accent: "#d97757",
        accentForeground: "#fff",
        statusInfo: "#3b82f6",
        statusSuccess: "#16a34a",
        statusWarning: "#d97706",
        statusDanger: "#dc2626",
      },
      initialSlug: "checkout",
      onSlugChange: () => {},
      pollMs: 60_000,
    });

    try {
      await flush();
      expect(host.querySelector<HTMLElement>('[data-testid="design-canvas-sync-bar"]')!.hidden).toBe(true);
      expect(host.textContent).not.toContain("GitHub");

      const before = statusCalls;
      host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-picker"]')!.click();
      host.querySelector<HTMLButtonElement>('[data-testid="design-canvas-sync-all"]')!.click();
      await flush();
      const toastEl = host.querySelector<HTMLElement>(".dc-toast");
      expect(toastEl?.textContent).toContain("git fetch failed");
      expect(toastEl?.textContent).not.toContain(en.syncResultUpToDate);
      expect(statusCalls).toBe(before + 1);
    } finally {
      handle.destroy();
      win.happyDOM.close();
    }
  });
});

describe("Living Design candidate readiness & targetCommit identity binding", () => {
  function createRpcHarness(workspaceRoot: string, config: DesignCanvasConfig = DEFAULT_DESIGN_CANVAS_CONFIG) {
    const workspaceId = `ws-living-test-${crypto.randomUUID()}`;
    const handlers = new Map<string, (input: any, ctx: { paseo: any }) => Promise<any>>();
    const server = {
      handle: (rpc: { name: string }, fn: (input: any, ctx: { paseo: any }) => Promise<any>) => {
        handlers.set(rpc.name, fn);
      },
    } as never;
    registerHandlers(server, {
      getConfig: () => config,
      getReadyConfig: async () => config,
    });
    const fakePaseo = {
      workspaces: {
        ref: (id: string) => ({
          id,
          directory: workspaceRoot,
          refresh: async () => ({
            workspaceDirectory: workspaceRoot,
            projectRootPath: workspaceRoot,
            name: "demo",
            projectName: "demo",
          }),
        }),
      },
    } as never;
    return {
      workspaceId,
      call: async <T,>(rpc: { name: string }, input: unknown): Promise<T> => {
        const fn = handlers.get(rpc.name);
        if (!fn) throw new Error(`Missing handler for ${rpc.name}`);
        return fn(input, { paseo: fakePaseo });
      },
    };
  }

  test("T1: running candidate without ready marker is not ready in getSyncStatus and manual apply refuses with zero mutation", async () => {
    const { worktreeA, initialCommit } = await setupBareGitAndWorktrees();
    const storage = path.join(worktreeA, "design");
    const paseoHome = path.join(tempRoot, "t1-home");
    const cfg: DesignCanvasConfig = { ...DEFAULT_DESIGN_CANVAS_CONFIG, storageMode: "workspace" };

    await createSampleDesign(storage, "checkout", {
      title: "Checkout",
      htmlBody: "Original Live Design",
      living: { watchPaths: ["src/ui/"], reflectedCommit: initialCommit },
    });

    await writeFile(path.join(worktreeA, "src", "ui", "Button.tsx"), "export const Button = () => 'B';\n", "utf8");
    await runGit(worktreeA, ["add", "."]);
    await runGit(worktreeA, ["commit", "-m", "commit B"]);
    await runGit(worktreeA, ["push", "origin", "main"]);
    const commitB = await runGit(worktreeA, ["rev-parse", "HEAD"]);

    const startSnap = await captureDesignSnapshot(storage, "checkout");
    const candidateDir = await resolveCandidateDir(storage, "checkout", commitB, paseoHome, "run1");
    await writeFile(
      path.join(candidateDir, MANIFEST_FILE),
      await readFile(path.join(storage, "checkout", MANIFEST_FILE), "utf8"),
      "utf8",
    );
    await writeFile(
      path.join(candidateDir, "desktop.html"),
      '<!doctype html><html><head></head><body><main data-dc-id="hero">Half-Written Draft</main></body></html>\n',
      "utf8",
    );
    // Intentionally omit CANDIDATE_READY_MARKER while background agent is still running.
    const checkoutDesignId_1 = (await store.readManifest(storage, "checkout")).manifest!.designId!;
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      livingState: {
        checkout: {
          status: "running",
          designId: checkoutDesignId_1,
          runId: "run1",
          targetCommit: commitB,
          startDigest: startSnap.contentDigest,
          candidateDir,
          changedPaths: ["src/ui/Button.tsx"],
          lastCheckedAt: 1000,
          lastError: null,
          backgroundAgentId: "bg-1",
          updatedAt: Date.now(),
        },
      },
    }));

    const rpc = createRpcHarness(worktreeA, cfg);
    const status = await rpc.call<{ designs: Array<{ slug: string; livingCandidateReady: boolean }> }>(getSyncStatus, {
      workspaceId: rpc.workspaceId,
      slug: "checkout",
    });
    expect(status.designs[0]?.livingCandidateReady).toBe(false);

    // Manual apply (both force=false and force=true) must refuse without mutating live bytes, state, or candidateDir.
    const resDefault = await rpc.call<{ slug: string; status: string; appliedCommit: string | null }>(
      applyLivingCandidate,
      {
        workspaceId: rpc.workspaceId,
        slug: "checkout",
      },
    );
    expect(resDefault.appliedCommit).toBeNull();
    expect(resDefault.status).toBe("running");

    const res = await rpc.call<{ slug: string; status: string; appliedCommit: string | null }>(applyLivingCandidate, {
      workspaceId: rpc.workspaceId,
      slug: "checkout",
    });
    expect(res.appliedCommit).toBeNull();
    expect(res.status).toBe("running");
    expect(await readFile(path.join(storage, "checkout", "desktop.html"), "utf8")).toContain("Original Live Design");
    expect(await readFile(path.join(candidateDir, "desktop.html"), "utf8")).toContain("Half-Written Draft");
    const afterCanvas = await store.readCanvasFileStrict(storage);
    expect(afterCanvas.livingState?.checkout?.status).toBe("running");
    expect(afterCanvas.livingState?.checkout?.candidateDir).toBe(candidateDir);
  });

  test("T2: rewriting origin A->B to A->C supersedes B candidate so B is never auto-applied or stamped with C", async () => {
    const { worktreeA, initialCommit } = await setupBareGitAndWorktrees();
    const storage = path.join(worktreeA, "design");
    const paseoHome = path.join(tempRoot, "t2-home");
    const cfgNoAuto: DesignCanvasConfig = {
      ...DEFAULT_DESIGN_CANVAS_CONFIG,
      storageMode: "workspace",
      livingCatchupEnabled: false,
    };
    const cfgAuto: DesignCanvasConfig = {
      ...DEFAULT_DESIGN_CANVAS_CONFIG,
      storageMode: "workspace",
      livingCatchupEnabled: true,
    };

    await createSampleDesign(storage, "checkout", {
      title: "Checkout",
      htmlBody: "Original Live A",
      living: { watchPaths: ["src/ui/"], reflectedCommit: initialCommit },
    });

    // Commit B
    await writeFile(path.join(worktreeA, "src", "ui", "Button.tsx"), "export const Button = () => 'B';\n", "utf8");
    await runGit(worktreeA, ["add", "."]);
    await runGit(worktreeA, ["commit", "-m", "commit B"]);
    await runGit(worktreeA, ["push", "origin", "main"]);
    const commitB = await runGit(worktreeA, ["rev-parse", "HEAD"]);

    const startSnap = await captureDesignSnapshot(storage, "checkout");
    const candidateDirB = await resolveCandidateDir(storage, "checkout", commitB, paseoHome, "runb");
    await writeFile(
      path.join(candidateDirB, MANIFEST_FILE),
      await readFile(path.join(storage, "checkout", MANIFEST_FILE), "utf8"),
      "utf8",
    );
    await writeFile(
      path.join(candidateDirB, "desktop.html"),
      '<!doctype html><html><head></head><body><main data-dc-id="hero">Candidate For B</main></body></html>\n',
      "utf8",
    );
    await writeFile(
      path.join(candidateDirB, CANDIDATE_READY_MARKER),
      JSON.stringify({ targetCommit: commitB, completedAt: 1000 }),
      "utf8",
    );

    // Rewrite origin so that it no longer contains B
    await writeFile(path.join(worktreeA, "src", "ui", "Button.tsx"), "export const Button = () => 'C';\n", "utf8");
    await runGit(worktreeA, ["add", "."]);
    await runGit(worktreeA, ["commit", "--amend", "-m", "commit C"]);
    await runGit(worktreeA, ["push", "--force", "origin", "main"]);
    const commitC = await runGit(worktreeA, ["rev-parse", "HEAD"]);

    // Park candidate B as candidate_ready before checking against C
    const checkoutDesignId_2 = (await store.readManifest(storage, "checkout")).manifest!.designId!;
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      livingState: {
        checkout: {
          status: "candidate_ready",
          designId: checkoutDesignId_2,
          runId: "runb",
          targetCommit: commitB,
          startDigest: startSnap.contentDigest,
          candidateDir: candidateDirB,
          changedPaths: ["src/ui/Button.tsx"],
          lastCheckedAt: 1000,
          lastError: null,
          backgroundAgentId: null,
          updatedAt: Date.now(),
        },
      },
    }));

    // T2a: checkLivingDesigns must mark B superseded and never retarget candidateDirB to C.
    const checkedNoAuto = await checkLivingDesigns({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      config: cfgNoAuto,
      paseoHome,
    });
    expect(checkedNoAuto.items[0]?.status).toBe("superseded");
    expect(checkedNoAuto.items[0]?.candidateReady).toBe(false);
    expect(await readFile(path.join(storage, "checkout", "desktop.html"), "utf8")).toContain("Original Live A");
    // Candidate dir on disk must not be deleted by checkLivingDesigns (no new rm path).
    expect(await readFile(path.join(candidateDirB, "desktop.html"), "utf8")).toContain("Candidate For B");

    const rpc = createRpcHarness(worktreeA, cfgNoAuto);
    const syncStatus = await rpc.call<{ designs: Array<{ livingCandidateReady: boolean }> }>(getSyncStatus, {
      workspaceId: rpc.workspaceId,
      slug: "checkout",
    });
    expect(syncStatus.designs[0]?.livingCandidateReady).toBe(false);

    const manualAfterAdvance = await rpc.call<{ status: string; appliedCommit: string | null }>(applyLivingCandidate, {
      workspaceId: rpc.workspaceId,
      slug: "checkout",
    });
    expect(manualAfterAdvance.appliedCommit).toBeNull();
    expect(await readFile(path.join(storage, "checkout", "desktop.html"), "utf8")).toContain("Original Live A");
    expect((await store.readManifest(storage, "checkout")).manifest?.living?.reflectedCommit).toBe(initialCommit);

    // T2b: even with livingCatchupEnabled=true, a check must NOT apply B after origin moved to C.
    const checkoutDesignId_3 = (await store.readManifest(storage, "checkout")).manifest!.designId!;
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      livingState: {
        checkout: {
          status: "candidate_ready",
          designId: checkoutDesignId_3,
          runId: "runb",
          targetCommit: commitB,
          startDigest: startSnap.contentDigest,
          candidateDir: candidateDirB,
          changedPaths: ["src/ui/Button.tsx"],
          lastCheckedAt: 1000,
          lastError: null,
          backgroundAgentId: null,
          updatedAt: Date.now(),
        },
      },
    }));
    const checkedAuto = await checkLivingDesigns({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      config: cfgAuto,
      paseoHome,
    });
    expect(checkedAuto.items[0]?.status).toBe("superseded");
    expect(checkedAuto.items[0]?.candidateReady).toBe(false);
    expect(await readFile(path.join(storage, "checkout", "desktop.html"), "utf8")).toContain("Original Live A");
    expect((await store.readManifest(storage, "checkout")).manifest?.living?.reflectedCommit).toBe(initialCommit);

    // T2c: running candidate B when origin advances to C must never keep candidateDirB paired with targetCommit C.
    const checkoutDesignId_4 = (await store.readManifest(storage, "checkout")).manifest!.designId!;
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      livingState: {
        checkout: {
          status: "running",
          designId: checkoutDesignId_4,
          runId: "runb",
          targetCommit: commitB,
          startDigest: startSnap.contentDigest,
          candidateDir: candidateDirB,
          changedPaths: ["src/ui/Button.tsx"],
          lastCheckedAt: 1000,
          lastError: null,
          backgroundAgentId: "bg-b",
          updatedAt: Date.now(),
        },
      },
    }));
    const checkedRunning = await checkLivingDesigns({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      config: cfgAuto,
      paseoHome,
    });
    expect(checkedRunning.items[0]?.status).toBe("superseded");
    expect(checkedRunning.items[0]?.candidateReady).toBe(false);
    const canvasAfterRunning = await store.readCanvasFileStrict(storage);
    expect(canvasAfterRunning.livingState?.checkout?.candidateDir).toBeNull();
    expect(canvasAfterRunning.livingState?.checkout?.targetCommit).toBe(commitC);
  });

  test("T3: mismatched, malformed, or symlink ready marker is refused without mutating state or live files", async () => {
    const { worktreeA, initialCommit } = await setupBareGitAndWorktrees();
    const storage = path.join(worktreeA, "design");
    const paseoHome = path.join(tempRoot, "t3-home");
    const cfg: DesignCanvasConfig = { ...DEFAULT_DESIGN_CANVAS_CONFIG, storageMode: "workspace" };

    await createSampleDesign(storage, "checkout", {
      title: "Checkout",
      htmlBody: "Original Live A",
      living: { watchPaths: ["src/ui/"], reflectedCommit: initialCommit },
    });

    await writeFile(path.join(worktreeA, "src", "ui", "Button.tsx"), "export const Button = () => 'B';\n", "utf8");
    await runGit(worktreeA, ["add", "."]);
    await runGit(worktreeA, ["commit", "-m", "commit B"]);
    const commitB = await runGit(worktreeA, ["rev-parse", "HEAD"]);
    await writeFile(path.join(worktreeA, "src", "ui", "Button.tsx"), "export const Button = () => 'C';\n", "utf8");
    await runGit(worktreeA, ["add", "."]);
    await runGit(worktreeA, ["commit", "-m", "commit C"]);
    const commitC = await runGit(worktreeA, ["rev-parse", "HEAD"]);

    const startSnap = await captureDesignSnapshot(storage, "checkout");
    const candidateDir = await resolveCandidateDir(storage, "checkout", commitB, paseoHome, "runm");
    await writeFile(
      path.join(candidateDir, MANIFEST_FILE),
      await readFile(path.join(storage, "checkout", MANIFEST_FILE), "utf8"),
      "utf8",
    );
    await writeFile(
      path.join(candidateDir, "desktop.html"),
      '<!doctype html><html><head></head><body><main data-dc-id="hero">Candidate B</main></body></html>\n',
      "utf8",
    );

    // State expects commitC while marker attests commitB
    await writeFile(
      path.join(candidateDir, CANDIDATE_READY_MARKER),
      JSON.stringify({ targetCommit: commitB, completedAt: 1000 }),
      "utf8",
    );
    const checkoutDesignId_5 = (await store.readManifest(storage, "checkout")).manifest!.designId!;
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      livingState: {
        checkout: {
          status: "candidate_ready",
          designId: checkoutDesignId_5,
          runId: "runm",
          targetCommit: commitC,
          startDigest: startSnap.contentDigest,
          candidateDir,
          changedPaths: ["src/ui/Button.tsx"],
          lastCheckedAt: 1000,
          lastError: null,
          backgroundAgentId: null,
          updatedAt: Date.now(),
        },
      },
    }));

    const rpc = createRpcHarness(worktreeA, cfg);
    const status = await rpc.call<{ designs: Array<{ livingCandidateReady: boolean }> }>(getSyncStatus, {
      workspaceId: rpc.workspaceId,
      slug: "checkout",
    });
    expect(status.designs[0]?.livingCandidateReady).toBe(false);

    const mismatched = await installLivingCandidate({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      slug: "checkout",
      paseoHome,
    });
    expect(mismatched.appliedCommit).toBeNull();
    expect(mismatched.status).toBe("candidate_ready");
    expect(await readFile(path.join(storage, "checkout", "desktop.html"), "utf8")).toContain("Original Live A");
    expect((await store.readCanvasFileStrict(storage)).livingState?.checkout?.status).toBe("candidate_ready");

    // Malformed JSON marker
    await writeFile(path.join(candidateDir, CANDIDATE_READY_MARKER), "{not-json", "utf8");
    const malformed = await installLivingCandidate({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      slug: "checkout",
      paseoHome,
    });
    expect(malformed.appliedCommit).toBeNull();
    expect(malformed.status).toBe("candidate_ready");

    // Marker missing targetCommit
    await writeFile(path.join(candidateDir, CANDIDATE_READY_MARKER), JSON.stringify({ completedAt: 1000 }), "utf8");
    const missingCommit = await installLivingCandidate({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      slug: "checkout",
      paseoHome,
    });
    expect(missingCommit.appliedCommit).toBeNull();
    expect(missingCommit.status).toBe("candidate_ready");

    // Symlink marker (uses a separate staging dir bound directly in state so symlink rejection itself is tested)
    const symlinkCandidateDir = await resolveCandidateDir(storage, "checkout", commitC, paseoHome, "runsym");
    await writeFile(
      path.join(symlinkCandidateDir, MANIFEST_FILE),
      await readFile(path.join(storage, "checkout", MANIFEST_FILE), "utf8"),
      "utf8",
    );
    await writeFile(
      path.join(symlinkCandidateDir, "desktop.html"),
      '<!doctype html><html><head></head><body><main data-dc-id="hero">Candidate Sym</main></body></html>\n',
      "utf8",
    );
    const externalMarker = path.join(tempRoot, "ext-marker.json");
    await writeFile(externalMarker, JSON.stringify({ targetCommit: commitC, completedAt: 1000 }), "utf8");
    await symlink(externalMarker, path.join(symlinkCandidateDir, CANDIDATE_READY_MARKER));
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      livingState: {
        checkout: {
          ...c.livingState!.checkout!,
          candidateDir: symlinkCandidateDir,
          targetCommit: commitC,
        },
      },
    }));
    const symlinkRes = await installLivingCandidate({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      slug: "checkout",
      candidateDir: symlinkCandidateDir,
      targetCommit: commitC,
      paseoHome,
    });
    expect(symlinkRes.appliedCommit).toBeNull();
    expect(symlinkRes.status).toBe("candidate_ready");
    expect(symlinkRes.reason).toContain("ready marker");
    expect(await readFile(path.join(storage, "checkout", "desktop.html"), "utf8")).toContain("Original Live A");
  });

  test("T4 (positive control): matching ready marker installs via RPC and preserves resolved comments and tweaks", async () => {
    const { worktreeA, initialCommit } = await setupBareGitAndWorktrees();
    const storage = path.join(worktreeA, "design");
    const paseoHome = path.join(tempRoot, "t4-home");
    const cfg: DesignCanvasConfig = { ...DEFAULT_DESIGN_CANVAS_CONFIG, storageMode: "workspace" };

    await createSampleDesign(storage, "checkout", {
      title: "Checkout",
      htmlBody: "Original Live A",
      living: { watchPaths: ["src/ui/"], reflectedCommit: initialCommit },
    });
    const added = await store.addComment(
      storage,
      "checkout",
      "Keep hero crisp",
      {
        artboardId: "desktop",
        dcId: "hero",
        path: "main",
        tag: "main",
        text: "Original Live A",
        html: "<main>Original Live A</main>",
        rect: { x: 0, y: 0, width: 100, height: 40 },
      },
      1000,
    );
    await store.resolveComments(storage, "checkout", [{ comment: added.number, note: "Applied" }], 1005);
    await writeFile(path.join(storage, "checkout", TWEAKS_FILE), JSON.stringify({ version: 1, values: { gap: 16 } }), "utf8");
    await writeFile(path.join(storage, "checkout", TWEAKS_CSS), ":root { --gap: 16px; }\n", "utf8");

    await writeFile(path.join(worktreeA, "src", "ui", "Button.tsx"), "export const Button = () => 'B';\n", "utf8");
    await runGit(worktreeA, ["add", "."]);
    await runGit(worktreeA, ["commit", "-m", "commit B"]);
    await runGit(worktreeA, ["push", "origin", "main"]);
    const commitB = await runGit(worktreeA, ["rev-parse", "HEAD"]);

    const startSnap = await captureDesignSnapshot(storage, "checkout");
    const candidateDir = await resolveCandidateDir(storage, "checkout", commitB, paseoHome, "runok");
    await writeFile(
      path.join(candidateDir, MANIFEST_FILE),
      await readFile(path.join(storage, "checkout", MANIFEST_FILE), "utf8"),
      "utf8",
    );
    await writeFile(
      path.join(candidateDir, "desktop.html"),
      '<!doctype html><html><head></head><body><main data-dc-id="hero">Verified Candidate B</main></body></html>\n',
      "utf8",
    );
    await writeFile(
      path.join(candidateDir, CANDIDATE_READY_MARKER),
      JSON.stringify({ targetCommit: commitB, runId: "runok", selectedArtboardIds: ["desktop"], completedAt: 2000 }),
      "utf8",
    );
    const checkoutDesignId_6 = (await store.readManifest(storage, "checkout")).manifest!.designId!;
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      livingState: {
        checkout: {
          status: "candidate_ready",
          designId: checkoutDesignId_6,
          runId: "runok",
          targetCommit: commitB,
          startDigest: startSnap.contentDigest,
          candidateDir,
          selectedArtboardIds: ["desktop"],
          changedPaths: ["src/ui/Button.tsx"],
          lastCheckedAt: 2000,
          lastError: null,
          backgroundAgentId: null,
          updatedAt: Date.now(),
        },
      },
    }));

    const rpc = createRpcHarness(worktreeA, cfg);
    const status = await rpc.call<{ designs: Array<{ livingCandidateReady: boolean }> }>(getSyncStatus, {
      workspaceId: rpc.workspaceId,
      slug: "checkout",
    });
    expect(status.designs[0]?.livingCandidateReady).toBe(true);

    const applied = await rpc.call<{ status: string; appliedCommit: string | null }>(applyLivingCandidate, {
      workspaceId: rpc.workspaceId,
      slug: "checkout",
    });
    expect(applied.status).toBe("applied");
    expect(applied.appliedCommit).toBe(commitB);
    expect(await readFile(path.join(storage, "checkout", "desktop.html"), "utf8")).toContain("Verified Candidate B");
    expect((await store.readManifest(storage, "checkout")).manifest?.living?.reflectedCommit).toBe(commitB);
    expect((await store.readComments(storage, "checkout")).comments[0]?.status).toBe("resolved");
    expect(await readFile(path.join(storage, "checkout", TWEAKS_FILE), "utf8")).toContain('"gap":16');
    expect(await readFile(path.join(storage, "checkout", TWEAKS_CSS), "utf8")).toContain("--gap: 16px");

    // Repeated apply after candidate has already been applied must NOT return status="applied" again.
    const repeated = await rpc.call<{ status: string; appliedCommit: string | null }>(applyLivingCandidate, {
      workspaceId: rpc.workspaceId,
      slug: "checkout",
    });
    expect(repeated.appliedCommit).toBeNull();
    expect(repeated.status).toBe("failed");
  });

  test("T5 (B1): manual apply refuses non-applyable statuses (running/failed) even when a matching ready marker exists", async () => {
    const { worktreeA, initialCommit } = await setupBareGitAndWorktrees();
    const storage = path.join(worktreeA, "design");
    const paseoHome = path.join(tempRoot, "t5-home");
    const cfg: DesignCanvasConfig = { ...DEFAULT_DESIGN_CANVAS_CONFIG, storageMode: "workspace" };

    await createSampleDesign(storage, "checkout", {
      title: "Checkout",
      htmlBody: "Original Live A",
      living: { watchPaths: ["src/ui/"], reflectedCommit: initialCommit },
    });

    await writeFile(path.join(worktreeA, "src", "ui", "Button.tsx"), "export const Button = () => 'B';\n", "utf8");
    await runGit(worktreeA, ["add", "."]);
    await runGit(worktreeA, ["commit", "-m", "commit B"]);
    await runGit(worktreeA, ["push", "origin", "main"]);
    const commitB = await runGit(worktreeA, ["rev-parse", "HEAD"]);

    const startSnap = await captureDesignSnapshot(storage, "checkout");
    const candidateDir = await resolveCandidateDir(storage, "checkout", commitB, paseoHome, "runb1");
    await writeFile(
      path.join(candidateDir, MANIFEST_FILE),
      await readFile(path.join(storage, "checkout", MANIFEST_FILE), "utf8"),
      "utf8",
    );
    await writeFile(
      path.join(candidateDir, "desktop.html"),
      '<!doctype html><html><head></head><body><main data-dc-id="hero">Candidate B</main></body></html>\n',
      "utf8",
    );
    await writeFile(
      path.join(candidateDir, CANDIDATE_READY_MARKER),
      JSON.stringify({ targetCommit: commitB, completedAt: 1000 }),
      "utf8",
    );

    for (const nonApplyableStatus of ["running", "failed"] as const) {
      const checkoutDesignId_7 = (await store.readManifest(storage, "checkout")).manifest!.designId!;
      await store.updateCanvasMetadata(storage, (c) => ({
        ...c,
        livingState: {
          checkout: {
            status: nonApplyableStatus,
            designId: checkoutDesignId_7,
            runId: "runb1",
            targetCommit: commitB,
            startDigest: startSnap.contentDigest,
            candidateDir,
            changedPaths: ["src/ui/Button.tsx"],
            lastCheckedAt: 1000,
            lastError: null,
            backgroundAgentId: nonApplyableStatus === "running" ? "bg-1" : null,
            updatedAt: Date.now(),
          },
        },
      }));

      const rpc = createRpcHarness(worktreeA, cfg);
      const status = await rpc.call<{ designs: Array<{ livingCandidateReady: boolean }> }>(getSyncStatus, {
        workspaceId: rpc.workspaceId,
        slug: "checkout",
      });
      expect(status.designs[0]?.livingCandidateReady).toBe(false);

      for (const force of [false, true]) {
        const res = await rpc.call<{ status: string; appliedCommit: string | null }>(applyLivingCandidate, {
          workspaceId: rpc.workspaceId,
          slug: "checkout",
          force,
        });
        expect(res.appliedCommit).toBeNull();
        expect(res.status).toBe(nonApplyableStatus);
        expect(await readFile(path.join(storage, "checkout", "desktop.html"), "utf8")).toContain("Original Live A");
        expect(await readFile(path.join(candidateDir, "desktop.html"), "utf8")).toContain("Candidate B");
      }
    }
  });

  test("T6 (B3 & B4): origin being rewritten while awaiting agent refresh supersedes B instead of auto-installing B", async () => {
    const { worktreeA, initialCommit } = await setupBareGitAndWorktrees();
    const storage = path.join(worktreeA, "design");
    const paseoHome = path.join(tempRoot, "t6-home");
    const cfgAuto: DesignCanvasConfig = {
      ...DEFAULT_DESIGN_CANVAS_CONFIG,
      storageMode: "workspace",
      livingCatchupEnabled: true,
    };

    await createSampleDesign(storage, "checkout", {
      title: "Checkout",
      htmlBody: "Original Live A",
      living: { watchPaths: ["src/ui/"], reflectedCommit: initialCommit },
    });

    await writeFile(path.join(worktreeA, "src", "ui", "Button.tsx"), "export const Button = () => 'B';\n", "utf8");
    await runGit(worktreeA, ["add", "."]);
    await runGit(worktreeA, ["commit", "-m", "commit B"]);
    await runGit(worktreeA, ["push", "origin", "main"]);
    const commitB = await runGit(worktreeA, ["rev-parse", "HEAD"]);

    const startSnap = await captureDesignSnapshot(storage, "checkout");
    const candidateDirB = await resolveCandidateDir(storage, "checkout", commitB, paseoHome, "runb3");
    await writeFile(
      path.join(candidateDirB, MANIFEST_FILE),
      await readFile(path.join(storage, "checkout", MANIFEST_FILE), "utf8"),
      "utf8",
    );
    await writeFile(
      path.join(candidateDirB, "desktop.html"),
      '<!doctype html><html><head></head><body><main data-dc-id="hero">Candidate B</main></body></html>\n',
      "utf8",
    );
    await writeFile(
      path.join(candidateDirB, CANDIDATE_READY_MARKER),
      JSON.stringify({ targetCommit: commitB, completedAt: 1000 }),
      "utf8",
    );

    const checkoutDesignId_8 = (await store.readManifest(storage, "checkout")).manifest!.designId!;
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      livingState: {
        checkout: {
          status: "running",
          designId: checkoutDesignId_8,
          runId: "runb3",
          targetCommit: commitB,
          startDigest: startSnap.contentDigest,
          candidateDir: candidateDirB,
          changedPaths: ["src/ui/Button.tsx"],
          lastCheckedAt: 1000,
          lastError: null,
          backgroundAgentId: "bg-b3",
          updatedAt: Date.now(),
        },
      },
    }));

    let commitC = "";
    const fakePaseo = {
      agents: {
        ref: () => ({
          refresh: async () => {
            // Replace B with C on origin/main while checkLivingDesigns awaits agent status!
            await writeFile(path.join(worktreeA, "src", "ui", "Button.tsx"), "export const Button = () => 'C';\n", "utf8");
            await runGit(worktreeA, ["add", "."]);
            await runGit(worktreeA, ["commit", "--amend", "-m", "commit C"]);
            await runGit(worktreeA, ["push", "--force", "origin", "main"]);
            commitC = await runGit(worktreeA, ["rev-parse", "HEAD"]);
            return { agent: { status: "idle", provider: "antigravity", model: "gemini-helium" } };
          },
        }),
      },
    } as never;

    const checked = await checkLivingDesigns({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      config: cfgAuto,
      paseo: fakePaseo,
      paseoHome,
    });
    expect(commitC).toMatch(/^[a-f0-9]{40}$/);
    expect(checked.items[0]?.status).toBe("superseded");
    expect(checked.items[0]?.candidateReady).toBe(false);
    expect(checked.items[0]?.targetCommit).toBe(commitC);
    expect(await readFile(path.join(storage, "checkout", "desktop.html"), "utf8")).toContain("Original Live A");
    expect((await store.readManifest(storage, "checkout")).manifest?.living?.reflectedCommit).toBe(initialCommit);
  });

  test("T7 (B5 & NB2): absent origin tracking ref preserves valid candidate_ready, while missing marker on known target recovers", async () => {
    const { worktreeA, initialCommit } = await setupBareGitAndWorktrees();
    const storage = path.join(worktreeA, "design");
    const paseoHome = path.join(tempRoot, "t7-home");
    const cfgNoAuto: DesignCanvasConfig = {
      ...DEFAULT_DESIGN_CANVAS_CONFIG,
      storageMode: "workspace",
      livingCatchupEnabled: false,
    };

    // Use a local branch with no remote tracking ref yet so refs/remotes/origin/untracked-feature is initially absent.
    await runGit(worktreeA, ["checkout", "-b", "untracked-feature"]);
    await createSampleDesign(storage, "checkout", {
      title: "Checkout",
      htmlBody: "Original Live A",
      living: { watchPaths: ["src/ui/"], sourceRef: "untracked-feature", reflectedCommit: initialCommit },
    });

    await writeFile(path.join(worktreeA, "src", "ui", "Button.tsx"), "export const Button = () => 'B';\n", "utf8");
    await runGit(worktreeA, ["add", "."]);
    await runGit(worktreeA, ["commit", "-m", "commit B"]);
    const commitB = await runGit(worktreeA, ["rev-parse", "HEAD"]);

    const startSnap = await captureDesignSnapshot(storage, "checkout");
    const candidateDirB = await resolveCandidateDir(storage, "checkout", commitB, paseoHome, "runb5");
    await writeFile(
      path.join(candidateDirB, MANIFEST_FILE),
      await readFile(path.join(storage, "checkout", MANIFEST_FILE), "utf8"),
      "utf8",
    );
    await writeFile(
      path.join(candidateDirB, "desktop.html"),
      '<!doctype html><html><head></head><body><main data-dc-id="hero">Candidate B</main></body></html>\n',
      "utf8",
    );
    await writeFile(
      path.join(candidateDirB, CANDIDATE_READY_MARKER),
      JSON.stringify({ targetCommit: commitB, completedAt: 1000 }),
      "utf8",
    );

    const checkoutDesignId_9 = (await store.readManifest(storage, "checkout")).manifest!.designId!;
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      livingState: {
        checkout: {
          status: "candidate_ready",
          designId: checkoutDesignId_9,
          runId: "runb5",
          targetCommit: commitB,
          startDigest: startSnap.contentDigest,
          candidateDir: candidateDirB,
          changedPaths: ["src/ui/Button.tsx"],
          lastCheckedAt: 1000,
          lastError: null,
          backgroundAgentId: null,
          updatedAt: Date.now(),
        },
      },
    }));

    // Origin tracking ref is absent (originTargetSha === null): parked candidate_ready must be preserved untouched.
    const checkedOffline = await checkLivingDesigns({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      config: cfgNoAuto,
      paseoHome,
    });
    expect(checkedOffline.items[0]?.status).toBe("candidate_ready");
    expect(checkedOffline.items[0]?.candidateReady).toBe(true);
    const afterOfflineCanvas = await store.readCanvasFileStrict(storage);
    expect(afterOfflineCanvas.livingState?.checkout?.candidateDir).toBe(candidateDirB);

    // Push branch so refs/remotes/origin/untracked-feature now resolves to commitB: candidate remains intact and applyable!
    await runGit(worktreeA, ["push", "origin", "untracked-feature"]);
    const rpc = createRpcHarness(worktreeA, cfgNoAuto);
    const statusRestored = await rpc.call<{ designs: Array<{ livingCandidateReady: boolean }> }>(getSyncStatus, {
      workspaceId: rpc.workspaceId,
      slug: "checkout",
    });
    expect(statusRestored.designs[0]?.livingCandidateReady).toBe(true);

    // NB2: If marker becomes invalid on a known matching target, checkLivingDesigns falls through instead of staying stuck in candidate_ready.
    await writeFile(path.join(candidateDirB, CANDIDATE_READY_MARKER), "{corrupt", "utf8");
    const checkedCorrupt = await checkLivingDesigns({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      config: cfgNoAuto,
      paseoHome,
    });
    expect(checkedCorrupt.items[0]?.status).toBe("stale");
    expect(checkedCorrupt.items[0]?.candidateReady).toBe(false);
  });

  test("T8 (B2): concurrent ready-marker swap during install aborts without stamping mismatched reflectedCommit", async () => {
    const { worktreeA, initialCommit } = await setupBareGitAndWorktrees();
    const storage = path.join(worktreeA, "design");
    const paseoHome = path.join(tempRoot, "t8-home");

    await createSampleDesign(storage, "checkout", {
      title: "Checkout",
      htmlBody: "Original Live A",
      living: { watchPaths: ["src/ui/"], reflectedCommit: initialCommit },
    });

    await writeFile(path.join(worktreeA, "src", "ui", "Button.tsx"), "export const Button = () => 'B';\n", "utf8");
    await runGit(worktreeA, ["add", "."]);
    await runGit(worktreeA, ["commit", "-m", "commit B"]);
    const commitB = await runGit(worktreeA, ["rev-parse", "HEAD"]);
    await writeFile(path.join(worktreeA, "src", "ui", "Button.tsx"), "export const Button = () => 'C';\n", "utf8");
    await runGit(worktreeA, ["add", "."]);
    await runGit(worktreeA, ["commit", "-m", "commit C"]);
    const commitC = await runGit(worktreeA, ["rev-parse", "HEAD"]);

    const startSnap = await captureDesignSnapshot(storage, "checkout");
    const candidateDir = await resolveCandidateDir(storage, "checkout", commitB, paseoHome, "runb2");
    await writeFile(
      path.join(candidateDir, MANIFEST_FILE),
      await readFile(path.join(storage, "checkout", MANIFEST_FILE), "utf8"),
      "utf8",
    );
    await writeFile(
      path.join(candidateDir, "desktop.html"),
      '<!doctype html><html><head></head><body><main data-dc-id="hero">Candidate B</main></body></html>\n',
      "utf8",
    );
    await writeFile(
      path.join(candidateDir, CANDIDATE_READY_MARKER),
      JSON.stringify({ targetCommit: commitB, runId: "runb2", selectedArtboardIds: ["desktop"], completedAt: 1000 }),
      "utf8",
    );
    const checkoutDesignId_10 = (await store.readManifest(storage, "checkout")).manifest!.designId!;
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      livingState: {
        checkout: {
          status: "candidate_ready",
          designId: checkoutDesignId_10,
          runId: "runb2",
          targetCommit: commitB,
          startDigest: startSnap.contentDigest,
          candidateDir,
          selectedArtboardIds: ["desktop"],
          changedPaths: ["src/ui/Button.tsx"],
          lastCheckedAt: 1000,
          lastError: null,
          backgroundAgentId: null,
          updatedAt: Date.now(),
        },
      },
    }));

    // Simulate a marker + content swap from B -> C at the FINAL beforeSwap checkpoint (2nd verifyCurrentOriginSha call).
    let originChecks = 0;
    const res = await installLivingCandidate({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      slug: "checkout",
      candidateDir,
      targetCommit: commitB,
      expectedStartDigest: startSnap.contentDigest,
      paseoHome,
      verifyCurrentOriginSha: async () => {
        originChecks += 1;
        if (originChecks === 2) {
          await writeFile(
            path.join(candidateDir, "desktop.html"),
            '<!doctype html><html><head></head><body><main data-dc-id="hero">Swapped C Content</main></body></html>\n',
            "utf8",
          );
          await writeFile(
            path.join(candidateDir, CANDIDATE_READY_MARKER),
            JSON.stringify({ targetCommit: commitC, completedAt: 2000 }),
            "utf8",
          );
        }
        return commitB;
      },
    });
    expect(originChecks).toBe(2);
    expect(res.appliedCommit).toBeNull();
    expect(await readFile(path.join(storage, "checkout", "desktop.html"), "utf8")).toContain("Original Live A");
    expect((await store.readManifest(storage, "checkout")).manifest?.living?.reflectedCommit).toBe(initialCommit);
  });

  test("T9 (B1-B5 hardening): unconfirmed agent exit, null origin in lock, trailing-slash candidateDir, and incomplete manual apply never mutate the live design", async () => {
    const { worktreeA, initialCommit } = await setupBareGitAndWorktrees();
    const storage = path.join(worktreeA, "design");
    const paseoHome = path.join(tempRoot, "t9-home");
    const cfgAuto: DesignCanvasConfig = {
      ...DEFAULT_DESIGN_CANVAS_CONFIG,
      storageMode: "workspace",
      livingCatchupEnabled: true,
    };

    await createSampleDesign(storage, "checkout", {
      title: "Checkout",
      htmlBody: "Original Live A",
      living: { watchPaths: ["src/ui/"], reflectedCommit: initialCommit },
    });

    await writeFile(path.join(worktreeA, "src", "ui", "Button.tsx"), "export const Button = () => 'B';\n", "utf8");
    await runGit(worktreeA, ["add", "."]);
    await runGit(worktreeA, ["commit", "-m", "commit B"]);
    await runGit(worktreeA, ["push", "origin", "main"]);
    const commitB = await runGit(worktreeA, ["rev-parse", "HEAD"]);

    const startSnap = await captureDesignSnapshot(storage, "checkout");
    const candidateDir = await resolveCandidateDir(storage, "checkout", commitB, paseoHome, "runb9");
    await writeFile(
      path.join(candidateDir, MANIFEST_FILE),
      await readFile(path.join(storage, "checkout", MANIFEST_FILE), "utf8"),
      "utf8",
    );
    await writeFile(
      path.join(candidateDir, "desktop.html"),
      '<!doctype html><html><head></head><body><main data-dc-id="hero">Candidate B</main></body></html>\n',
      "utf8",
    );
    await writeFile(
      path.join(candidateDir, CANDIDATE_READY_MARKER),
      JSON.stringify({ targetCommit: commitB, runId: "runb9", selectedArtboardIds: ["desktop"], completedAt: 1000 }),
      "utf8",
    );

    // B3: running candidate whose agent refresh throws MUST NOT auto-install.
    const checkoutDesignId_11 = (await store.readManifest(storage, "checkout")).manifest!.designId!;
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      livingState: {
        checkout: {
          status: "running",
          designId: checkoutDesignId_11,
          runId: "runb9",
          targetCommit: commitB,
          startDigest: startSnap.contentDigest,
          candidateDir,
          selectedArtboardIds: ["desktop"],
          changedPaths: ["src/ui/Button.tsx"],
          lastCheckedAt: 1000,
          lastError: null,
          backgroundAgentId: "bg-err",
          updatedAt: Date.now(),
        },
      },
    }));
    const failingRefreshPaseo = {
      agents: {
        ref: () => ({
          refresh: async () => {
            throw new Error("daemon temporarily unreachable");
          },
        }),
      },
    } as never;
    const checkedErr = await checkLivingDesigns({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      config: cfgAuto,
      paseo: failingRefreshPaseo,
      paseoHome,
    });
    expect(checkedErr.items[0]?.status).toBe("running");
    expect(checkedErr.items[0]?.candidateReady).toBe(false);
    expect(await readFile(path.join(storage, "checkout", "desktop.html"), "utf8")).toContain("Original Live A");

    // B4: explicit candidateDir with trailing slash MUST NOT bypass running status.
    const bypassAttempt = await installLivingCandidate({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      slug: "checkout",
      candidateDir: `${candidateDir}/`,
      targetCommit: commitB,
      expectedStartDigest: startSnap.contentDigest,
      paseoHome,
    });
    expect(bypassAttempt.appliedCommit).toBeNull();
    expect(bypassAttempt.status).toBe("running");

    // B2: null origin at the FINAL beforeSwap checkpoint (2nd call) keeps candidate parked without applying.
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      livingState: {
        checkout: {
          ...c.livingState!.checkout!,
          status: "candidate_ready",
          backgroundAgentId: null,
        },
      },
    }));
    let originChecks = 0;
    const nullOriginRes = await installLivingCandidate({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      slug: "checkout",
      candidateDir,
      targetCommit: commitB,
      expectedStartDigest: startSnap.contentDigest,
      allowRunningState: true,
      verifyCurrentOriginSha: async () => {
        originChecks += 1;
        return originChecks === 1 ? commitB : null;
      },
      paseoHome,
    });
    expect(originChecks).toBe(2);
    expect(nullOriginRes.appliedCommit).toBeNull();
    expect(nullOriginRes.status).toBe("candidate_ready");
    expect(await readFile(path.join(storage, "checkout", "desktop.html"), "utf8")).toContain("Original Live A");

    // B1: running candidate with backgroundAgentId=null MUST NOT auto-install without confirmed exit.
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      livingState: {
        checkout: {
          ...c.livingState!.checkout!,
          status: "running",
          backgroundAgentId: null,
        },
      },
    }));
    const checkedNoBgId = await checkLivingDesigns({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      config: cfgAuto,
      paseoHome,
    });
    expect(checkedNoBgId.items[0]?.status).toBe("running");
    expect(checkedNoBgId.items[0]?.candidateReady).toBe(false);
    expect(await readFile(path.join(storage, "checkout", "desktop.html"), "utf8")).toContain("Original Live A");

    // B6: manual apply blocked by local edit returns blocked_by_local_changes WITHOUT mutating persisted candidate_ready,
    // while getSyncStatus dynamically derives blocked_by_local_changes for the Overwrite & Apply UI.
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      livingState: {
        checkout: {
          ...c.livingState!.checkout!,
          status: "candidate_ready",
          candidateDir,
          backgroundAgentId: null,
        },
      },
    }));
    await writeFile(
      path.join(storage, "checkout", "desktop.html"),
      '<!doctype html><html><head></head><body><main data-dc-id="hero">Local User Edit</main></body></html>\n',
      "utf8",
    );
    const rpcLocal = createRpcHarness(worktreeA, cfgAuto);
    const manualLocalRefusal = await rpcLocal.call<{ status: string; appliedCommit: string | null }>(
      applyLivingCandidate,
      {
        workspaceId: rpcLocal.workspaceId,
        slug: "checkout",
        force: false,
      },
    );
    expect(manualLocalRefusal.appliedCommit).toBeNull();
    expect(manualLocalRefusal.status).toBe("blocked_by_local_changes");
    expect((await store.readCanvasFileStrict(storage)).livingState?.checkout?.status).toBe("candidate_ready");
    const statusAfterLocalEdit = await rpcLocal.call<{
      designs: Array<{ livingStatus: string | null; livingCandidateReady: boolean }>;
    }>(getSyncStatus, {
      workspaceId: rpcLocal.workspaceId,
      slug: "checkout",
    });
    expect(statusAfterLocalEdit.designs[0]?.livingCandidateReady).toBe(true);
    expect(statusAfterLocalEdit.designs[0]?.livingStatus).toBe("blocked_by_local_changes");

    // B7: schema-valid mismatched designId AND missing designId on a candidate for a designId-bearing live design MUST report livingCandidateReady=false.
    const wrongIdDir = await resolveCandidateDir(storage, "checkout", commitB, paseoHome, "runwrongid");
    const liveManifest = (await store.readManifest(storage, "checkout")).manifest!;
    await writeFile(
      path.join(wrongIdDir, MANIFEST_FILE),
      JSON.stringify({ ...liveManifest, designId: "d-bbbbbbbbbbbb" }, null, 2),
      "utf8",
    );
    await writeFile(
      path.join(wrongIdDir, "desktop.html"),
      '<!doctype html><html><head></head><body><main data-dc-id="hero">Wrong DesignId</main></body></html>\n',
      "utf8",
    );
    await writeFile(
      path.join(wrongIdDir, CANDIDATE_READY_MARKER),
      JSON.stringify({ targetCommit: commitB, completedAt: 1000 }),
      "utf8",
    );
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      livingState: {
        checkout: {
          ...c.livingState!.checkout!,
          status: "candidate_ready",
          candidateDir: wrongIdDir,
        },
      },
    }));
    const wrongIdStatus = await rpcLocal.call<{ designs: Array<{ livingCandidateReady: boolean }> }>(getSyncStatus, {
      workspaceId: rpcLocal.workspaceId,
      slug: "checkout",
    });
    expect(wrongIdStatus.designs[0]?.livingCandidateReady).toBe(false);

    const missingIdDir = await resolveCandidateDir(storage, "checkout", commitB, paseoHome, "runnoid");
    const { designId: _omitted, ...manifestWithoutId } = liveManifest;
    await writeFile(
      path.join(missingIdDir, MANIFEST_FILE),
      JSON.stringify(manifestWithoutId, null, 2),
      "utf8",
    );
    await writeFile(
      path.join(missingIdDir, "desktop.html"),
      '<!doctype html><html><head></head><body><main data-dc-id="hero">Missing DesignId</main></body></html>\n',
      "utf8",
    );
    await writeFile(
      path.join(missingIdDir, CANDIDATE_READY_MARKER),
      JSON.stringify({ targetCommit: commitB, completedAt: 1000 }),
      "utf8",
    );
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      livingState: {
        checkout: {
          ...c.livingState!.checkout!,
          status: "candidate_ready",
          candidateDir: missingIdDir,
        },
      },
    }));
    const missingIdStatus = await rpcLocal.call<{ designs: Array<{ livingCandidateReady: boolean }> }>(getSyncStatus, {
      workspaceId: rpcLocal.workspaceId,
      slug: "checkout",
    });
    expect(missingIdStatus.designs[0]?.livingCandidateReady).toBe(false);

    // B5 (retry-exhausted stability): terminal failed state stays failed.
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      livingState: {
        checkout: {
          ...c.livingState!.checkout!,
          status: "failed",
          candidateDir: null,
          lastError: "Retry exhausted",
        },
      },
    }));
    const checkedExhausted = await checkLivingDesigns({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      config: cfgAuto,
      paseoHome,
    });
    expect(checkedExhausted.items[0]?.status).toBe("failed");
    expect((await store.readCanvasFileStrict(storage)).livingState?.checkout?.status).toBe("failed");

    // B5: incomplete candidate (missing declared artboard HTML) is NOT advertised ready, and applying it fails the run without touching the design.
    const incompleteDir = await resolveCandidateDir(storage, "checkout", commitB, paseoHome, "runinc");
    await writeFile(
      path.join(incompleteDir, MANIFEST_FILE),
      await readFile(path.join(storage, "checkout", MANIFEST_FILE), "utf8"),
      "utf8",
    );
    await writeFile(
      path.join(incompleteDir, CANDIDATE_READY_MARKER),
      JSON.stringify({ targetCommit: commitB, completedAt: 1000 }),
      "utf8",
    );
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      livingState: {
        checkout: {
          ...c.livingState!.checkout!,
          status: "candidate_ready",
          candidateDir: incompleteDir,
        },
      },
    }));
    const rpc = createRpcHarness(worktreeA, cfgAuto);
    const incStatus = await rpc.call<{ designs: Array<{ livingCandidateReady: boolean }> }>(getSyncStatus, {
      workspaceId: rpc.workspaceId,
      slug: "checkout",
    });
    expect(incStatus.designs[0]?.livingCandidateReady).toBe(false);

    const manualInc = await rpc.call<{ status: string; appliedCommit: string | null }>(applyLivingCandidate, {
      workspaceId: rpc.workspaceId,
      slug: "checkout",
    });
    expect(manualInc.appliedCommit).toBeNull();
    expect(manualInc.status).toBe("failed");
    expect((await store.readCanvasFileStrict(storage)).livingState?.checkout).toMatchObject({ status: "failed", candidateDir: null });
    expect(await readFile(path.join(storage, "checkout", "desktop.html"), "utf8")).toContain("Local User Edit");
  });

  test("T10 (B6 & B5): candidate adding new shared systems asset installs cleanly without false local-change block, and absent origin preserves exhausted failed state", async () => {
    const { worktreeA, initialCommit } = await setupBareGitAndWorktrees();
    const storage = path.join(worktreeA, "design");
    const paseoHome = path.join(tempRoot, "t10-home");
    const cfgNoAuto: DesignCanvasConfig = {
      ...DEFAULT_DESIGN_CANVAS_CONFIG,
      storageMode: "workspace",
      livingCatchupEnabled: false,
    };

    await runGit(worktreeA, ["checkout", "-b", "shared-asset-branch"]);
    await createSampleDesign(storage, "checkout", {
      title: "Checkout",
      htmlBody: "Original Live A",
      living: { watchPaths: ["src/ui/"], sourceRef: "shared-asset-branch", reflectedCommit: initialCommit },
    });
    // Live HTML references a not-yet-created shared systems asset.
    await writeFile(
      path.join(storage, "checkout", "desktop.html"),
      '<!doctype html><html><head><link rel="stylesheet" href="../systems/brand.css"></head><body><main data-dc-id="hero">Original Live A</main></body></html>\n',
      "utf8",
    );

    await writeFile(path.join(worktreeA, "src", "ui", "Button.tsx"), "export const Button = () => 'B';\n", "utf8");
    await runGit(worktreeA, ["add", "."]);
    await runGit(worktreeA, ["commit", "-m", "commit B"]);
    await runGit(worktreeA, ["push", "origin", "shared-asset-branch"]);
    const commitB = await runGit(worktreeA, ["rev-parse", "HEAD"]);

    const startSnap = await captureDesignSnapshot(storage, "checkout");
    const candidateDir = await resolveCandidateDir(storage, "checkout", commitB, paseoHome, "runshared");
    await writeFile(
      path.join(candidateDir, MANIFEST_FILE),
      await readFile(path.join(storage, "checkout", MANIFEST_FILE), "utf8"),
      "utf8",
    );
    await writeFile(
      path.join(candidateDir, "desktop.html"),
      '<!doctype html><html><head><link rel="stylesheet" href="../systems/brand.css"></head><body><main data-dc-id="hero"><img src="assets/icon.png">Candidate With Referenced Asset</main></body></html>\n',
      "utf8",
    );
    await mkdir(path.join(candidateDir, "assets"), { recursive: true });
    await writeFile(path.join(candidateDir, "assets", "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    await writeFile(
      path.join(candidateDir, CANDIDATE_READY_MARKER),
      JSON.stringify({ targetCommit: commitB, runId: "runshared", selectedArtboardIds: ["desktop"], completedAt: 1000 }),
      "utf8",
    );

    const checkoutDesignId = (await store.readManifest(storage, "checkout")).manifest!.designId!;
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      livingState: {
        checkout: {
          status: "candidate_ready",
          designId: checkoutDesignId,
          runId: "runshared",
          targetCommit: commitB,
          startDigest: startSnap.contentDigest,
          candidateDir,
          selectedArtboardIds: ["desktop"],
          changedPaths: ["src/ui/Button.tsx"],
          lastCheckedAt: 1000,
          lastError: null,
          backgroundAgentId: null,
          updatedAt: Date.now(),
        },
      },
    }));

    const rpc = createRpcHarness(worktreeA, cfgNoAuto);
    const applied = await rpc.call<{ status: string; appliedCommit: string | null }>(applyLivingCandidate, {
      workspaceId: rpc.workspaceId,
      slug: "checkout",
      expectedRunId: "runshared",
      force: false,
    });
    expect(applied.status).toBe("applied");
    expect(applied.appliedCommit).toBe(commitB);
    expect(await readFile(path.join(storage, "checkout", "desktop.html"), "utf8")).toContain("Candidate With Referenced Asset");
    expect(await readFile(path.join(storage, "checkout", "assets", "icon.png"))).toHaveLength(8);

    // B5: a failed state stays failed when origin tracking ref is absent.
    await runGit(worktreeA, ["checkout", "-b", "unpushed-retry-branch"]);
    const liveManifest = (await store.readManifest(storage, "checkout")).manifest!;
    await writeFile(
      path.join(storage, "checkout", MANIFEST_FILE),
      JSON.stringify({ ...liveManifest, living: { ...liveManifest.living!, sourceRef: "unpushed-retry-branch" } }, null, 2),
      "utf8",
    );
    await store.updateCanvasMetadata(storage, (c) => ({
      ...c,
      livingState: {
        checkout: {
          status: "failed",
          designId: checkoutDesignId,
          runId: null,
          targetCommit: commitB,
          startDigest: null,
          candidateDir: null,
          changedPaths: ["src/ui/Button.tsx"],
          lastCheckedAt: 1000,
          lastError: "Exhausted retries",
          backgroundAgentId: null,
          updatedAt: Date.now(),
        },
      },
    }));
    const checkedMissingOrigin = await checkLivingDesigns({
      storageRoot: storage,
      workspaceRoot: worktreeA,
      config: cfgNoAuto,
      paseoHome,
    });
    expect(checkedMissingOrigin.items[0]?.status).toBe("failed");
    expect(checkedMissingOrigin.items[0]?.targetCommit).toBe(commitB);
    const afterMissingOrigin = await store.readCanvasFileStrict(storage);
    expect(afterMissingOrigin.livingState?.checkout?.status).toBe("failed");
    expect(afterMissingOrigin.livingState?.checkout?.targetCommit).toBe(commitB);
  });
});
