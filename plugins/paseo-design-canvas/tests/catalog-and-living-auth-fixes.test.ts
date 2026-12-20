import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  clearVisibilityCache,
  type CommandRunner,
  defaultCommandRunner,
  detectGitHubRepo,
} from "../server/github-guard";
import {
  clearRemoteRepoIndexCache,
  deleteRemoteDesignBundle,
  pullRemoteDesignOnly,
  resolveDesignConflict,
  syncCatalogWithRemote,
  syncWorkspaceDesigns,
} from "../server/github-sync";
import {
  catalogScopeKey,
  CorruptHomeCatalogError,
  mergeRemoteCatalogFiles,
  mergeRemoteScopeIntoLocalCatalog,
  mutateLocalHomeCatalog,
  parseRemoteCatalogStrict,
  readLocalHomeCatalog,
  resolveEffectiveCatalogState,
} from "../server/home-catalog";
import { buildHomeIndex, clearHomeIndexCaches } from "../server/home-index";
import { checkLivingDesigns } from "../server/living";
import { PathError } from "../server/paths";
import { publishPrDecisionCard } from "../server/pr-card";
import * as store from "../server/store";
import type { PaseoApi } from "../server/workspace";
import {
  EXTERNAL_DESIGN_DIR,
  HOME_CATALOG_FILE,
  type RemoteCatalogFile,
} from "../shared/design";
import { updateHomeDesignState } from "../shared/rpc";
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
  await git(work, ["remote", "set-url", "origin", `https://github.com/${repoId}.git`]);
  return { origin, work, repoId };
}

function makePrivateRepoRunner(
  originDir: string,
  repoId = "acme/demo",
  ghId = "R_kgDO123",
  hooks?: {
    onRun?: (cmd: string, args: readonly string[]) => void;
    onAfterRun?: (cmd: string, args: readonly string[]) => void;
    onGhApi?: (args: readonly string[], stdin?: string | Buffer) => { exitCode: number; stdout: string; stderr: string } | null;
  },
): CommandRunner {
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
      hooks?.onRun?.(command, args);
      if (command === "gh" && args[0] === "repo" && args[1] === "view") {
        const out = {
          exitCode: 0,
          stdout: JSON.stringify({
            isPrivate: true,
            visibility: "PRIVATE",
            nameWithOwner: repoId,
            id: ghId,
          }),
          stderr: "",
        };
        hooks?.onAfterRun?.(command, args);
        return out;
      }
      if (command === "gh" && args[0] === "pr" && args[1] === "view") {
        const out = {
          exitCode: 0,
          stdout: JSON.stringify({ number: 7, url: `https://github.com/${repoId}/pull/7`, state: "OPEN" }),
          stderr: "",
        };
        hooks?.onAfterRun?.(command, args);
        return out;
      }
      if (command === "gh" && args[0] === "api") {
        const custom = hooks?.onGhApi?.(args, opts?.stdin);
        if (custom) {
          hooks?.onAfterRun?.(command, args);
          return custom;
        }
      }
      const res = await defaultCommandRunner.run(command, rewriteArgs(args), { ...opts, env });
      if (command === "git" && args.includes("get-url") && res.exitCode === 0) {
        const rewritten = {
          ...res,
          stdout: res.stdout
            .split(/\r?\n/)
            .map((line) => (line.trim() === originDir ? `https://github.com/${repoId}.git` : line))
            .join("\n"),
        };
        hooks?.onAfterRun?.(command, args);
        return rewritten;
      }
      hooks?.onAfterRun?.(command, args);
      return res;
    },
    async runBuffer(command, args, opts) {
      hooks?.onRun?.(command, args);
      const res = await defaultCommandRunner.runBuffer(command, rewriteArgs(args), { ...opts, env });
      hooks?.onAfterRun?.(command, args);
      return res;
    },
  };
}

async function writeDesignFixture(
  storageRoot: string,
  slug: string,
  opts: {
    designId?: string;
    title?: string;
    html?: string;
    living?: { watchPaths: string[]; reflectedCommit: string | null };
  } = {},
) {
  const dir = path.join(storageRoot, slug);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "design.json"),
    JSON.stringify(
      {
        version: 1,
        ...(opts.designId ? { designId: opts.designId } : {}),
        title: opts.title ?? slug,
        kind: "prototype",
        artboards: [{ id: "main", title: "Main", file: "main.html", width: 1280, height: 800 }],
        ...(opts.living ? { living: opts.living } : {}),
      },
      null,
      2,
    ),
    "utf8",
  );
  await writeFile(
    path.join(dir, "main.html"),
    opts.html ?? `<!doctype html><html><body><h1>${opts.title ?? slug}</h1></body></html>`,
    "utf8",
  );
}

let tempRoot: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), "dc-d1-d4-"));
  clearVisibilityCache();
  clearHomeIndexCaches();
  clearRemoteRepoIndexCache();
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

