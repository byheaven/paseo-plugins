import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, jest, setSystemTime, test } from "bun:test";
import { LockOwnershipLostError, LockTimeoutError, withCrossProcessLock } from "../server/fs-lock";
import { type CommandRunner, defaultCommandRunner } from "../server/github-guard";
import {
  clearRemoteRepoIndexCache,
  deleteRemoteDesignBundle,
  readRemoteDesignCover,
  syncWorkspaceDesigns,
} from "../server/github-sync";
import { buildHomeIndex, clearHomeIndexCaches } from "../server/home-index";
import { checkLivingDesigns, discardLivingCandidate, persistLivingState, undoLivingRefresh } from "../server/living";
import { inspectLivingRecapture, startLivingRecapture } from "../server/living-recapture";
import { resolveStorageLocation } from "../server/paths";
import { publishPrDecisionCard } from "../server/pr-card";
import * as store from "../server/store";
import {
  BundleValidationError,
  captureDesignSnapshot,
  installBundleAtomically,
} from "../server/sync-bundle";
import type { PaseoApi } from "../server/workspace";
import { DEFAULT_DESIGN_CANVAS_CONFIG, type DesignCanvasConfig } from "../shared/settings";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  return stdout.trim();
}

function makePrivateRunner(originBareDir: string, nameWithOwner: string, repoNodeId = "R_test"): CommandRunner {
  const repoUrl = `https://github.com/${nameWithOwner}.git`;
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  return {
    async run(cmd, args, opts) {
      if (cmd === "gh") {
        if (args[0] === "repo" && args[1] === "view") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              isPrivate: true,
              visibility: "PRIVATE",
              nameWithOwner,
              id: repoNodeId,
            }),
            stderr: "",
          };
        }
        if (args[0] === "pr" && args[1] === "view") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              number: 1,
              title: "Test PR",
              url: `https://github.com/${nameWithOwner}/pull/1`,
              headRefName: "feat/card",
              baseRefName: "main",
              state: "OPEN",
            }),
            stderr: "",
          };
        }
        if (args[0] === "api") {
          if (args.some((a) => a.includes("/comments")) && !args.includes("POST") && !args.includes("PATCH")) {
            return { exitCode: 0, stdout: "[]", stderr: "" };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              id: 101,
              node_id: repoNodeId,
              private: true,
              visibility: "private",
              default_branch: "main",
              full_name: nameWithOwner,
              html_url: `https://github.com/${nameWithOwner}/pull/1#issuecomment-101`,
            }),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      const mapped = args.map((arg) => (arg === repoUrl ? originBareDir : arg));
      const res = await defaultCommandRunner.run(cmd, mapped, { ...opts, env: { ...env, ...opts?.env } });
      if (cmd === "git" && args.includes("get-url") && res.exitCode === 0) {
        return {
          ...res,
          stdout: res.stdout
            .split(/\r?\n/)
            .map((line) => (line.trim() === originBareDir ? repoUrl : line))
            .join("\n"),
        };
      }
      return res;
    },
    async runBuffer(cmd, args, opts) {
      const mapped = args.map((arg) => (arg === repoUrl ? originBareDir : arg));
      return defaultCommandRunner.runBuffer(cmd, mapped, { ...opts, env: { ...env, ...opts?.env } });
    },
  };
}

function makeSimpleDesign(slug: string, designId: string, body: string): Map<string, Buffer> {
  return new Map<string, Buffer>([
    [
      "design.json",
      Buffer.from(
        JSON.stringify({
          version: 1,
          designId,
          title: slug,
          kind: "prototype",
          artboards: [{ id: "home", title: "Home", file: "home.html", width: 800, height: 600 }],
        }),
      ),
    ],
    ["home.html", Buffer.from(body)],
  ]);
}

const VALID_PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32, 0x42),
]);

let tempRoot: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), "dc-sec-regress-"));
  clearRemoteRepoIndexCache();
});

afterEach(async () => {
  jest.useRealTimers();
  setSystemTime();
  await rm(tempRoot, { recursive: true, force: true });
});

function useLockClock() {
  // Create the I/O watchdog first so it cannot count as a virtual retry.
  const signal = AbortSignal.timeout(2_000);
  jest.useFakeTimers();
  return async () => {
    while (jest.getTimerCount() === 0) await setImmediate(undefined, { signal });
  };
}