describe("D1: multi-ID + legacy same-slug catalog isolation and pre-write invariant checks", () => {
  test("archiving a legacy no-ID design sharing a slug with two ID designs never archives either ID design or corrupts disk", async () => {
    const paseoHome = path.join(tempRoot, "d1-local");

    await mutateLocalHomeCatalog({
      paseoHome,
      scopeType: "repo",
      scopeId: "acme/demo",
      designId: "d-aaa111",
      slug: "hero",
      patch: { pinned: true },
      now: () => 1000,
    });
    await mutateLocalHomeCatalog({
      paseoHome,
      scopeType: "repo",
      scopeId: "acme/demo",
      designId: "d-bbb222",
      slug: "hero",
      patch: { pinned: false },
      now: () => 2000,
    });

    // Archiving the legacy no-ID design with the same slug must succeed cleanly and stay isolated at `slug:hero`.
    const legacyArchive = await mutateLocalHomeCatalog({
      paseoHome,
      scopeType: "repo",
      scopeId: "acme/demo",
      designId: null,
      slug: "hero",
      patch: { archived: true },
      now: () => 3000,
    });
    expect(legacyArchive.entryKey).toBe("slug:hero");
    expect(legacyArchive.entry.archived).toBe(true);

    // Reload from disk and verify neither ID design was archived.
    const reloaded = await readLocalHomeCatalog(paseoHome);
    const scope = reloaded.scopes[catalogScopeKey("repo", "acme/demo")];
    expect(scope).toBeDefined();
    expect(resolveEffectiveCatalogState(scope, { designId: "d-aaa111", slug: "hero", hasLiving: false }).archived).toBe(
      false,
    );
    expect(resolveEffectiveCatalogState(scope, { designId: "d-aaa111", slug: "hero", hasLiving: false }).pinned).toBe(
      true,
    );
    expect(resolveEffectiveCatalogState(scope, { designId: "d-bbb222", slug: "hero", hasLiving: false }).archived).toBe(
      false,
    );
    expect(resolveEffectiveCatalogState(scope, { designId: null, slug: "hero", hasLiving: false }).archived).toBe(true);
  });

  test("archiving a legacy no-ID design BEFORE ID-bearing same-slug designs have catalog entries never archives them or lets pinning hijack the legacy entry", async () => {
    const paseoHome = path.join(tempRoot, "d1-unrecorded-ids");

    // Scope starts completely empty: A (d-aaa111) and B (d-bbb222) have no catalog entries yet.
    const legacyArchive = await mutateLocalHomeCatalog({
      paseoHome,
      scopeType: "repo",
      scopeId: "acme/demo",
      designId: null,
      slug: "hero",
      patch: { archived: true },
      now: () => 1000,
    });
    expect(legacyArchive.entryKey).toBe("slug:hero");
    expect(legacyArchive.entry.archived).toBe(true);

    // Neither A nor B may inherit archived=true from `slug:hero`.
    const afterLegacyArchive = (await readLocalHomeCatalog(paseoHome)).scopes[catalogScopeKey("repo", "acme/demo")];
    expect(
      resolveEffectiveCatalogState(afterLegacyArchive, { designId: "d-aaa111", slug: "hero", hasLiving: false }).archived,
    ).toBe(false);
    expect(
      resolveEffectiveCatalogState(afterLegacyArchive, { designId: "d-bbb222", slug: "hero", hasLiving: false }).archived,
    ).toBe(false);
    expect(
      resolveEffectiveCatalogState(afterLegacyArchive, { designId: null, slug: "hero", hasLiving: false }).archived,
    ).toBe(true);

    // Pinning A must write strictly to `id:d-aaa111` without adopting `slug:hero` or hijacking migratedSlugs.
    const pinA = await mutateLocalHomeCatalog({
      paseoHome,
      scopeType: "repo",
      scopeId: "acme/demo",
      designId: "d-aaa111",
      slug: "hero",
      patch: { pinned: true },
      now: () => 2000,
    });
    expect(pinA.entryKey).toBe("id:d-aaa111");
    expect(pinA.entry.pinned).toBe(true);
    expect(pinA.entry.archived).toBeUndefined();

    const afterPinA = (await readLocalHomeCatalog(paseoHome)).scopes[catalogScopeKey("repo", "acme/demo")];
    expect(afterPinA?.migratedSlugs["slug:hero"]).toBeUndefined();
    expect(resolveEffectiveCatalogState(afterPinA, { designId: "d-aaa111", slug: "hero", hasLiving: false })).toMatchObject({
      pinned: true,
      archived: false,
    });
    expect(resolveEffectiveCatalogState(afterPinA, { designId: "d-bbb222", slug: "hero", hasLiving: false })).toMatchObject({
      pinned: false,
      archived: false,
    });
    expect(resolveEffectiveCatalogState(afterPinA, { designId: null, slug: "hero", hasLiving: false })).toMatchObject({
      pinned: false,
      archived: true,
    });
  });

  test("two-device merge and reload with pre-existing migratedSlugs never folds legacy slug into either ID when multiple IDs claim the slug", async () => {
    const deviceA: RemoteCatalogFile = {
      version: 1,
      entries: {
        "id:d-aaa111": {
          designId: "d-aaa111",
          slug: "hero",
          pinned: true,
          pinnedStamp: { ts: 1000, seq: 1, deviceId: "dev-a" },
        },
        "id:d-bbb222": {
          designId: "d-bbb222",
          slug: "hero",
          pinned: false,
          pinnedStamp: { ts: 1500, seq: 2, deviceId: "dev-a" },
        },
      },
      // Simulate a stale mapping left over from when only d-aaa111 existed.
      migratedSlugs: { "slug:hero": "id:d-aaa111" },
    };
    const deviceB: RemoteCatalogFile = {
      version: 1,
      entries: {
        "slug:hero": {
          slug: "hero",
          archived: true,
          archivedStamp: { ts: 2000, seq: 3, deviceId: "dev-b" },
        },
      },
      migratedSlugs: {},
    };

    const ab = mergeRemoteCatalogFiles(deviceA, deviceB);
    const ba = mergeRemoteCatalogFiles(deviceB, deviceA);
    expect(ab).toEqual(ba);
    expect(ab.entries["id:d-aaa111"]?.archived).toBeUndefined();
    expect(ab.entries["id:d-bbb222"]?.archived).toBeUndefined();
    expect(ab.entries["slug:hero"]?.archived).toBe(true);

    // Persist on a host, merge, reload, and verify effective states remain isolated.
    const paseoHome = path.join(tempRoot, "d1-merge");
    await mergeRemoteScopeIntoLocalCatalog({
      repositoryId: "acme/demo",
      remoteCatalog: deviceA,
      paseoHome,
    });
    await mergeRemoteScopeIntoLocalCatalog({
      repositoryId: "acme/demo",
      remoteCatalog: deviceB,
      paseoHome,
    });
    const reloaded = await readLocalHomeCatalog(paseoHome);
    const scope = reloaded.scopes[catalogScopeKey("repo", "acme/demo")];
    expect(resolveEffectiveCatalogState(scope, { designId: "d-aaa111", slug: "hero", hasLiving: false }).archived).toBe(
      false,
    );
    expect(resolveEffectiveCatalogState(scope, { designId: "d-bbb222", slug: "hero", hasLiving: false }).archived).toBe(
      false,
    );
    expect(resolveEffectiveCatalogState(scope, { designId: null, slug: "hero", hasLiving: false }).archived).toBe(true);
  });
});

describe("D2: strict RPC/storage scope-key validation, seq ceiling, serialized size guard, and corrupt catalog quarantine", () => {
  test("updateHomeDesignState RPC schema and mutateLocalHomeCatalog reject malformed scope IDs without poisoning disk", async () => {
    expect(
      updateHomeDesignState.input.safeParse({
        scopeType: "local",
        scopeId: "repo/abc",
        slug: "hero",
        patch: { pinned: true },
      }).success,
    ).toBe(false);
    expect(
      updateHomeDesignState.input.safeParse({
        scopeType: "repo",
        scopeId: "not-a-repo",
        slug: "hero",
        patch: { pinned: true },
      }).success,
    ).toBe(false);
    expect(
      updateHomeDesignState.input.safeParse({
        scopeType: "local",
        scopeId: "prj:colon",
        slug: "hero",
        patch: { pinned: true },
      }).success,
    ).toBe(false);
    expect(
      updateHomeDesignState.input.safeParse({
        scopeType: "repo",
        scopeId: "Acme/Demo",
        slug: "hero",
        patch: { pinned: true },
      }).success,
    ).toBe(true);
    expect(
      updateHomeDesignState.input.safeParse({
        scopeType: "local",
        scopeId: "ws-valid_01.scope",
        slug: "hero",
        patch: { pinned: true },
      }).success,
    ).toBe(true);

    const paseoHome = path.join(tempRoot, "d2-scope");
    await mutateLocalHomeCatalog({
      paseoHome,
      scopeType: "repo",
      scopeId: "acme/demo",
      designId: "d-good001",
      slug: "hero",
      patch: { pinned: true },
    });
    const catalogPath = path.join(paseoHome, EXTERNAL_DESIGN_DIR, HOME_CATALOG_FILE);
    const before = await readFile(catalogPath, "utf8");

    await expect(
      mutateLocalHomeCatalog({
        paseoHome,
        scopeType: "local",
        scopeId: "repo/abc",
        slug: "hero",
        patch: { pinned: true },
      }),
    ).rejects.toThrow();

    // Disk file must remain untouched and readable.
    expect(await readFile(catalogPath, "utf8")).toBe(before);
    const reloaded = await readLocalHomeCatalog(paseoHome);
    expect(reloaded.scopes["repo:acme/demo"]?.entries["id:d-good001"]?.pinned).toBe(true);
  });

  test("rejects seq = Number.MAX_SAFE_INTEGER and safely handles seq = Number.MAX_SAFE_INTEGER - 1 on subsequent writes", async () => {
    const tooHigh: RemoteCatalogFile = {
      version: 1,
      entries: {
        "id:d-seq0001": {
          designId: "d-seq0001",
          slug: "hero",
          pinned: true,
          pinnedStamp: { ts: 1000, seq: Number.MAX_SAFE_INTEGER, deviceId: "dev-remote" },
        },
      },
      migratedSlugs: {},
    };
    expect(() => parseRemoteCatalogStrict(JSON.stringify(tooHigh), "remote")).toThrow(CorruptHomeCatalogError);

    const maxAllowedSeq = Number.MAX_SAFE_INTEGER - 1;
    const atBoundary: RemoteCatalogFile = {
      version: 1,
      entries: {
        "id:d-seq0002": {
          designId: "d-seq0002",
          slug: "hero",
          archived: true,
          archivedStamp: { ts: 2000, seq: maxAllowedSeq, deviceId: "dev-zzz" },
        },
      },
      migratedSlugs: { "slug:hero": "id:d-seq0002" },
    };
    const parsedBoundary = parseRemoteCatalogStrict(JSON.stringify(atBoundary), "remote");

    const paseoHome = path.join(tempRoot, "d2-seq");
    await mergeRemoteScopeIntoLocalCatalog({
      repositoryId: "acme/seq",
      remoteCatalog: parsedBoundary,
      paseoHome,
    });
    const mutated = await mutateLocalHomeCatalog({
      paseoHome,
      scopeType: "repo",
      scopeId: "acme/seq",
      designId: "d-seq0002",
      slug: "hero",
      patch: { archived: false },
      now: () => 1500,
    });
    expect(mutated.entry.archived).toBe(false);
    expect(mutated.entry.archivedStamp!.seq).toBeLessThanOrEqual(maxAllowedSeq);

    const reloaded = await readLocalHomeCatalog(paseoHome);
    expect(reloaded.seq).toBeLessThanOrEqual(maxAllowedSeq);
    const mergedBack = mergeRemoteCatalogFiles(mutated.scope, atBoundary);
    expect(mergedBack.entries["id:d-seq0002"]?.archived).toBe(false);
  });

  test("rejects compact remote catalog whose pretty-printed size exceeds 4 MB before writing to disk", async () => {
    // Build a compact remote catalog (~2.3 MB minified) that expands past 4 MB when pretty-printed.
    const entries: RemoteCatalogFile["entries"] = {};
    for (let i = 0; i < 12_000; i++) {
      const id = `d-k${String(i).padStart(7, "0")}`;
      entries[`id:${id}`] = {
        designId: id,
        slug: `s-${i}`,
        pinned: true,
        pinnedStamp: { ts: 1000, seq: 1, deviceId: "d" },
        archived: false,
        archivedStamp: { ts: 1000, seq: 1, deviceId: "d" },
        category: "live",
        categoryStamp: { ts: 1000, seq: 1, deviceId: "d" },
      };
    }
    const bigRemote: RemoteCatalogFile = { version: 1, entries, migratedSlugs: {} };
    const compact = JSON.stringify(bigRemote);
    const pretty = `${JSON.stringify(bigRemote, null, 2)}\n`;
    expect(Buffer.byteLength(compact, "utf8")).toBeLessThan(4 * 1024 * 1024);
    expect(Buffer.byteLength(pretty, "utf8")).toBeGreaterThan(4 * 1024 * 1024);

    // parseRemoteCatalogStrict must reject it based on serialized output size.
    expect(() => parseRemoteCatalogStrict(compact, "remote")).toThrow(CorruptHomeCatalogError);

    // Even if passed directly into mergeRemoteScopeIntoLocalCatalog, pre-write size check must refuse without clobbering local catalog.
    const paseoHome = path.join(tempRoot, "d2-size");
    await mutateLocalHomeCatalog({
      paseoHome,
      scopeType: "repo",
      scopeId: "acme/small",
      designId: "d-keep001",
      slug: "keep",
      patch: { pinned: true },
    });
    const catalogPath = path.join(paseoHome, EXTERNAL_DESIGN_DIR, HOME_CATALOG_FILE);
    const before = await readFile(catalogPath, "utf8");

    await expect(
      mergeRemoteScopeIntoLocalCatalog({
        repositoryId: "acme/huge",
        remoteCatalog: bigRemote,
        paseoHome,
      }),
    ).rejects.toThrow(CorruptHomeCatalogError);

    expect(await readFile(catalogPath, "utf8")).toBe(before);
    const reloaded = await readLocalHomeCatalog(paseoHome);
    expect(reloaded.scopes["repo:acme/small"]?.entries["id:d-keep001"]?.pinned).toBe(true);
  });

  test("quarantines corrupt local home-catalog.json and recovers usable Design Home while keeping remote strict and symlinks blocked", async () => {
    const paseoHome = path.join(tempRoot, "d2-quarantine");
    const rootDir = path.join(paseoHome, EXTERNAL_DESIGN_DIR);
    await mkdir(rootDir, { recursive: true });
    const corruptPayload = JSON.stringify({
      version: 1,
      deviceId: "dev-old",
      seq: 1,
      scopes: { "local:repo/abc": { version: 1, entries: {}, migratedSlugs: {} } },
    });
    await writeFile(path.join(rootDir, HOME_CATALOG_FILE), corruptPayload, "utf8");

    // Reading recovers to a fresh usable catalog and quarantines the corrupt file without discarding its bytes.
    const recovered = await readLocalHomeCatalog(paseoHome);
    expect(recovered.version).toBe(1);
    expect(recovered.scopes).toEqual({});

    const files = await readdir(rootDir);
    const quarantined = files.filter((f) => f.startsWith("home-catalog.corrupt-") && f.endsWith(".json"));
    expect(quarantined).toHaveLength(1);
    expect(await readFile(path.join(rootDir, quarantined[0]!), "utf8")).toBe(corruptPayload);

    // Subsequent mutations work normally on the recovered catalog.
    const mut = await mutateLocalHomeCatalog({
      paseoHome,
      scopeType: "repo",
      scopeId: "acme/recovered",
      designId: "d-rec0001",
      slug: "hero",
      patch: { pinned: true },
    });
    expect(mut.entry.pinned).toBe(true);

    // Build Home index also succeeds cleanly after corrupting again.
    await writeFile(path.join(rootDir, HOME_CATALOG_FILE), "{corrupt", "utf8");
    const fakePaseo = {
      projects: { list: async () => ({ projects: [] }) },
      workspaces: { list: async () => ({ entries: [] }) },
    } as unknown as PaseoApi;
    const home = await buildHomeIndex(fakePaseo, DEFAULT_CONFIG, { paseoHome });
    expect(home.projects).toEqual([]);
    const postHomeMut = await mutateLocalHomeCatalog({
      paseoHome,
      scopeType: "local",
      scopeId: "ws-recover",
      slug: "beta",
      patch: { archived: true },
    });
    expect(postHomeMut.entry.archived).toBe(true);

    // Remote corrupt catalog still fails closed (never overwritten).
    expect(() => parseRemoteCatalogStrict("{bad remote", "remote")).toThrow(CorruptHomeCatalogError);

    // Symlinked local home-catalog.json still throws PathError (never quarantined).
    const symHome = path.join(tempRoot, "d2-symlink");
    const symRoot = path.join(symHome, EXTERNAL_DESIGN_DIR);
    await mkdir(symRoot, { recursive: true });
    const outside = path.join(tempRoot, "outside.json");
    await writeFile(outside, "{}", "utf8");
    await symlink(outside, path.join(symRoot, HOME_CATALOG_FILE));
    await expect(readLocalHomeCatalog(symHome)).rejects.toThrow(PathError);
  });
});