describe("paseo-design-canvas security & concurrency regressions (DC-1..DC-8, DC-13a)", () => {
  test("DC-1 (P0): installBundleAtomically blocks intermediate symlink traversal on .shared/ read and overwrite", async () => {
    const storageRoot = path.join(tempRoot, "storage");
    const outsideDir = path.join(tempRoot, "outside");
    await mkdir(storageRoot, { recursive: true });
    await mkdir(path.join(outsideDir, "nested"), { recursive: true });
    await writeFile(path.join(outsideDir, "tokens.css"), "SECRET_OUTSIDE");
    await writeFile(path.join(outsideDir, "nested", "deep.css"), "SECRET_DEEP");
    await symlink(outsideDir, path.join(storageRoot, "systems"));

    const files = makeSimpleDesign("demo", "d-dc1demo1", "<!doctype html><body>demo</body>");
    files.set(".shared/systems/tokens.css", Buffer.from("OVERWRITTEN_BY_BUNDLE"));

    await expect(
      installBundleAtomically(storageRoot, "demo", files, {
        mode: "create-new",
        allowOverwriteShared: true,
      }),
    ).rejects.toThrow(/symlink/i);
    expect(await readFile(path.join(outsideDir, "tokens.css"), "utf8")).toBe("SECRET_OUTSIDE");

    // Also block identical-bytes read and nested intermediate symlinks when allowOverwriteShared is false.
    const sameBytesFiles = makeSimpleDesign("demo2", "d-dc1demo2", "<!doctype html><body>demo2</body>");
    sameBytesFiles.set(".shared/systems/nested/deep.css", Buffer.from("SECRET_DEEP"));
    await expect(
      installBundleAtomically(storageRoot, "demo2", sameBytesFiles, {
        mode: "create-new",
        allowOverwriteShared: false,
      }),
    ).rejects.toThrow(/symlink/i);
    expect(await readFile(path.join(outsideDir, "nested", "deep.css"), "utf8")).toBe("SECRET_DEEP");
  });

  test("DC-3: withCrossProcessLock never races renewTimer against release to clobber next holder", async () => {
    // Use a symlink alias so p1 and p2 bypass the single-process map (simulating competing OS processes),
    // and deterministically pause p1's renewal right between owner-read and owner-write while p1 releases.
    const lockDirA = path.join(tempRoot, "race.lock");
    const linkDir = path.join(tempRoot, "race-alias");
    await symlink(tempRoot, linkDir);
    const lockDirB = path.join(linkDir, "race.lock");

    let renewPaused!: () => void;
    const renewEntered = new Promise<void>((r) => { renewPaused = r; });
    let allowRenewWrite!: () => void;
    const renewGate = new Promise<void>((r) => { allowRenewWrite = r; });
    let p2Acquired = false;

    const p1 = withCrossProcessLock(
      lockDirA,
      async () => {
        await renewEntered;
      },
      {
        renewMs: 5,
        waitMs: 1000,
        pollMs: 5,
        staleMs: 60_000,
        onBeforeRenewWrite: async () => {
          renewPaused();
          await renewGate;
        },
      },
    );

    await renewEntered;
    const waitForLockRetry = useLockClock();
    const p2 = withCrossProcessLock(
      lockDirB,
      async (assertHeld) => {
        p2Acquired = true;
        await assertHeld();
      },
      { renewMs: 50, waitMs: 1000, pollMs: 5, staleMs: 60_000 },
    );

    // A scheduled retry proves p2 actually encountered the held lock.
    await waitForLockRetry();
    expect(p2Acquired).toBe(false);

    allowRenewWrite();
    await p1;
    await jest.advanceTimersToNextTimerAsync();
    await p2;
    expect(p2Acquired).toBe(true);

    // Lock directory must be cleanly removed (no stale lock left behind blocking p3).
    await withCrossProcessLock(
      lockDirA,
      async (assertHeld) => {
        await assertHeld();
      },
      { renewMs: 50, waitMs: 500, pollMs: 5, staleMs: 60_000 },
    );
  });

  test("DC-4: publishPrDecisionCard PNG cover verifies cleanly through readRemoteDesignCover(asImage: true)", async () => {
    const origin = path.join(tempRoot, "origin.git");
    const work = path.join(tempRoot, "work");
    const paseoHome = path.join(tempRoot, "paseo-home");
    const storage = path.join(paseoHome, "design-canvas", "ws-card");
    await mkdir(origin, { recursive: true });
    await mkdir(work, { recursive: true });
    await git(origin, ["init", "--bare", "-b", "main"]);
    await git(work, ["init", "-b", "main"]);
    await writeFile(path.join(work, "README.md"), "# test\n");
    await git(work, ["add", "."]);
    await git(work, ["commit", "-m", "init"]);
    await git(work, ["remote", "add", "origin", origin]);
    await git(work, ["push", "-u", "origin", "main"]);
    await git(work, ["remote", "set-url", "origin", "https://github.com/acme/dc4.git"]);

    await mkdir(path.join(storage, "card"), { recursive: true });
    await writeFile(
      path.join(storage, "card", "design.json"),
      JSON.stringify({
        version: 1,
        designId: "d-dc4card1",
        title: "Card",
        kind: "prototype",
        artboards: [{ id: "home", title: "Home", file: "home.html", width: 800, height: 600 }],
      }),
    );
    await writeFile(path.join(storage, "card", "app.js"), "console.log('hi');");
    await writeFile(path.join(storage, "card", "fav.png"), VALID_PNG);
    await writeFile(
      path.join(storage, "card", "home.html"),
      '<!doctype html><html><head><link rel="icon" href="fav.png"></head><body><h1>Card</h1><script src="app.js"></script></body></html>',
    );

    const runner = makePrivateRunner(origin, "acme/dc4", "R_dc4");
    const config: DesignCanvasConfig = { ...DEFAULT_DESIGN_CANVAS_CONFIG, githubSyncEnabled: true };
    const published = await publishPrDecisionCard({
      storageRoot: storage,
      workspaceRoot: work,
      slug: "card",
      prNumber: 1,
      config,
      paseoHome,
      runner,
      renderPng: async ({ width, height }) => ({ png: VALID_PNG, width, height, scale: 1 }),
    });
    expect(published.commit).toBeTruthy();

    const imgCover = await readRemoteDesignCover("acme/dc4", "card", {
      paseoHome,
      runner,
      asImage: true,
      repoNodeId: "R_dc4",
    });
    expect(imgCover.dataUrl).toBe(`data:image/png;base64,${VALID_PNG.toString("base64")}`);

    const webCover = await readRemoteDesignCover("acme/dc4", "card", {
      paseoHome,
      runner,
      asImage: false,
      repoNodeId: "R_dc4",
    });
    expect(webCover.cover?.html).not.toContain("<script");
  });

  test("DC-5: captureDesignSnapshot propagates BundleValidationError from inlineHtml when shared asset exceeds bundle budget", async () => {
    const storage = path.join(tempRoot, "dc5-storage");
    await mkdir(path.join(storage, "demo", "assets"), { recursive: true });
    await mkdir(path.join(storage, "systems"), { recursive: true });
    await writeFile(
      path.join(storage, "demo", "design.json"),
      JSON.stringify({
        version: 1,
        designId: "d-dc5demo1",
        title: "DC5",
        kind: "prototype",
        artboards: [{ id: "home", title: "Home", file: "home.html", width: 800 }],
      }),
    );
    await writeFile(
      path.join(storage, "demo", "home.html"),
      '<!doctype html><body><img src="../systems/shared.png"></body>',
    );
    // 17 MB inside design + 5 MB shared asset (under 8 MB per-asset cap, over 20 MB total bundle cap).
    await writeFile(path.join(storage, "demo", "assets", "big.bin"), Buffer.alloc(17 * 1024 * 1024, 1));
    await writeFile(path.join(storage, "systems", "shared.png"), Buffer.alloc(5 * 1024 * 1024, 2));

    await expect(captureDesignSnapshot(storage, "demo")).rejects.toThrow(BundleValidationError);
  });

  test("DC-6 & DC-7: syncWorkspaceDesigns persists pulled baselines across non_fast_forward retry, and deleteRemoteDesignBundle fails closed without local syncState", async () => {
    const origin = path.join(tempRoot, "dc67-origin.git");
    const workA = path.join(tempRoot, "workA");
    const workB = path.join(tempRoot, "workB");
    const workFresh = path.join(tempRoot, "workFresh");
    const paseoHomeA = path.join(tempRoot, "dc67-home-a");
    const paseoHomeB = path.join(tempRoot, "dc67-home-b");
    const paseoHomeFresh = path.join(tempRoot, "dc67-home-fresh");
    const storageA = path.join(paseoHomeA, "design-canvas", "ws-a");
    const storageB = path.join(paseoHomeB, "design-canvas", "ws-b");
    const storageFresh = path.join(paseoHomeFresh, "design-canvas", "ws-fresh");

    await mkdir(origin, { recursive: true });
    await git(origin, ["init", "--bare", "-b", "main"]);
    for (const w of [workA, workB, workFresh]) {
      await mkdir(w, { recursive: true });
    }
    await git(workA, ["init", "-b", "main"]);
    await writeFile(path.join(workA, "README.md"), "# sync\n");
    await git(workA, ["add", "."]);
    await git(workA, ["commit", "-m", "init"]);
    await git(workA, ["remote", "add", "origin", origin]);
    await git(workA, ["push", "-u", "origin", "main"]);
    await git(tempRoot, ["clone", origin, workB]);
    await git(tempRoot, ["clone", origin, workFresh]);
    for (const w of [workA, workB, workFresh]) {
      await git(w, ["remote", "set-url", "origin", "https://github.com/acme/dc67.git"]);
    }

    const baseRunner = makePrivateRunner(origin, "acme/dc67", "R_dc67");
    const config: DesignCanvasConfig = { ...DEFAULT_DESIGN_CANVAS_CONFIG, githubSyncEnabled: true };

    await installBundleAtomically(storageA, "alpha", makeSimpleDesign("alpha", "d-alpha01", "<!doctype html><body>A-B0</body>"), {
      mode: "create-new",
    });
    await installBundleAtomically(storageA, "beta", makeSimpleDesign("beta", "d-beta001", "<!doctype html><body>B-B0</body>"), {
      mode: "create-new",
    });
    await syncWorkspaceDesigns({ storageRoot: storageA, workspaceRoot: workA, config, paseoHome: paseoHomeA, runner: baseRunner });
    await syncWorkspaceDesigns({ storageRoot: storageB, workspaceRoot: workB, config, paseoHome: paseoHomeB, runner: baseRunner });

    // wsB pushes alpha -> R1.
    await writeFile(path.join(storageB, "alpha", "home.html"), "<!doctype html><body>A-R1</body>");
    const syncB1 = await syncWorkspaceDesigns({ storageRoot: storageB, workspaceRoot: workB, config, paseoHome: paseoHomeB, runner: baseRunner });
    const commitR1 = syncB1.remoteCommit!;

    // wsA edits ONLY beta. Before wsA's first push completes, inject wsB pushing alpha -> R2 so wsA hits non_fast_forward.
    await writeFile(path.join(storageA, "beta", "home.html"), "<!doctype html><body>B-LOCAL</body>");
    let injected = false;
    const racingRunner: CommandRunner = {
      async run(cmd, args, opts) {
        if (!injected && cmd === "git" && args.includes("push")) {
          injected = true;
          await writeFile(path.join(storageB, "alpha", "home.html"), "<!doctype html><body>A-R2</body>");
          await syncWorkspaceDesigns({ storageRoot: storageB, workspaceRoot: workB, config, paseoHome: paseoHomeB, runner: baseRunner });
        }
        return baseRunner.run(cmd, args, opts);
      },
      runBuffer: baseRunner.runBuffer,
    };

    const syncA = await syncWorkspaceDesigns({ storageRoot: storageA, workspaceRoot: workA, config, paseoHome: paseoHomeA, runner: racingRunner });
    expect(injected).toBe(true);
    const alphaOutcome = syncA.results.find((r) => r.slug === "alpha");
    const betaOutcome = syncA.results.find((r) => r.slug === "beta");
    expect(alphaOutcome?.action).toBe("pulled");
    expect(betaOutcome?.action).toBe("pushed");
    expect(await readFile(path.join(storageA, "alpha", "home.html"), "utf8")).toBe("<!doctype html><body>A-R2</body>");

    // DC-7: fresh workspace (no local syncState/baseContentDigest) passing stale expectedRemoteCommit=commitR1
    // MUST fail closed instead of deleting alpha R2!
    await store.initCanvas(storageFresh);
    await expect(
      deleteRemoteDesignBundle({
        storageRoot: storageFresh,
        workspaceRoot: workFresh,
        config,
        slug: "alpha",
        expectedRemoteCommit: commitR1,
        paseoHome: paseoHomeFresh,
        runner: baseRunner,
      }),
    ).rejects.toThrow(/changed since commit/i);

    // Positive control: deleting beta with expectedRemoteCommit = commit after beta push (when only gamma changes later) succeeds.
    await installBundleAtomically(storageB, "gamma", makeSimpleDesign("gamma", "d-gamma01", "<!doctype html><body>G-1</body>"), {
      mode: "create-new",
    });
    const commitBeforeGamma = syncA.remoteCommit!;
    await syncWorkspaceDesigns({ storageRoot: storageB, workspaceRoot: workB, config, paseoHome: paseoHomeB, runner: baseRunner });
    const deletedBeta = await deleteRemoteDesignBundle({
      storageRoot: storageFresh,
      workspaceRoot: workFresh,
      config,
      slug: "beta",
      expectedRemoteCommit: commitBeforeGamma,
      paseoHome: paseoHomeFresh,
      runner: baseRunner,
    });
    expect(deletedBeta.deleted).toBe(true);
  }, 15_000);

  test("DC-8: ambiguous sending reservation never reuses dead/archived agents, clears policy violations, and preserves startedAt", async () => {
    const repoDir = path.join(tempRoot, "dc8-repo");
    const paseoHome = path.join(tempRoot, "dc8-home");
    const storageRoot = path.join(paseoHome, "design-canvas", "ws-dc8");
    await mkdir(repoDir, { recursive: true });
    await git(repoDir, ["init", "-b", "main"]);
    await mkdir(path.join(repoDir, "src"), { recursive: true });
    await writeFile(path.join(repoDir, "src", "app.ts"), "export const v = 1;\n");
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "c1"]);
    const c1 = await git(repoDir, ["rev-parse", "HEAD"]);
    await writeFile(path.join(repoDir, "src", "app.ts"), "export const v = 2;\n");
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "c2"]);
    const c2 = await git(repoDir, ["rev-parse", "HEAD"]);

    await mkdir(path.join(storageRoot, "shot", "assets"), { recursive: true });
    await writeFile(path.join(storageRoot, "shot", "assets", "screen.png"), VALID_PNG);
    await writeFile(
      path.join(storageRoot, "shot", "screen.html"),
      '<!doctype html><body><img src="assets/screen.png" width="1280" height="720"></body>',
    );
    await writeFile(
      path.join(storageRoot, "shot", "design.json"),
      JSON.stringify({
        version: 1,
        designId: "d-dc8shot1",
        title: "Shot",
        kind: "prototype",
        artboards: [{ id: "screen", title: "Screen", file: "screen.html", width: 1280, height: 720 }],
        living: { version: 1, enabled: true, watchPaths: ["src"], reflectedCommit: c1, sourceRef: "main" },
      }),
    );

    const nowMs = 1_750_000_000_000;
    const oldStartedAt = nowMs - 120_000;
    await store.initCanvas(storageRoot, { workspaceId: "ws-dc8", workspaceRoot: repoDir });
    const shotManifest = (await store.readManifest(storageRoot, "shot")).manifest!;
    await store.recordLivingAuth(storageRoot, "shot", {
      authorized: true,
      repositoryId: null,
      repoNodeId: null,
      designId: shotManifest.designId ?? null,
      livingConfigHash: store.computeLivingConfigHash(shotManifest.living!, shotManifest.livingScopes),
      authorizedAt: oldStartedAt,
      source: "local_tool",
    });
    const canvasPath = path.join(storageRoot, "canvas.json");

    const writeResv = async (agentId: string, model = "gemini-3-flash") => {
      const cur = JSON.parse(await readFile(canvasPath, "utf8"));
      cur.livingState = {
        shot: {
          status: "stale",
          updatedAt: oldStartedAt,
          recaptureReservation: {
            phase: "sending",
            runId: "run-old",
            messageId: "msg-old",
            agentId,
            targetCommit: c2,
            targetSource: "head",
            targetBranch: "main",
            artboardIds: ["screen"],
            designId: "d-dc8shot1",
            workspaceId: "ws-dc8",
            requestedModel: { provider: `antigravity/${model}`, isRoute: false },
            resolvedModel: `antigravity/${model}`,
            startedAt: oldStartedAt,
            updatedAt: oldStartedAt,
          },
        },
      };
      await writeFile(canvasPath, JSON.stringify(cur, null, 2));
    };

    // Subcase A: dead/archived agent accepted the prompt earlier -> startLivingRecapture MUST NOT reuse it.
    await writeResv("ag-dead");
    let createdCount = 0;
    const agents = new Map<string, Record<string, unknown>>([
      [
        "ag-dead",
        {
          id: "ag-dead",
          workspaceId: "ws-dc8",
          provider: "antigravity",
          model: "gemini-3-flash",
          status: "failed",
          archivedAt: "2026-01-01T00:00:00Z",
          background: true,
          labels: { "design-canvas/living-recapture": "true" },
        },
      ],
    ]);
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "antigravity",
              enabled: true,
              models: [{ id: "gemini-3-flash", label: "Gemini 3 Flash", isDefault: true }],
            },
          ],
        }),
      },
      workspaces: {
        ref: (wsId: string) => ({
          refresh: async () => ({ id: wsId, workspaceDirectory: repoDir, archivingAt: null }),
          agents: {
            create: async (req: { config?: { provider?: string }; background?: boolean; labels?: Record<string, string> }) => {
              createdCount += 1;
              const id = `ag-fresh-${createdCount}`;
              const [prov, mod] = String(req.config?.provider ?? "antigravity/gemini-3-flash").split("/");
              agents.set(id, {
                id,
                workspaceId: wsId,
                provider: prov || "antigravity",
                model: mod || "gemini-3-flash",
                status: "idle",
                background: Boolean(req.background),
                labels: { ...(req.labels ?? {}) },
              });
              return {
                id,
                current: () => agents.get(id) ?? null,
                refresh: async () => ({ agent: agents.get(id) }),
                send: async () => {
                  agents.get(id)!.status = "running";
                },
                archive: async () => {
                  agents.get(id)!.archivedAt = new Date().toISOString();
                },
              };
            },
          },
        }),
      },
      agents: {
        ref: (id: string) => ({
          id,
          current: () => agents.get(id) ?? null,
          refresh: async () => ({ agent: agents.get(id) ?? null }),
          send: async () => {
            const rec = agents.get(id);
            if (rec) rec.status = "running";
          },
          archive: async () => {
            const rec = agents.get(id);
            if (rec) rec.archivedAt = new Date().toISOString();
          },
          timeline: {
            refetch: async () => ({ entries: [{ item: { text: "msg-old run-old" } }] }),
          },
        }),
      },
    } as unknown as PaseoApi;

    const started = await startLivingRecapture({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: "ws-dc8",
      slug: "shot",
      artboardIds: ["screen"],
      config: { ...DEFAULT_DESIGN_CANVAS_CONFIG, livingCatchupEnabled: true },
      paseo: mockPaseo,
      paseoHome,
      now: () => nowMs,
    });
    expect(started.reused).toBe(false);
    expect(started.agentId).toBe("ag-fresh-1");

    // Subcase A2: policyViolation clears recaptureReservation after archive so subsequent calls do not wedge.
    await writeResv("ag-opus");
    agents.set("ag-opus", {
      id: "ag-opus",
      workspaceId: "ws-dc8",
      provider: "claude",
      model: "claude-opus-5-6",
      status: "running",
      background: true,
      labels: { "design-canvas/living-recapture": "true" },
    });
    await expect(
      startLivingRecapture({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: "ws-dc8",
        slug: "shot",
        artboardIds: ["screen"],
        config: { ...DEFAULT_DESIGN_CANVAS_CONFIG, livingCatchupEnabled: true },
        paseo: mockPaseo,
        paseoHome,
        now: () => nowMs,
      }),
    ).rejects.toThrow(/policy violation/i);
    const canvasAfterPolicy = JSON.parse(await readFile(canvasPath, "utf8"));
    expect(canvasAfterPolicy.livingState.shot.recaptureReservation).toBeNull();

    // Subcase B: checkLivingDesigns preserves resv.startedAt as sentAt so old idle agent is stopped, not in a fresh grace window.
    await writeResv("ag-idle");
    agents.set("ag-idle", {
      id: "ag-idle",
      workspaceId: "ws-dc8",
      provider: "antigravity",
      model: "gemini-3-flash",
      status: "idle",
      background: true,
      labels: { "design-canvas/living-recapture": "true" },
    });
    await checkLivingDesigns({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: "ws-dc8",
      slug: "shot",
      config: { ...DEFAULT_DESIGN_CANVAS_CONFIG, livingCatchupEnabled: true },
      paseo: mockPaseo,
      paseoHome,
      now: () => nowMs,
    });
    const canvasAfterCheck = JSON.parse(await readFile(canvasPath, "utf8"));
    const promoted = canvasAfterCheck.livingState.shot.recapture;
    expect(promoted?.sentAt).toBe(oldStartedAt);

    const inspected = await inspectLivingRecapture({
      recapture: promoted,
      artboards: [
        {
          artboardId: "screen",
          title: "Screen",
          file: "screen.html",
          kind: "screenshot",
          status: "stale",
          reflectedCommit: c1,
          watchPaths: ["src"],
          sharedWatchPaths: [],
          uiChangedPaths: ["src/app.ts"],
          sharedChangedPaths: [],
          openComments: 0,
        },
      ],
      designId: "d-dc8shot1",
      workspaceId: "ws-dc8",
      paseo: mockPaseo,
      nowMs,
    });
    expect(inspected?.active).toBe(false);
    expect(inspected?.state).toBe("stopped");
  });

  test("DC-13a: undoLivingRefresh preserves untouched artboards' newer reflectedCommit", async () => {
    const paseoHome = path.join(tempRoot, "dc13-home");
    const storageRoot = path.join(paseoHome, "design-canvas", "ws-dc13");
    const slug = "multi";
    const c1 = "1".repeat(40);
    const c2 = "2".repeat(40);
    await mkdir(path.join(storageRoot, slug), { recursive: true });
    await writeFile(path.join(storageRoot, slug, "home.html"), "<!doctype html><body>home-v2</body>");
    await writeFile(path.join(storageRoot, slug, "about.html"), "<!doctype html><body>about-v2</body>");
    await writeFile(
      path.join(storageRoot, slug, "design.json"),
      JSON.stringify({
        version: 1,
        designId: "d-dc13mul1",
        title: "Multi",
        kind: "prototype",
        artboards: [
          { id: "home", title: "Home", file: "home.html", width: 1200 },
          { id: "about", title: "About", file: "about.html", width: 1200 },
        ],
        living: { version: 1, enabled: true, watchPaths: ["src"], reflectedCommit: c2 },
      }),
    );

    const snap = await captureDesignSnapshot(storageRoot, slug);
    const { createHash } = await import("node:crypto");
    const sha = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

    const undoDir = path.join(paseoHome, "design-canvas-candidates", "undo-dc13");
    await mkdir(undoDir, { recursive: true });
    await writeFile(path.join(undoDir, "home.html"), "<!doctype html><body>home-v1</body>");
    await writeFile(
      path.join(undoDir, "undo.json"),
      JSON.stringify({
        replaced: { "home.html": sha(snap.files.get("home.html")!) },
        added: {},
        baselines: { designReflectedCommit: c1, artboards: { home: c1 } },
        targetCommit: c2,
      }),
    );

    await store.initCanvas(storageRoot, { workspaceId: "ws-dc13" });
    const canvasPath = path.join(storageRoot, "canvas.json");
    const canvas = JSON.parse(await readFile(canvasPath, "utf8"));
    canvas.livingState = {
      [slug]: {
        status: "fresh",
        updatedAt: Date.now(),
        undo: { runId: "r-undo", dir: undoDir, at: Date.now() },
      },
    };
    await writeFile(canvasPath, JSON.stringify(canvas, null, 2));

    await undoLivingRefresh({ storageRoot, slug, runId: "r-undo", paseoHome });

    const afterManifest = (await store.readManifest(storageRoot, slug)).manifest!;
    expect(await readFile(path.join(storageRoot, slug, "home.html"), "utf8")).toBe("<!doctype html><body>home-v1</body>");
    // Home reverts to c1, while untouched `about` MUST stay pinned at c2!
    const aboutBaseline = afterManifest.livingScopes?.artboards?.about?.reflectedCommit ?? afterManifest.living?.reflectedCommit;
    expect(aboutBaseline).toBe(c2);
  });

  test("DC-14: publishPrDecisionCard rejects incomplete designs instead of pushing a broken remote bundle", async () => {
    const origin = path.join(tempRoot, "dc14-origin.git");
    const work = path.join(tempRoot, "dc14-work");
    const paseoHome = path.join(tempRoot, "dc14-home");
    const storage = path.join(paseoHome, "design-canvas", "ws-incomplete");
    await mkdir(origin, { recursive: true });
    await mkdir(work, { recursive: true });
    await git(origin, ["init", "--bare", "-b", "main"]);
    await git(work, ["init", "-b", "main"]);
    await writeFile(path.join(work, "README.md"), "# test\n");
    await git(work, ["add", "."]);
    await git(work, ["commit", "-m", "init"]);
    await git(work, ["remote", "add", "origin", origin]);
    await git(work, ["push", "-u", "origin", "main"]);
    await git(work, ["remote", "set-url", "origin", "https://github.com/acme/dc14.git"]);

    await mkdir(path.join(storage, "half-written"), { recursive: true });
    await writeFile(
      path.join(storage, "half-written", "design.json"),
      JSON.stringify({
        version: 1,
        designId: "d-dc14inc1",
        title: "Half Written",
        kind: "prototype",
        artboards: [
          { id: "home", title: "Home", file: "home.html", width: 800, height: 600 },
          { id: "detail", title: "Detail", file: "detail.html", width: 800, height: 600 },
        ],
      }),
    );
    await writeFile(path.join(storage, "half-written", "home.html"), "<!doctype html><body>Home</body>");

    const runner = makePrivateRunner(origin, "acme/dc14", "R_dc14");
    const config: DesignCanvasConfig = { ...DEFAULT_DESIGN_CANVAS_CONFIG, githubSyncEnabled: true };
    await expect(
      publishPrDecisionCard({
        storageRoot: storage,
        workspaceRoot: work,
        slug: "half-written",
        prNumber: 1,
        config,
        paseoHome,
        runner,
        renderPng: async ({ width, height }) => ({ png: VALID_PNG, width, height, scale: 1 }),
      }),
    ).rejects.toThrow(/incomplete|detail\.html/i);

    const remoteRefs = await git(origin, ["for-each-ref", "refs/heads/design-canvas"]);
    expect(remoteRefs).toBe("");
  });

  test("DC-15: withCrossProcessLock renewal and release never clobber a peer that reclaimed a stale lock", async () => {
    const lockDirA = path.join(tempRoot, "reclaim-race.lock");
    const aliasDir = path.join(tempRoot, "reclaim-alias");
    await symlink(tempRoot, aliasDir);
    const lockDirB = path.join(aliasDir, "reclaim-race.lock");
    const ownerFile = path.join(lockDirA, "owner.json");

    let renewPaused!: () => void;
    const renewEntered = new Promise<void>((resolve) => {
      renewPaused = resolve;
    });
    let allowRenewWrite!: () => void;
    const renewGate = new Promise<void>((resolve) => {
      allowRenewWrite = resolve;
    });
    let releaseP1Task!: () => void;
    const p1TaskGate = new Promise<void>((resolve) => {
      releaseP1Task = resolve;
    });
    let p2Acquired!: () => void;
    const p2Ready = new Promise<void>((resolve) => {
      p2Acquired = resolve;
    });
    let releaseP2Task!: () => void;
    const p2TaskGate = new Promise<void>((resolve) => {
      releaseP2Task = resolve;
    });

    let p1AssertHeldErr: unknown = null;
    const p1 = withCrossProcessLock(
      lockDirA,
      async (assertHeld) => {
        await renewEntered;
        await p1TaskGate;
        try {
          await assertHeld();
        } catch (err) {
          p1AssertHeldErr = err;
        }
      },
      {
        staleMs: 40,
        renewMs: 10,
        waitMs: 2_000,
        pollMs: 5,
        onBeforeRenewWrite: async () => {
          renewPaused();
          await renewGate;
        },
      },
    );

    await renewEntered;
    // Expire the lease while p1 is paused before renewing.
    setSystemTime(Date.now() + 70);

    let p2OwnerToken = "";
    const p2 = withCrossProcessLock(
      lockDirB,
      async (assertHeld) => {
        const owner = JSON.parse(await readFile(ownerFile, "utf8")) as { token: string };
        p2OwnerToken = owner.token;
        p2Acquired();
        await p2TaskGate;
        await assertHeld();
      },
      { staleMs: 40, renewMs: 500, waitMs: 2_000, pollMs: 5 },
    );

    await p2Ready;
    // Let p1 resume its stale renewal and exit its task while p2 still holds the lock.
    allowRenewWrite();
    releaseP1Task();
    await p1;

    expect(p1AssertHeldErr).toBeInstanceOf(LockOwnershipLostError);
    // p2's lock directory and owner token MUST remain completely intact!
    const liveOwner = JSON.parse(await readFile(ownerFile, "utf8")) as { token: string };
    expect(liveOwner.token).toBe(p2OwnerToken);

    releaseP2Task();
    await p2;
  });

  test("a live reclaim mutex survives a competing writer's deadline", async () => {
    const lock = path.join(tempRoot, "publish.lock");
    const mutex = `${lock}.reclaim.lock`;
    await mkdir(mutex);
    const waitForLockRetry = useLockClock();
    const owner = JSON.stringify({ pid: process.pid, token: "peer", updatedAt: Date.now() });
    const file = path.join(mutex, "owner.json");
    await writeFile(file, owner);
    const attempt = withCrossProcessLock(lock, async () => "published", { waitMs: 10 });
    await waitForLockRetry();
    const rejected = expect(attempt).rejects.toBeInstanceOf(LockTimeoutError);
    await jest.advanceTimersByTimeAsync(10);
    await rejected;
    expect(await readFile(file, "utf8")).toBe(owner);
  });

  test("an ownerless reclaim directory left past its grace period can be reclaimed", async () => {
    const lock = path.join(tempRoot, "publish.lock");
    const mutex = `${lock}.reclaim.lock`;
    await mkdir(mutex);
    const abandoned = new Date(Date.now() - 60_000);
    await utimes(mutex, abandoned, abandoned);
    const result = await withCrossProcessLock(lock, async (assertHeld) => {
      await assertHeld();
      return "published";
    }, { waitMs: 500 });
    expect(result).toBe("published");
    await expect(readFile(mutex)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("a freshly abandoned reclaim mutex does not block the next process until lease expiry", async () => {
    const lock = path.join(tempRoot, "publish.lock");
    const mutex = `${lock}.reclaim.lock`;
    const exited = execFileAsync(process.execPath, ["-e", "process.exit(0)"]);
    await exited;
    const pid = exited.child.pid;
    expect(pid).toBeGreaterThan(0);
    await mkdir(mutex);
    await writeFile(
      path.join(mutex, "owner.json"),
      JSON.stringify({ pid, token: "abandoned", updatedAt: Date.now() }),
    );

    await withCrossProcessLock(lock, (assertHeld) => assertHeld(), { waitMs: 500 });
    await expect(readFile(path.join(mutex, "owner.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("DC-16: trashDesign clears canvas.agents and canvas.livingState so a same-slug replacement starts unopened", async () => {
    clearHomeIndexCaches();
    const paseoHome = path.join(tempRoot, "dc16-home");
    const projectDir = path.join(tempRoot, "dc16-project");
    await mkdir(projectDir, { recursive: true });
    const config: DesignCanvasConfig = { ...DEFAULT_DESIGN_CANVAS_CONFIG, storageMode: "external", githubSyncMode: "off" };
    const resolved = await resolveStorageLocation({
      workspaceRoot: projectDir,
      projectRootPath: projectDir,
      config,
      paseoHome,
    });
    const storageRoot = resolved.storageRoot;
    await store.initCanvas(storageRoot, {
      scope: "project",
      projectId: "prj-dc16",
      project: "DC16",
      projectRootPath: projectDir,
    });
    await store.createDesign(
      storageRoot,
      "landing",
      {
        version: 1,
        designId: "d-old00001",
        title: "Old Landing",
        kind: "prototype",
        artboards: [{ id: "home", title: "Home", file: "home.html", width: 800 }],
      },
      new Map([["home.html", "<!doctype html><body>Old</body>"]]),
    );
    await store.rememberDesignAgent(storageRoot, "landing", {
      agentId: "ag-old",
      title: "Old Chat",
      provider: "antigravity",
      workspaceId: "ws-dc16",
    });
    await store.recordDesignUse(storageRoot, "landing", { workspaceId: "ws-dc16", at: 1_000 });
    await store.updateCanvasMetadata(storageRoot, (canvas) => ({
      ...canvas,
      livingState: {
        ...(canvas.livingState ?? {}),
        landing: {
          status: "stale",
          designId: "d-old00001",
          runId: null,
          targetCommit: "a".repeat(40),
          staleArtboardIds: ["home"],
          updatedAt: 1_000,
        },
      },
    }));

    await store.trashDesign(storageRoot, "landing", 2_000);
    const canvasAfterTrash = await store.readCanvasFileStrict(storageRoot);
    expect(canvasAfterTrash.agents?.landing).toBeUndefined();
    expect(canvasAfterTrash.livingState?.landing).toBeUndefined();

    // An earlier open and an earlier agent lookup finish while the design is in the trash.
    await store.rememberDesignAgent(storageRoot, "landing", "ag-old");
    await store.recordDesignUse(storageRoot, "landing", { workspaceId: "ws-dc16", at: 2_001 });

    await discardLivingCandidate({ storageRoot, slug: "landing", expectedRunId: "old-run", failure: "late" });
    expect((await store.readCanvasFileStrict(storageRoot)).livingState?.landing).toBeUndefined();

    await persistLivingState(storageRoot, "landing", { status: "failed", designId: null, updatedAt: 2_002 });

    // A brand-new design arriving under the same slug must start unopened with no inherited chat or living status.
    await store.createDesign(
      storageRoot,
      "landing",
      {
        version: 1,
        designId: "d-new00002",
        title: "New Landing",
        kind: "prototype",
        artboards: [{ id: "home", title: "Home", file: "home.html", width: 800 }],
      },
      new Map([["home.html", "<!doctype html><body>New</body>"]]),
    );

    const mockPaseo = {
      workspaces: {
        list: async () => ({
          entries: [
            {
              id: "ws-dc16",
              name: "main",
              workspaceDirectory: projectDir,
              projectId: "prj-dc16",
              projectDisplayName: "DC16",
              projectRootPath: projectDir,
              archivingAt: null,
            },
          ],
          pageInfo: { hasMore: false },
        }),
      },
      providers: { snapshot: async () => ({ entries: [] }) },
    } as unknown as PaseoApi;

    const home = await buildHomeIndex(mockPaseo, config, { paseoHome });
    const card = home.projects.flatMap((p) => p.designs).find((d) => d.slug === "landing");
    expect(card).toBeTruthy();
    expect(card?.unopened).toBe(true);
    expect(card?.agentId).toBeNull();
    expect(card?.livingStatus).toBeNull();
    expect(card?.livingStaleArtboardCount).toBe(0);

    await store.recordDesignUse(storageRoot, "landing", { workspaceId: "ws-dc16", at: 3_000 });
    clearHomeIndexCaches();
    const opened = await buildHomeIndex(mockPaseo, config, { paseoHome });
    const reopened = opened.projects.flatMap((p) => p.designs).find((d) => d.slug === "landing");
    expect(reopened).toBeTruthy();
    expect(reopened?.unopened).toBeUndefined();

    // Restoring the folder outside the plugin bypasses createDesign.
    const { trashedTo } = await store.trashDesign(storageRoot, "landing", 4_000);
    await rename(path.join(storageRoot, trashedTo), path.join(storageRoot, "landing"));
    await store.recordDesignUse(storageRoot, "landing", { workspaceId: "ws-dc16", at: 5_000 });
    await store.rememberDesignAgent(storageRoot, "landing", "ag-new");
    const restored = await store.readCanvasFileStrict(storageRoot);
    expect(restored.removed?.landing).toBeUndefined();
    expect(restored.workspaces?.["ws-dc16"]?.designs.landing?.firstAt).toBe(5_000);
    expect(restored.agents?.landing).toMatchObject({ agentId: "ag-new" });
  });
});