describe("D3: fail-closed Living Design auth across all pull paths, trashDesign, and importDesign", () => {
  test("pull paths revoke Living auth BEFORE installing files: revocation failure installs zero remote files", async () => {
    const { origin, work } = await initGitRepoWithBareOrigin(tempRoot, "d3-pull", "acme/d3");
    await mkdir(path.join(work, "src"), { recursive: true });
    await writeFile(path.join(work, "src", "app.tsx"), "export const v = 1;\n", "utf8");
    await git(work, ["add", "."]);
    await git(work, ["commit", "-m", "v1"]);
    const v1Sha = (await git(work, ["rev-parse", "HEAD"])).trim();
    await git(work, ["push", origin, "main:refs/heads/main"]);
    const runner = makePrivateRepoRunner(origin, "acme/d3", "R_kgDOd3");

    const homeA = path.join(tempRoot, "d3-home-a");
    const storageA = path.join(homeA, EXTERNAL_DESIGN_DIR, "ws-a");
    await writeDesignFixture(storageA, "hero", {
      designId: "d-d3hero01",
      title: "Hero v1",
      html: "<!doctype html><body><h1>V1</h1></body>",
      living: { watchPaths: ["src/**"], reflectedCommit: v1Sha },
    });
    const pushed1 = await syncWorkspaceDesigns({
      storageRoot: storageA,
      workspaceRoot: work,
      config: DEFAULT_CONFIG,
      paseoHome: homeA,
      runner,
    });
    expect(pushed1.results[0]?.action).toBe("pushed");

    // 1. pullRemoteDesignOnly: fault recordLivingAuth -> remote files MUST NOT be installed.
    const homePull = path.join(tempRoot, "d3-home-pull");
    const storagePull = path.join(homePull, EXTERNAL_DESIGN_DIR, "ws-pull");
    const repo = (await detectGitHubRepo(work, { runner }))!;
    {
      const spy = spyOn(store, "recordLivingAuth").mockRejectedValueOnce(new Error("simulated revoke failure"));
      try {
        await expect(
          pullRemoteDesignOnly({
            repo,
            storageRoot: storagePull,
            workspaceId: "wks_pull",
            workspaceRoot: work,
            slug: "hero",
            expectedDesignId: "d-d3hero01",
            config: DEFAULT_CONFIG,
            paseoHome: homePull,
            runner,
          }),
        ).rejects.toThrow(/simulated revoke failure/i);
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
      await expect(stat(path.join(storagePull, "hero", "design.json"))).rejects.toThrow();
    }

    // 2. syncWorkspaceDesigns (pull_remote replacing existing authorized local design):
    // First pull normally into homeSync, locally authorize Living without changing design.json bytes,
    // then push v2 from homeA so homeSync enters `pull_remote` cleanly.
    const homeSync = path.join(tempRoot, "d3-home-sync");
    const storageSync = path.join(homeSync, EXTERNAL_DESIGN_DIR, "ws-sync");
    await syncWorkspaceDesigns({
      storageRoot: storageSync,
      workspaceRoot: work,
      config: DEFAULT_CONFIG,
      paseoHome: homeSync,
      runner,
    });
    await store.recordLivingAuth(storageSync, "hero", {
      authorized: true,
      repositoryId: "acme/d3",
      repoNodeId: "R_kgDOd3",
      designId: "d-d3hero01",
      livingConfigHash: store.computeLivingConfigHash({ watchPaths: ["src/**"], reflectedCommit: v1Sha }),
      authorizedAt: 1000,
      source: "local_tool",
    });

    // Push v2 from homeA
    await writeDesignFixture(storageA, "hero", {
      designId: "d-d3hero01",
      title: "Hero v2 remote",
      html: "<!doctype html><body><h1>V2 REMOTE</h1></body>",
      living: { watchPaths: ["src/**"], reflectedCommit: v1Sha },
    });
    await syncWorkspaceDesigns({
      storageRoot: storageA,
      workspaceRoot: work,
      config: DEFAULT_CONFIG,
      paseoHome: homeA,
      runner,
    });

    // Fault recordLivingAuth during syncWorkspaceDesigns pull_remote -> V2 REMOTE MUST NOT land on disk!
    {
      const spy = spyOn(store, "recordLivingAuth").mockRejectedValueOnce(new Error("revoke error during sync pull"));
      try {
        const res = await syncWorkspaceDesigns({
          storageRoot: storageSync,
          workspaceRoot: work,
          config: DEFAULT_CONFIG,
          paseoHome: homeSync,
          runner,
        });
        expect(spy).toHaveBeenCalledTimes(1);
        expect(res.results[0]?.action).toBe("error");
      } finally {
        spy.mockRestore();
      }
      const htmlOnDisk = await readFile(path.join(storageSync, "hero", "main.html"), "utf8");
      expect(htmlOnDisk).toContain("V1");
      expect(htmlOnDisk).not.toContain("V2 REMOTE");
    }

    // 2b. Verify ordering + failure-after-revocation: when recordLivingAuth runs, V2 REMOTE is NOT yet on disk,
    // and if installation aborts right after revocation (before swap), livingAuth stays unauthorized.
    {
      let sawRemoteHtmlDuringRevoke = false;
      let mode: "auto-private" | "off" = "auto-private";
      const origRecord = store.recordLivingAuth;
      const spy = spyOn(store, "recordLivingAuth").mockImplementationOnce(async (...args) => {
        const currentHtml = await readFile(path.join(storageSync, "hero", "main.html"), "utf8");
        sawRemoteHtmlDuringRevoke = currentHtml.includes("V2 REMOTE");
        const out = await origRecord(...args);
        // Flip sync off AFTER revocation succeeded so `beforeSwap` aborts installation.
        mode = "off";
        return out;
      });
      try {
        const res = await syncWorkspaceDesigns({
          storageRoot: storageSync,
          workspaceRoot: work,
          config: DEFAULT_CONFIG,
          getConfig: () => ({ ...DEFAULT_CONFIG, githubSyncMode: mode }),
          paseoHome: homeSync,
          runner,
        });
        expect(spy).toHaveBeenCalledTimes(1);
        expect(res.results[0]?.action).toBe("blocked");
      } finally {
        spy.mockRestore();
      }
      expect(sawRemoteHtmlDuringRevoke).toBe(false);
      const htmlOnDisk = await readFile(path.join(storageSync, "hero", "main.html"), "utf8");
      expect(htmlOnDisk).toContain("V1");
      const canvasAfterAbort = await store.readCanvasFileStrict(storageSync);
      expect(canvasAfterAbort?.livingAuth?.hero?.authorized).toBe(false);
    }

    // 3. resolveDesignConflict (accept-remote): create local conflict, fault recordLivingAuth -> V2 REMOTE MUST NOT land!
    await writeDesignFixture(storageSync, "hero", {
      designId: "d-d3hero01",
      title: "Hero local edit",
      html: "<!doctype html><body><h1>LOCAL EDIT</h1></body>",
      living: { watchPaths: ["src/**"], reflectedCommit: v1Sha },
    });
    const conflictRes = await syncWorkspaceDesigns({
      storageRoot: storageSync,
      workspaceRoot: work,
      config: DEFAULT_CONFIG,
      paseoHome: homeSync,
      runner,
    });
    expect(conflictRes.results[0]?.action).toBe("conflict");

    {
      const spy = spyOn(store, "recordLivingAuth").mockRejectedValueOnce(new Error("revoke error during accept-remote"));
      try {
        await expect(
          resolveDesignConflict({
            storageRoot: storageSync,
            workspaceRoot: work,
            config: DEFAULT_CONFIG,
            slug: "hero",
            strategy: "accept-remote",
            paseoHome: homeSync,
            runner,
          }),
        ).rejects.toThrow(/revoke error during accept-remote/i);
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
      const htmlOnDisk = await readFile(path.join(storageSync, "hero", "main.html"), "utf8");
      expect(htmlOnDisk).toContain("LOCAL EDIT");
      expect(htmlOnDisk).not.toContain("V2 REMOTE");
    }
  });

  test("trashDesign clears livingAuth and importDesign explicitly sets unauthorized, blocking Living catch-up inheritance", async () => {
    const { origin, work } = await initGitRepoWithBareOrigin(tempRoot, "d3-trash-import", "acme/d3ti");
    await mkdir(path.join(work, "src"), { recursive: true });
    await writeFile(path.join(work, "src", "app.tsx"), "export const v = 1;\n", "utf8");
    await git(work, ["add", "."]);
    await git(work, ["commit", "-m", "v1"]);
    const v1Sha = (await git(work, ["rev-parse", "HEAD"])).trim();
    await git(work, ["push", origin, "main:refs/heads/main"]);
    const runner = makePrivateRepoRunner(origin, "acme/d3ti", "R_kgDOd3ti");

    const paseoHome = path.join(tempRoot, "d3ti-home");
    const storageRoot = path.join(paseoHome, EXTERNAL_DESIGN_DIR, "ws-1");
    await store.initCanvas(storageRoot, { workspaceId: "wks_1", workspaceRoot: work, repositoryId: "acme/d3ti" });
    await writeDesignFixture(storageRoot, "hero", {
      designId: "d-ti00001",
      title: "Hero",
      living: { watchPaths: ["src/**"], reflectedCommit: v1Sha },
    });
    await store.setLivingDesign(
      storageRoot,
      "hero",
      { watchPaths: ["src/**"], reflectedCommit: v1Sha },
      { repositoryId: "acme/d3ti", repoNodeId: "R_kgDOd3ti", source: "local_tool" },
    );

    // Export zip BEFORE trashing (preserves designId + living.watchPaths).
    const { zip } = await store.exportDesign(storageRoot, "hero");

    // Trash design -> livingAuth["hero"] MUST be removed immediately.
    await store.trashDesign(storageRoot, "hero", Date.now());
    const afterTrash = await store.readCanvasFileStrict(storageRoot);
    expect(afterTrash?.livingAuth?.hero).toBeUndefined();

    // Even if a stale authorized record were manually present on disk, importDesign MUST overwrite it as authorized: false!
    await store.recordLivingAuth(storageRoot, "hero", {
      authorized: true,
      repositoryId: "acme/d3ti",
      repoNodeId: "R_kgDOd3ti",
      designId: "d-ti00001",
      livingConfigHash: store.computeLivingConfigHash({ watchPaths: ["src/**"], reflectedCommit: v1Sha }),
      authorizedAt: 1000,
      source: "local_tool",
    });

    const imported = await store.importDesign(storageRoot, zip, {
      workspaceId: "wks_1",
      workspaceRoot: work,
      repositoryId: "acme/d3ti",
    });
    expect(imported.slug).toBe("hero");

    const afterImport = await store.readCanvasFileStrict(storageRoot);
    expect(afterImport?.livingAuth?.hero?.authorized).toBe(false);

    // Advance watched file on origin/main and verify checkLivingDesigns spawns ZERO background agents.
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

    const checked = await checkLivingDesigns({
      storageRoot,
      workspaceRoot: work,
      workspaceId: "wks_1",
      config: { ...DEFAULT_CONFIG, livingCatchupEnabled: true },
      triggerCatchup: true,
      paseo: fakePaseo,
      paseoHome,
      runner,
    });
    expect(checked.items[0]?.status).toBe("stale");
    expect(spawnCount).toBe(0);

    // Corrupt canvas.json still permits trashing a design (and fails closed on Living auth).
    await writeFile(path.join(storageRoot, "canvas.json"), "{corrupt", "utf8");
    const trashedCorrupt = await store.trashDesign(storageRoot, "hero", Date.now());
    expect(trashedCorrupt.trashedTo).toContain(".trash");
    await expect(stat(path.join(storageRoot, "hero"))).rejects.toThrow();
  });
});

describe("D4: mid-flight sync-off recheck inside lock before push, PR comment, and pull install", () => {
  test("turning sync off after commit-tree blocks git push across sync, catalog sync, conflict keep-local, remote delete, and PR publish", async () => {
    const { origin, work } = await initGitRepoWithBareOrigin(tempRoot, "d4-push", "acme/d4push");
    const paseoHome = path.join(tempRoot, "d4-home");
    const storageRoot = path.join(paseoHome, EXTERNAL_DESIGN_DIR, "ws-1");
    await writeDesignFixture(storageRoot, "alpha", { designId: "d-d4alpha1", title: "Alpha" });

    // 1. syncWorkspaceDesigns: flip sync off right after `commit-tree` (after buildBareCommit, before push).
    {
      let mode: "auto-private" | "off" = "auto-private";
      let pushCalled = false;
      const runner = makePrivateRepoRunner(origin, "acme/d4push", "R_kgDOd4p", {
        onRun: (cmd, args) => {
          if (cmd === "git" && args.includes("push")) pushCalled = true;
        },
        onAfterRun: (cmd, args) => {
          if (cmd === "git" && args.includes("commit-tree")) mode = "off";
        },
      });
      const res = await syncWorkspaceDesigns({
        storageRoot,
        workspaceRoot: work,
        config: DEFAULT_CONFIG,
        getConfig: () => ({ ...DEFAULT_CONFIG, githubSyncMode: mode }),
        paseoHome,
        runner,
      });
      expect(pushCalled).toBe(false);
      expect(res.policy).toBe("sync_off");
      expect(res.results[0]?.action).toBe("blocked");
    }

    // 2. syncCatalogWithRemote: flip sync off right after `commit-tree` -> zero git push.
    {
      await mutateLocalHomeCatalog({
        paseoHome,
        scopeType: "repo",
        scopeId: "acme/d4push",
        designId: "d-d4alpha1",
        slug: "alpha",
        patch: { pinned: true },
      });
      let mode: "auto-private" | "off" = "auto-private";
      let pushCalled = false;
      const runner = makePrivateRepoRunner(origin, "acme/d4push", "R_kgDOd4p", {
        onRun: (cmd, args) => {
          if (cmd === "git" && args.includes("push")) pushCalled = true;
        },
        onAfterRun: (cmd, args) => {
          if (cmd === "git" && args.includes("commit-tree")) mode = "off";
        },
      });
      const repo = (await detectGitHubRepo(work, { runner }))!;
      const catRes = await syncCatalogWithRemote({
        repo,
        config: DEFAULT_CONFIG,
        getConfig: () => ({ ...DEFAULT_CONFIG, githubSyncMode: mode }),
        paseoHome,
        runner,
      });
      expect(pushCalled).toBe(false);
      expect(catRes.pushed).toBe(false);
      expect(catRes.policy).toBe("sync_off");
    }

    // Push alpha cleanly first so we can test deleteRemoteDesignBundle, resolveDesignConflict, and PR comment abort.
    const cleanRunner = makePrivateRepoRunner(origin, "acme/d4push", "R_kgDOd4p");
    const seeded = await syncWorkspaceDesigns({
      storageRoot,
      workspaceRoot: work,
      config: DEFAULT_CONFIG,
      paseoHome,
      runner: cleanRunner,
    });
    expect(seeded.results[0]?.action).toBe("pushed");

    // 3. deleteRemoteDesignBundle: flip sync off right after `commit-tree` -> zero git push.
    {
      let mode: "auto-private" | "off" = "auto-private";
      let pushCalled = false;
      const runner = makePrivateRepoRunner(origin, "acme/d4push", "R_kgDOd4p", {
        onRun: (cmd, args) => {
          if (cmd === "git" && args.includes("push")) pushCalled = true;
        },
        onAfterRun: (cmd, args) => {
          if (cmd === "git" && args.includes("commit-tree")) mode = "off";
        },
      });
      await expect(
        deleteRemoteDesignBundle({
          storageRoot,
          workspaceRoot: work,
          config: DEFAULT_CONFIG,
          getConfig: () => ({ ...DEFAULT_CONFIG, githubSyncMode: mode }),
          slug: "alpha",
          paseoHome,
          runner,
        }),
      ).rejects.toThrow(/turned off/i);
      expect(pushCalled).toBe(false);
    }

    // 4. publishPrDecisionCard:
    // 4a. Flip sync off after `commit-tree` -> zero git push, zero PR comment POST/PATCH.
    {
      let mode: "auto-private" | "off" = "auto-private";
      let pushCalled = false;
      let commentWriteCalled = false;
      const runner = makePrivateRepoRunner(origin, "acme/d4push", "R_kgDOd4p", {
        onRun: (cmd, args) => {
          if (cmd === "git" && args.includes("push")) pushCalled = true;
        },
        onAfterRun: (cmd, args) => {
          if (cmd === "git" && args.includes("commit-tree")) mode = "off";
        },
        onGhApi: (args) => {
          if (args.includes("POST") || args.includes("PATCH")) {
            commentWriteCalled = true;
            return { exitCode: 0, stdout: JSON.stringify({ id: 99 }), stderr: "" };
          }
          return { exitCode: 0, stdout: "[]", stderr: "" };
        },
      });
      await expect(
        publishPrDecisionCard({
          storageRoot,
          workspaceRoot: work,
          config: DEFAULT_CONFIG,
          getConfig: () => ({ ...DEFAULT_CONFIG, githubSyncMode: mode }),
          slug: "alpha",
          prNumber: 7,
          paseoHome,
          runner,
          renderPng: async () => ({
            png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]),
            width: 1280,
            height: 800,
            scale: 1,
          }),
        }),
      ).rejects.toThrow(/turned off/i);
      expect(pushCalled).toBe(false);
      expect(commentWriteCalled).toBe(false);
    }

    // 4b. Flip sync off right after comment listing (before POST/PATCH) -> zero PR comment write!
    {
      let mode: "auto-private" | "off" = "auto-private";
      let commentWriteCalled = false;
      const runner = makePrivateRepoRunner(origin, "acme/d4push", "R_kgDOd4p", {
        onGhApi: (args) => {
          if (args.includes("POST") || args.includes("PATCH")) {
            commentWriteCalled = true;
            return { exitCode: 0, stdout: JSON.stringify({ id: 99 }), stderr: "" };
          }
          // Listing existing PR comments -> flip sync off before comment POST/PATCH!
          mode = "off";
          return { exitCode: 0, stdout: "[]", stderr: "" };
        },
      });
      await expect(
        publishPrDecisionCard({
          storageRoot,
          workspaceRoot: work,
          config: DEFAULT_CONFIG,
          getConfig: () => ({ ...DEFAULT_CONFIG, githubSyncMode: mode }),
          slug: "alpha",
          prNumber: 7,
          paseoHome,
          runner,
          renderPng: async () => ({
            png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]),
            width: 1280,
            height: 800,
            scale: 1,
          }),
        }),
      ).rejects.toThrow(/turned off/i);
      expect(commentWriteCalled).toBe(false);
    }

    // 5. resolveDesignConflict (keep-local): create conflict then flip sync off after `commit-tree` -> zero git push.
    const homeOther = path.join(tempRoot, "d4-other");
    const storageOther = path.join(homeOther, EXTERNAL_DESIGN_DIR, "ws-o");
    await syncWorkspaceDesigns({
      storageRoot: storageOther,
      workspaceRoot: work,
      config: DEFAULT_CONFIG,
      paseoHome: homeOther,
      runner: cleanRunner,
    });
    await writeDesignFixture(storageOther, "alpha", {
      designId: "d-d4alpha1",
      title: "Alpha remote",
      html: "<!doctype html><body><h1>REMOTE</h1></body>",
    });
    await syncWorkspaceDesigns({
      storageRoot: storageOther,
      workspaceRoot: work,
      config: DEFAULT_CONFIG,
      paseoHome: homeOther,
      runner: cleanRunner,
    });
    await writeDesignFixture(storageRoot, "alpha", {
      designId: "d-d4alpha1",
      title: "Alpha local",
      html: "<!doctype html><body><h1>LOCAL</h1></body>",
    });
    const conflict = await syncWorkspaceDesigns({
      storageRoot,
      workspaceRoot: work,
      config: DEFAULT_CONFIG,
      paseoHome,
      runner: cleanRunner,
    });
    expect(conflict.results[0]?.action).toBe("conflict");

    {
      let mode: "auto-private" | "off" = "auto-private";
      let pushCalled = false;
      const runner = makePrivateRepoRunner(origin, "acme/d4push", "R_kgDOd4p", {
        onRun: (cmd, args) => {
          if (cmd === "git" && args.includes("push")) pushCalled = true;
        },
        onAfterRun: (cmd, args) => {
          if (cmd === "git" && args.includes("commit-tree")) mode = "off";
        },
      });
      await expect(
        resolveDesignConflict({
          storageRoot,
          workspaceRoot: work,
          config: DEFAULT_CONFIG,
          getConfig: () => ({ ...DEFAULT_CONFIG, githubSyncMode: mode }),
          slug: "alpha",
          strategy: "keep-local",
          paseoHome,
          runner,
        }),
      ).rejects.toThrow(/turned off/i);
      expect(pushCalled).toBe(false);
    }
  });

  test("turning sync off mid-pull (after bundle read, before install) blocks local install across all 3 pull paths", async () => {
    const { origin, work } = await initGitRepoWithBareOrigin(tempRoot, "d4-pull", "acme/d4pull");
    const homeA = path.join(tempRoot, "d4-pull-a");
    const storageA = path.join(homeA, EXTERNAL_DESIGN_DIR, "ws-a");
    await writeDesignFixture(storageA, "beta", {
      designId: "d-d4beta01",
      title: "Beta Remote",
      html: "<!doctype html><body><h1>BETA REMOTE</h1></body>",
    });
    const cleanRunner = makePrivateRepoRunner(origin, "acme/d4pull", "R_kgDOd4pl");
    await syncWorkspaceDesigns({
      storageRoot: storageA,
      workspaceRoot: work,
      config: DEFAULT_CONFIG,
      paseoHome: homeA,
      runner: cleanRunner,
    });

    // 1. syncWorkspaceDesigns (pull_remote): flip sync off after `cat-file` -> beta MUST NOT be installed.
    {
      const homeB = path.join(tempRoot, "d4-pull-sync");
      const storageB = path.join(homeB, EXTERNAL_DESIGN_DIR, "ws-b");
      let mode: "auto-private" | "off" = "auto-private";
      const runner = makePrivateRepoRunner(origin, "acme/d4pull", "R_kgDOd4pl", {
        onAfterRun: (cmd, args) => {
          if (cmd === "git" && args.includes("cat-file")) mode = "off";
        },
      });
      const res = await syncWorkspaceDesigns({
        storageRoot: storageB,
        workspaceRoot: work,
        config: DEFAULT_CONFIG,
        getConfig: () => ({ ...DEFAULT_CONFIG, githubSyncMode: mode }),
        paseoHome: homeB,
        runner,
      });
      expect(res.policy).toBe("sync_off");
      expect(res.results[0]?.action).toBe("blocked");
      await expect(stat(path.join(storageB, "beta", "design.json"))).rejects.toThrow();
    }

    // 2. pullRemoteDesignOnly: flip sync off after `cat-file` -> throws and beta MUST NOT be installed.
    {
      const homeC = path.join(tempRoot, "d4-pull-only");
      const storageC = path.join(homeC, EXTERNAL_DESIGN_DIR, "ws-c");
      let mode: "auto-private" | "off" = "auto-private";
      const runner = makePrivateRepoRunner(origin, "acme/d4pull", "R_kgDOd4pl", {
        onAfterRun: (cmd, args) => {
          if (cmd === "git" && args.includes("cat-file")) mode = "off";
        },
      });
      const repo = (await detectGitHubRepo(work, { runner: cleanRunner }))!;
      await expect(
        pullRemoteDesignOnly({
          repo,
          storageRoot: storageC,
          workspaceId: "wks_c",
          workspaceRoot: work,
          slug: "beta",
          expectedDesignId: "d-d4beta01",
          config: DEFAULT_CONFIG,
          getConfig: () => ({ ...DEFAULT_CONFIG, githubSyncMode: mode }),
          paseoHome: homeC,
          runner,
        }),
      ).rejects.toThrow(/turned off/i);
      await expect(stat(path.join(storageC, "beta", "design.json"))).rejects.toThrow();
    }

    // 3. resolveDesignConflict (accept-remote): flip sync off after `cat-file` -> throws and local copy stays intact.
    {
      const homeD = path.join(tempRoot, "d4-pull-conflict");
      const storageD = path.join(homeD, EXTERNAL_DESIGN_DIR, "ws-d");
      await writeDesignFixture(storageD, "beta", {
        designId: "d-d4beta01",
        title: "Beta Local",
        html: "<!doctype html><body><h1>BETA LOCAL</h1></body>",
      });
      const conflict = await syncWorkspaceDesigns({
        storageRoot: storageD,
        workspaceRoot: work,
        config: DEFAULT_CONFIG,
        paseoHome: homeD,
        runner: cleanRunner,
      });
      expect(conflict.results[0]?.action).toBe("conflict");

      let mode: "auto-private" | "off" = "auto-private";
      const runner = makePrivateRepoRunner(origin, "acme/d4pull", "R_kgDOd4pl", {
        onAfterRun: (cmd, args) => {
          if (cmd === "git" && args.includes("cat-file")) mode = "off";
        },
      });
      await expect(
        resolveDesignConflict({
          storageRoot: storageD,
          workspaceRoot: work,
          config: DEFAULT_CONFIG,
          getConfig: () => ({ ...DEFAULT_CONFIG, githubSyncMode: mode }),
          slug: "beta",
          strategy: "accept-remote",
          paseoHome: homeD,
          runner,
        }),
      ).rejects.toThrow(/turned off/i);
      const html = await readFile(path.join(storageD, "beta", "main.html"), "utf8");
      expect(html).toContain("BETA LOCAL");
      expect(html).not.toContain("BETA REMOTE");
    }

    // 4. syncCatalogWithRemote: flip sync off after `cat-file` reading remote catalog -> local catalog must NOT be merged.
    {
      await mutateLocalHomeCatalog({
        paseoHome: homeA,
        scopeType: "repo",
        scopeId: "acme/d4pull",
        designId: "d-d4beta01",
        slug: "beta",
        patch: { pinned: true },
      });
      const repoA = (await detectGitHubRepo(work, { runner: cleanRunner }))!;
      const pushedCat = await syncCatalogWithRemote({
        repo: repoA,
        config: DEFAULT_CONFIG,
        paseoHome: homeA,
        runner: cleanRunner,
      });
      expect(pushedCat.pushed).toBe(true);

      const homeE = path.join(tempRoot, "d4-cat-pull");
      let mode: "auto-private" | "off" = "auto-private";
      const runner = makePrivateRepoRunner(origin, "acme/d4pull", "R_kgDOd4pl", {
        onAfterRun: (cmd, args) => {
          if (cmd === "git" && args.includes("cat-file")) mode = "off";
        },
      });
      const res = await syncCatalogWithRemote({
        repo: repoA,
        config: DEFAULT_CONFIG,
        getConfig: () => ({ ...DEFAULT_CONFIG, githubSyncMode: mode }),
        paseoHome: homeE,
        runner,
      });
      expect(res.policy).toBe("sync_off");
      expect(res.localChanged).toBe(false);
      expect(res.pushed).toBe(false);
      const localAfter = await readLocalHomeCatalog(homeE);
      expect(localAfter.scopes[catalogScopeKey("repo", "acme/d4pull")]).toBeUndefined();
    }
  });
});
