import { afterEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  COMMENTS_FILE,
  MANIFEST_FILE,
  type Manifest,
  manifestSchema,
  projectLegacyWatchPaths,
} from "../shared/design";
import {
  DEFAULT_DESIGN_CANVAS_CONFIG,
  isDisallowedLivingModelTarget,
  isSmartRouterModelUnavailable,
  parseDesignCanvasConfig,
} from "../shared/settings";
import {
  analyzeLivingImpact,
  classifyArtboardKind,
  listAllowedLivingModels,
  resolveLivingModelConfig,
} from "../server/living-impact";
import {
  CANDIDATE_READY_MARKER,
  checkLivingDesigns,
  commitLivingRefresh,
  discardLivingCandidate,
  installLivingCandidate,
  markLivingAligned,
  readCandidateReadyMarker,
  restoreLivingBaselines,
  startLivingRefresh,
} from "../server/living";
import { createDesignTools, createRefreshTools } from "../server/tools";
import { registerHandlers } from "../server/handlers";
import { applyLivingCandidate } from "../shared/rpc";
import { readAuthors } from "../server/authors";
import { listKeptVersions } from "../server/history";
import * as store from "../server/store";
import type { PaseoApi } from "../server/workspace";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `dc-impact-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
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

/** Creates a minimal valid lossless WebP buffer with arbitrary width & height (VP8L header). */
function makeWebpBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8L", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  buf[20] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  buf.writeUInt32LE(bits >>> 0, 21);
  return buf;
}

/** Creates a minimal valid PNG header buffer with arbitrary width & height. */
function makePngBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

async function initRepoWithOrigin(): Promise<{ repoDir: string; originDir: string; initialCommit: string }> {
  const root = await makeTempDir("repo");
  const originDir = path.join(root, "origin.git");
  const repoDir = path.join(root, "work");
  await mkdir(originDir, { recursive: true });
  await mkdir(repoDir, { recursive: true });
  await git(originDir, ["init", "--bare", "-b", "main"]);
  await git(repoDir, ["init", "-b", "main"]);
  await git(repoDir, ["remote", "add", "origin", originDir]);
  await mkdir(path.join(repoDir, "src/home"), { recursive: true });
  await mkdir(path.join(repoDir, "src/profile"), { recursive: true });
  await mkdir(path.join(repoDir, "src/shared"), { recursive: true });
  await writeFile(path.join(repoDir, "src/home/HomeView.tsx"), "export const HomeView = () => <div>Home v1</div>;\n");
  await writeFile(path.join(repoDir, "src/profile/ProfileView.tsx"), "export const ProfileView = () => <div>Profile v1</div>;\n");
  await writeFile(path.join(repoDir, "src/shared/Theme.css"), ":root { --accent: #3366ff; }\n");
  await git(repoDir, ["add", "."]);
  await git(repoDir, ["commit", "-m", "initial"]);
  await git(repoDir, ["push", "-u", "origin", "main"]);
  const initialCommit = await git(repoDir, ["rev-parse", "HEAD"]);
  return { repoDir, originDir, initialCommit };
}

function makeMockPaseo(options?: {
  providers?: Array<{
    provider: string;
    enabled: boolean;
    status?: string;
    label?: string;
    models: Array<{ id: string; label?: string; description?: string; isDefault?: boolean; isSelectable?: boolean }>;
  }>;
  onCreateAgent?: (input: unknown) => { id: string } | Promise<{ id: string }>;
  agentStatuses?: Map<string, string>;
}): { paseo: PaseoApi; spawned: Array<Record<string, unknown>> } {
  const spawned: Array<Record<string, unknown>> = [];
  const providers = options?.providers ?? [
    {
      provider: "smart-router",
      enabled: true,
      label: "Smart Router",
      models: [
        { id: "feature", label: "Feature · Gemini Neon", description: "Feature", isDefault: true },
        { id: "design", label: "Design / UI · Claude Opus 5.6", description: "Claude Code Opus 5.6" },
        { id: "general", label: "General · Gemini Neon", description: "Antigravity high" },
        { id: "mechanical", label: "Mechanical · Gemini Helium", description: "Antigravity Gemini Helium xhigh" },
      ],
    },
    {
      provider: "antigravity",
      enabled: true,
      label: "Antigravity",
      models: [
        { id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true },
        { id: "gemini-helium", label: "Gemini Helium" },
      ],
    },
  ];
  const agentStatuses = options?.agentStatuses ?? new Map<string, string>();
  const agentMeta = new Map<
    string,
    { provider: string; model: string; metadata: Record<string, unknown>; labels: Record<string, string>; background: boolean }
  >();
  const paseo = {
    providers: {
      snapshot: async () => ({ entries: providers }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (req: Record<string, unknown>) => {
            spawned.push(req);
            if (options?.onCreateAgent) return options.onCreateAgent(req);
            const id = `bg-agent-${spawned.length}`;
            const cfg = (req.config ?? {}) as { provider?: string };
            const requested = String(cfg.provider ?? "smart-router/mechanical");
            const isRouter = requested.startsWith("smart-router/");
            const routeId = isRouter ? requested.slice("smart-router/".length) : null;
            const resolvedProvider = isRouter ? "antigravity" : requested.split("/")[0] || "antigravity";
            const resolvedModel = isRouter ? "gemini-helium" : requested.split("/")[1] || "gemini-helium";
            agentStatuses.set(id, "idle");
            const meta = {
              provider: resolvedProvider,
              model: resolvedModel,
              background: Boolean(req.background),
              labels: { ...((req.labels as Record<string, string>) ?? {}) },
              metadata: {
                ...((req.metadata as Record<string, unknown>) ?? {}),
                ...(routeId
                  ? { "smart-router.route": { routeId, provider: resolvedProvider, model: resolvedModel, switches: [] } }
                  : {}),
              },
            };
            agentMeta.set(id, meta);
            return { id, current: () => ({ id, status: agentStatuses.get(id) ?? "idle", ...meta }) };
          },
        },
      }),
    },
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          const meta = agentMeta.get(id);
          return {
            agent: {
              id,
              status: agentStatuses.get(id) ?? "idle",
              ...(meta ?? { provider: "antigravity", model: "gemini-helium" }),
            },
          };
        },
        send: async () => {},
        archive: async () => {
          agentStatuses.set(id, "closed");
        },
      }),
    },
  } as unknown as PaseoApi;
  return { paseo, spawned };
}

async function seedHtmlDesign(
  storageRoot: string,
  slug: string,
  manifest: Manifest,
  boards: Record<string, string>,
  extraFiles?: Record<string, Buffer | string>,
): Promise<string> {
  await store.initCanvas(storageRoot);
  const dir = path.join(storageRoot, slug);
  await mkdir(dir, { recursive: true });
  await store.writeManifest(storageRoot, slug, manifest);
  for (const [file, html] of Object.entries(boards)) {
    await writeFile(path.join(dir, file), html, "utf8");
  }
  for (const [rel, content] of Object.entries(extraFiles ?? {})) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  return dir;
}

describe("Living Design schema compatibility & config hash", () => {
  test("top-level livingScopes survives simulated older-host manifest rewrite and projects valid legacy watchPaths", () => {
    const manifest: Manifest = manifestSchema.parse({
      version: 1,
      designId: "d-compat01",
      title: "Compat Test",
      kind: "prototype",
      artboards: [
        { id: "home", title: "Home", file: "home.html", width: 390 },
        { id: "profile", title: "Profile", file: "profile.html", width: 390 },
      ],
      living: {
        watchPaths: ["src/home", "src/profile", "src/shared"],
        sourceRef: "main",
        reflectedCommit: "a".repeat(40),
      },
      livingScopes: {
        version: 1,
        sharedWatchPaths: ["src/shared"],
        ignorePaths: ["**/*.stories.tsx"],
        artboards: {
          home: { watchPaths: ["src/home"], reflectedCommit: "b".repeat(40), kind: "html" },
          profile: { watchPaths: ["src/profile"], kind: "screenshot" },
        },
      },
    });

    // Simulate an older host running the pre-upgrade schema (loose top-level, strict nested living).
    const legacyManifestSchema = z.looseObject({
      version: z.literal(1),
      designId: z.string().optional(),
      title: z.string(),
      kind: z.string(),
      artboards: z.array(z.object({ id: z.string(), title: z.string(), file: z.string(), width: z.number() })),
      living: z
        .object({
          watchPaths: z.array(z.string()).min(1),
          sourceRef: z.string().optional(),
          reflectedCommit: z.string().nullable(),
        })
        .optional(),
    });
    const roundTripped = legacyManifestSchema.parse(JSON.parse(JSON.stringify(manifest)));
    const reparsed = manifestSchema.parse({ ...roundTripped, title: "Renamed By Old Host" });
    expect(reparsed.livingScopes?.artboards.home?.watchPaths).toEqual(["src/home"]);
    expect(reparsed.livingScopes?.artboards.home?.reflectedCommit).toBe("b".repeat(40));
    expect(reparsed.livingScopes?.artboards.profile?.kind).toBe("screenshot");
    expect(reparsed.livingScopes?.ignorePaths).toEqual(["**/*.stories.tsx"]);
  });

  test("computeLivingConfigHash stays identical on first partial per-artboard alignment so livingAuth is never invalidated", () => {
    const legacyLiving = {
      watchPaths: ["src/home", "src/profile"],
      sourceRef: "main",
      reflectedCommit: "a".repeat(40),
    };
    const legacyHash = store.computeLivingConfigHash(legacyLiving);
    const afterPartialAlign = store.computeLivingConfigHash(legacyLiving, {
      version: 1,
      artboards: {
        home: { reflectedCommit: "b".repeat(40) },
      },
    });
    expect(afterPartialAlign).toBe(legacyHash);
  });
});

describe("Screenshot vs HTML classification (WebP, PNG, small logo HTML)", () => {
  test("classifies multi-WebP gallery without .uikit-hit (overview-index pattern) and PNG screenshot boards as screenshot, while keeping logo HTML as html", async () => {
    const root = await makeTempDir("classify");
    const designDir = path.join(root, "demo");
    await mkdir(path.join(designDir, "assets"), { recursive: true });
    await writeFile(path.join(designDir, "assets/shot1.webp"), makeWebpBuffer(390, 844));
    await writeFile(path.join(designDir, "assets/shot2.webp"), makeWebpBuffer(390, 844));
    await writeFile(path.join(designDir, "assets/screen.png"), makePngBuffer(402, 874));
    await writeFile(path.join(designDir, "assets/logo.png"), makePngBuffer(64, 64));

    const overviewHtml = `<!doctype html><html><body><main><h1>Overview</h1><img src="assets/shot1.webp"><img src="assets/shot2.webp"></main></body></html>`;
    const overlayHtml = `<!doctype html><html><body><div class="phone"><img src="assets/screen.png"><div class="uikit-hit" data-uikit-class="UIButton"></div></div></body></html>`;
    const prototypeHtml = `<!doctype html><html><body><header><img src="assets/logo.png" width="32" height="32"><nav><button>Home</button><button>Settings</button></nav></header><form><input type="text"><button type="submit">Save</button><button type="button">Cancel</button></form></body></html>`;

    await writeFile(path.join(designDir, "overview.html"), overviewHtml);
    await writeFile(path.join(designDir, "overlay.html"), overlayHtml);
    await writeFile(path.join(designDir, "proto.html"), prototypeHtml);

    const overviewKind = await classifyArtboardKind(designDir, "overview.html");
    const overlayKind = await classifyArtboardKind(designDir, "overlay.html");
    const protoKind = await classifyArtboardKind(designDir, "proto.html");
    const overridden = await classifyArtboardKind(designDir, "overview.html", "html");

    expect(overviewKind.kind).toBe("screenshot");
    expect(overlayKind.kind).toBe("screenshot");
    expect(protoKind.kind).toBe("html");
    expect(overridden.kind).toBe("html");
    expect(overridden.source).toBe("explicit");
  });
});

describe("Per-artboard impact analysis, multi-baseline diffs, renames & noise filtering", () => {
  test("tracks separate baselines, catches renamed-out files, filters pure test/comment noise, and separates dirty paths", async () => {
    const { repoDir, initialCommit } = await initRepoWithOrigin();
    const storageRoot = await makeTempDir("storage");

    // Commit 2: real UI change in home + pure test & comment-only change in profile.
    await writeFile(path.join(repoDir, "src/home/HomeView.tsx"), "export const HomeView = () => <div>Home v2</div>;\n");
    await writeFile(path.join(repoDir, "src/profile/ProfileView.test.tsx"), "test('ok', () => {});\n");
    await writeFile(
      path.join(repoDir, "src/profile/ProfileView.tsx"),
      "// added doc comment only\nexport const ProfileView = () => <div>Profile v1</div>;\n",
    );
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "home ui + profile test/comment noise"]);
    await git(repoDir, ["push", "origin", "main"]);
    const commit2 = await git(repoDir, ["rev-parse", "HEAD"]);

    // Commit 3: rename ProfileView.tsx OUT of src/profile into src/legacy/ProfileView.tsx!
    await mkdir(path.join(repoDir, "src/legacy"), { recursive: true });
    await git(repoDir, ["mv", "src/profile/ProfileView.tsx", "src/legacy/ProfileView.tsx"]);
    await git(repoDir, ["commit", "-m", "move profile view out of watched dir"]);
    await git(repoDir, ["push", "origin", "main"]);
    const commit3 = await git(repoDir, ["rev-parse", "HEAD"]);

    // Dirty uncommitted change on home.
    await writeFile(path.join(repoDir, "src/home/HomeView.tsx"), "export const HomeView = () => <div>Home dirty</div>;\n");

    const manifest: Manifest = manifestSchema.parse({
      version: 1,
      designId: "d-impact01",
      title: "Multi-Board App",
      kind: "prototype",
      artboards: [
        { id: "home", title: "Home", file: "home.html", width: 390 },
        { id: "profile", title: "Profile", file: "profile.html", width: 390 },
      ],
      living: {
        watchPaths: ["src/home", "src/profile"],
        sourceRef: "main",
        reflectedCommit: initialCommit,
      },
      livingScopes: {
        version: 1,
        artboards: {
          // Home is already aligned at commit2 (so committed home diff to commit3 is empty, only dirty!).
          home: { watchPaths: ["src/home"], reflectedCommit: commit2, kind: "html" },
          // Profile is at initialCommit -> commit2 noise filtered, commit3 rename-out MUST be caught!
          profile: { watchPaths: ["src/profile"], reflectedCommit: initialCommit, kind: "html" },
        },
      },
    });
    await seedHtmlDesign(storageRoot, "app", manifest, {
      "home.html": "<!doctype html><html><body><main>Home</main></body></html>",
      "profile.html": "<!doctype html><html><body><main>Profile</main></body></html>",
    });

    const report = await analyzeLivingImpact({
      storageRoot,
      workspaceRoot: repoDir,
      slug: "app",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
    });

    expect(report.targetCommit).toBe(commit3);
    expect(report.targetSource).toBe("origin");

    const homeBoard = report.artboards.find((b) => b.artboardId === "home")!;
    const profileBoard = report.artboards.find((b) => b.artboardId === "profile")!;

    // Home has ZERO committed changes since commit2 (only dirty local worktree changes).
    expect(homeBoard.uiChangedPaths).toEqual([]);
    expect(homeBoard.dirtyPaths).toEqual(["src/home/HomeView.tsx"]);
    expect(homeBoard.status).toBe("fresh");

    // Profile catches the renamed-out file in uiChangedPaths, while filtering the .test.tsx file into filteredPaths!
    expect(profileBoard.uiChangedPaths).toContain("src/profile/ProfileView.tsx");
    expect(profileBoard.filteredPaths.some((f) => f.path === "src/profile/ProfileView.test.tsx")).toBe(true);
    expect(profileBoard.status).toBe("stale");
    expect(report.staleArtboardCount).toBe(1);
  });

  test("pure test/comment-only changes do NOT mark an artboard stale", async () => {
    const { repoDir, initialCommit } = await initRepoWithOrigin();
    const storageRoot = await makeTempDir("noise");
    await writeFile(
      path.join(repoDir, "src/home/HomeView.tsx"),
      "// just a comment\nexport const HomeView = () => <div>Home v1</div>;\n",
    );
    await writeFile(path.join(repoDir, "src/home/HomeView.test.tsx"), "test('noop', () => {});\n");
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "comment + test only"]);
    await git(repoDir, ["push", "origin", "main"]);

    const manifest: Manifest = manifestSchema.parse({
      version: 1,
      designId: "d-noise01",
      title: "Noise Test",
      kind: "prototype",
      artboards: [{ id: "home", title: "Home", file: "home.html", width: 390 }],
      living: { watchPaths: ["src/home"], sourceRef: "main", reflectedCommit: initialCommit },
      livingScopes: { version: 1, artboards: { home: { watchPaths: ["src/home"], kind: "html" } } },
    });
    await seedHtmlDesign(storageRoot, "noise", manifest, {
      "home.html": "<!doctype html><html><body><main>Home</main></body></html>",
    });

    const report = await analyzeLivingImpact({
      storageRoot,
      workspaceRoot: repoDir,
      slug: "noise",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
    });
    expect(report.status).toBe("fresh");
    expect(report.staleArtboardCount).toBe(0);
    expect(report.artboards[0]!.filteredPaths.length).toBe(2);
  });
});

describe("Airtight lightweight model routing (hard Opus / design block)", () => {
  test("defaults to smart-router/mechanical, falls back cleanly, and strictly blocks design and Opus targets", async () => {
    const { paseo } = makeMockPaseo();
    const autoPicked = await resolveLivingModelConfig(paseo, DEFAULT_DESIGN_CANVAS_CONFIG);
    expect(autoPicked.provider).toBe("smart-router/mechanical");

    // Explicit general route allowed.
    const generalCfg = parseDesignCanvasConfig({ livingModelRoute: "smart-router/general" });
    expect((await resolveLivingModelConfig(paseo, generalCfg)).provider).toBe("smart-router/general");

    // Explicit smart-router/design MUST be rejected.
    const designCfg = parseDesignCanvasConfig({ livingModelRoute: "smart-router/design" });
    await expect(resolveLivingModelConfig(paseo, designCfg)).rejects.toThrow(/design|opus/i);

    // Explicit claude-opus MUST be rejected.
    const opusCfg = parseDesignCanvasConfig({ livingModelRoute: "claude/claude-opus-5-6" });
    await expect(resolveLivingModelConfig(paseo, opusCfg)).rejects.toThrow(/design|opus/i);

    // Tampered mechanical route whose live label/description points to Opus MUST be rejected!
    const { paseo: tamperedPaseo } = makeMockPaseo({
      providers: [
        {
          provider: "smart-router",
          enabled: true,
          models: [
            { id: "mechanical", label: "Mechanical · Claude Opus 5.6", description: "Opus 5.6" },
            { id: "design", label: "Design · Claude Opus 5.6", description: "Opus 5.6" },
          ],
        },
        {
          provider: "claude",
          enabled: true,
          models: [{ id: "claude-opus-5-6", label: "Claude Opus 5.6", isDefault: true }],
        },
      ],
    });
    await expect(resolveLivingModelConfig(tamperedPaseo, DEFAULT_DESIGN_CANVAS_CONFIG)).rejects.toThrow(/lightweight|opus/i);

    // Without smart-router, selects lightest non-Opus native model (helium/flash over heavier default).
    const { paseo: noRouterPaseo } = makeMockPaseo({
      providers: [
        {
          provider: "claude",
          enabled: true,
          models: [{ id: "claude-opus-5-6", label: "Claude Opus 5.6", isDefault: true }],
        },
        {
          provider: "antigravity",
          enabled: true,
          models: [
            { id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true },
            { id: "gemini-helium", label: "Gemini Helium" },
          ],
        },
      ],
    });
    const fallbackPicked = await resolveLivingModelConfig(noRouterPaseo, DEFAULT_DESIGN_CANVAS_CONFIG);
    expect(fallbackPicked.provider).toBe("antigravity/gemini-helium");
  });
});

describe("Zero-LLM check, remote_pull trust TOCTOU, screenshot protection & live-snapshot incremental install", () => {
  test("checkLivingDesigns NEVER spawns LLM agents on authorized designs", async () => {
    const { repoDir, initialCommit } = await initRepoWithOrigin();
    const storageRoot = await makeTempDir("zero-llm");
    await writeFile(path.join(repoDir, "src/home/HomeView.tsx"), "export const HomeView = () => <div>Changed</div>;\n");
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "ui change"]);
    await git(repoDir, ["push", "origin", "main"]);

    const manifest: Manifest = manifestSchema.parse({
      version: 1,
      designId: "d-zerollm1",
      title: "Zero LLM On Open",
      kind: "prototype",
      artboards: [{ id: "home", title: "Home", file: "home.html", width: 390 }],
      living: { watchPaths: ["src/home"], sourceRef: "main", reflectedCommit: initialCommit },
    });
    await seedHtmlDesign(storageRoot, "zero", manifest, {
      "home.html": "<!doctype html><html><body><main>Home</main></body></html>",
    });
    await store.recordLivingAuth(storageRoot, "zero", {
      authorized: true,
      designId: "d-zerollm1",
      livingConfigHash: store.computeLivingConfigHash(manifest.living!),
      authorizedAt: Date.now(),
      source: "local_tool",
    });

    const { paseo, spawned } = makeMockPaseo();
    const checked = await checkLivingDesigns({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: "ws-1",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo,
    });
    expect(spawned.length).toBe(0);
    expect(checked.items[0]?.status).toBe("stale");
  });

  test("remote_pull requires TOCTOU-bound authorizeLocal confirmation; screenshot artboards are refused; incremental install preserves untouched artboards & rejects shared CSS tampering", async () => {
    const { repoDir, initialCommit } = await initRepoWithOrigin();
    const storageRoot = await makeTempDir("inc-refresh");
    const paseoHome = await makeTempDir("paseo-home");

    await writeFile(path.join(repoDir, "src/home/HomeView.tsx"), "export const HomeView = () => <div>Home v2</div>;\n");
    await writeFile(path.join(repoDir, "src/profile/ProfileView.tsx"), "export const ProfileView = () => <div>Profile v2</div>;\n");
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "update home and profile"]);
    await git(repoDir, ["push", "origin", "main"]);
    const targetCommit = await git(repoDir, ["rev-parse", "HEAD"]);

    const manifest: Manifest = manifestSchema.parse({
      version: 1,
      designId: "d-incref01",
      title: "Mixed Design",
      kind: "prototype",
      artboards: [
        { id: "home", title: "Home", file: "home.html", width: 390 },
        { id: "profile", title: "Profile", file: "profile.html", width: 390 },
        { id: "shots", title: "Real Shots", file: "shots.html", width: 390 },
      ],
      living: {
        watchPaths: ["src/home", "src/profile"],
        sourceRef: "main",
        reflectedCommit: initialCommit,
      },
      livingScopes: {
        version: 1,
        artboards: {
          home: { watchPaths: ["src/home"], kind: "html" },
          profile: { watchPaths: ["src/profile"], kind: "html" },
          shots: { watchPaths: ["src/home"], kind: "screenshot" },
        },
      },
    });
    const designDir = await seedHtmlDesign(
      storageRoot,
      "mixed",
      manifest,
      {
        "home.html": "<!doctype html><html><head><link rel=\"stylesheet\" href=\"styles.css\"></head><body><main data-dc-id=\"h1\">Home v1</main></body></html>",
        "profile.html": "<!doctype html><html><head><link rel=\"stylesheet\" href=\"styles.css\"></head><body><main data-dc-id=\"p1\">Profile v1</main></body></html>",
        "shots.html": "<!doctype html><html><body><img src=\"assets/s1.webp\"></body></html>",
      },
      {
        "styles.css": "body { color: #111; }\n",
        "assets/s1.webp": makeWebpBuffer(390, 844),
      },
    );

    // Mark as unauthorized remote_pull.
    const configHash = store.computeLivingConfigHash(manifest.living!, manifest.livingScopes);
    await store.recordLivingAuth(storageRoot, "mixed", {
      authorized: false,
      designId: "d-incref01",
      livingConfigHash: configHash,
      authorizedAt: Date.now(),
      source: "remote_pull",
    });

    const { paseo, spawned } = makeMockPaseo();

    // 1. Without authorizeLocal, startLivingRefresh MUST refuse.
    await expect(
      startLivingRefresh({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: "ws-1",
        slug: "mixed",
        artboardIds: ["home"],
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/authoriz|confirm/i);
    expect(spawned.length).toBe(0);

    // 2a. Missing any of the four anchors on authorizeLocal MUST fail closed (H2)!
    await expect(
      startLivingRefresh({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: "ws-1",
        slug: "mixed",
        artboardIds: ["home"],
        authorizeLocal: true,
        expectedDesignId: "d-incref01",
        expectedLivingConfigHash: configHash,
        expectedTargetCommit: targetCommit,
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/four preview anchors/i);
    expect(spawned.length).toBe(0);

    // 2b. With mismatched designId anchor (TOCTOU) even when all four anchors supplied, authorizeLocal MUST fail closed!
    const impactBefore = await analyzeLivingImpact({
      storageRoot,
      workspaceRoot: repoDir,
      slug: "mixed",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
    });
    await expect(
      startLivingRefresh({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: "ws-1",
        slug: "mixed",
        artboardIds: ["home"],
        authorizeLocal: true,
        expectedDesignId: "d-wrong999",
        expectedLivingConfigHash: configHash,
        expectedTargetCommit: targetCommit,
        expectedLiveDigest: impactBefore.liveDigest!,
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/changed|mismatch|identity/i);
    expect(spawned.length).toBe(0);

    // 3. Screenshot artboard MUST be refused even with valid authorization!
    await expect(
      startLivingRefresh({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: "ws-1",
        slug: "mixed",
        artboardIds: ["shots"],
        authorizeLocal: true,
        expectedDesignId: "d-incref01",
        expectedLivingConfigHash: configHash,
        expectedTargetCommit: targetCommit,
        expectedLiveDigest: impactBefore.liveDigest,
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/screenshot/i);
    expect(spawned.length).toBe(0);

    // 4. Valid authorizeLocal + HTML artboard ["home"] starts on smart-router/mechanical!
    const started = await startLivingRefresh({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: "ws-1",
      slug: "mixed",
      artboardIds: ["home"],
      authorizeLocal: true,
      expectedDesignId: "d-incref01",
      expectedLivingConfigHash: configHash,
      expectedTargetCommit: targetCommit,
      expectedLiveDigest: impactBefore.liveDigest,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo,
      paseoHome,
    });
    expect(started.status).toBe("running");
    expect(await listKeptVersions(storageRoot, "mixed")).toHaveLength(1);
    expect(started.resolvedModel).toBe("antigravity/gemini-helium");
    expect(spawned.length).toBe(1);
    expect((spawned[0]!.config as Record<string, unknown>).provider).toBe("smart-router/mechanical");

    // 5. Settle finished running candidate to candidate_ready, then simulate tampering with shared styles.css -> MUST refuse install!
    const canvasNow = await store.readCanvasFileStrict(storageRoot);
    const runState = canvasNow!.livingState!.mixed!;
    const candDir = runState.candidateDir!;
    await writeFile(
      path.join(candDir, "home.html"),
      "<!doctype html><html><head><link rel=\"stylesheet\" href=\"styles.css\"></head><body><main data-dc-id=\"h1\">Home v2</main></body></html>",
    );
    await writeFile(path.join(candDir, "styles.css"), "body { color: #ff0000; }\n");
    await writeFile(
      path.join(candDir, CANDIDATE_READY_MARKER),
      JSON.stringify({ targetCommit, runId: runState.runId, selectedArtboardIds: ["home"], completedAt: Date.now() }),
    );
    const settledTampered = await checkLivingDesigns({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: "ws-1",
      slug: "mixed",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo,
      paseoHome,
    });
    expect(settledTampered.items[0]?.status).toBe("candidate_ready");

    const tamperRes = await installLivingCandidate({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: "ws-1",
      slug: "mixed",
      expectedRunId: runState.runId,
      paseoHome,
      paseo,
    });
    expect(tamperRes.appliedCommit).toBeNull();
    expect(tamperRes.reason).toMatch(/shared|styles\.css|unselected|outside/i);

    // 6. Restore styles.css in candidate so ONLY selected home.html changed -> install succeeds!
    await writeFile(path.join(candDir, "styles.css"), "body { color: #111; }\n");
    // Even if candidate had a stale/malicious design.json title or tried to drop comments, live snapshot base wins!
    await writeFile(path.join(candDir, MANIFEST_FILE), JSON.stringify({ ...manifest, title: "HACKED TITLE" }));

    const applied = await installLivingCandidate({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: "ws-1",
      slug: "mixed",
      expectedRunId: runState.runId,
      paseoHome,
      paseo,
    });
    expect(applied.status).toBe("applied");
    expect(applied.appliedCommit).toBe(targetCommit);
    expect([...(await readAuthors(storageRoot, "mixed")).values()]).toEqual([{ kind: "sync" }]);

    // Verify home.html updated, profile.html + styles.css untouched, manifest title preserved, and ONLY home advanced reflectedCommit!
    const liveHome = await readFile(path.join(designDir, "home.html"), "utf8");
    const liveProfile = await readFile(path.join(designDir, "profile.html"), "utf8");
    const liveManifest = (await store.readManifest(storageRoot, "mixed")).manifest!;
    expect(liveHome).toContain("Home v2");
    expect(liveProfile).toContain("Profile v1");
    expect(liveManifest.title).toBe("Mixed Design");
    expect(liveManifest.livingScopes?.artboards.home?.reflectedCommit).toBe(targetCommit);
    expect(liveManifest.livingScopes?.artboards.profile?.reflectedCommit).toBeUndefined();
    expect(liveManifest.living?.reflectedCommit).toBe(initialCommit);

    // Re-analyze: home is now fresh, profile & shots are still stale!
    const afterImpact = await analyzeLivingImpact({
      storageRoot,
      workspaceRoot: repoDir,
      slug: "mixed",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
    });
    expect(afterImpact.artboards.find((b) => b.artboardId === "home")?.status).toBe("fresh");
    expect(afterImpact.artboards.find((b) => b.artboardId === "profile")?.status).toBe("stale");
  });

  test("partial alignment invalidates overlapping candidate", async () => {
    const { repoDir, initialCommit } = await initRepoWithOrigin();
    const storageRoot = await makeTempDir("align-inv");
    const paseoHome = await makeTempDir("paseo-home-align");

    await writeFile(path.join(repoDir, "src/home/HomeView.tsx"), "export const HomeView = () => <div>v2</div>;\n");
    await writeFile(path.join(repoDir, "src/profile/ProfileView.tsx"), "export const ProfileView = () => <div>v2</div>;\n");
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "both changed"]);
    await git(repoDir, ["push", "origin", "main"]);
    const targetCommit = await git(repoDir, ["rev-parse", "HEAD"]);

    const manifest: Manifest = manifestSchema.parse({
      version: 1,
      designId: "d-align01",
      title: "Align Invalidation",
      kind: "prototype",
      artboards: [
        { id: "home", title: "Home", file: "home.html", width: 390 },
        { id: "profile", title: "Profile", file: "profile.html", width: 390 },
      ],
      living: { watchPaths: ["src/home", "src/profile"], sourceRef: "main", reflectedCommit: initialCommit },
      livingScopes: {
        version: 1,
        artboards: {
          home: { watchPaths: ["src/home"], kind: "html" },
          profile: { watchPaths: ["src/profile"], kind: "html" },
        },
      },
    });
    await seedHtmlDesign(storageRoot, "align", manifest, {
      "home.html": "<!doctype html><html><body>Home v1</body></html>",
      "profile.html": "<!doctype html><html><body>Profile v1</body></html>",
    });

    // Authorize & start a refresh for ["home", "profile"], then align "home" -> candidate MUST be superseded!
    const impact = await analyzeLivingImpact({
      storageRoot,
      workspaceRoot: repoDir,
      slug: "align",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
    });
    const { paseo } = makeMockPaseo();
    const updatedManifest = (await store.readManifest(storageRoot, "align")).manifest!;
    const started = await startLivingRefresh({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: "ws-1",
      slug: "align",
      artboardIds: ["home", "profile"],
      authorizeLocal: true,
      expectedDesignId: "d-align01",
      expectedLivingConfigHash: store.computeLivingConfigHash(updatedManifest.living!, updatedManifest.livingScopes),
      expectedTargetCommit: targetCommit,
      expectedLiveDigest: impact.liveDigest,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo,
      paseoHome,
    });
    expect(started.status).toBe("running");

    await markLivingAligned({
      storageRoot,
      workspaceRoot: repoDir,
      slug: "align",
      artboardIds: ["home"],
      targetCommit,
    });

    const canvasAfterAlign = await store.readCanvasFileStrict(storageRoot);
    expect(canvasAfterAlign?.livingState?.align?.status).toBe("superseded");
  });

  test("discardLivingCandidate rejects mismatched expectedRunId and preserves staleArtboardIds on valid discard", async () => {
    const { repoDir, initialCommit } = await initRepoWithOrigin();
    const storageRoot = await makeTempDir("discard-runid");
    const paseoHome = await makeTempDir("paseo-home-disc");
    await writeFile(path.join(repoDir, "src/home/HomeView.tsx"), "export const HomeView = () => <div>v2</div>;\n");
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "v2"]);
    await git(repoDir, ["push", "origin", "main"]);
    const targetCommit = await git(repoDir, ["rev-parse", "HEAD"]);

    const manifest: Manifest = manifestSchema.parse({
      version: 1,
      designId: "d-disc01",
      title: "Discard Guard",
      kind: "prototype",
      artboards: [{ id: "home", title: "Home", file: "home.html", width: 390 }],
      living: { watchPaths: ["src/home"], sourceRef: "main", reflectedCommit: initialCommit },
      livingScopes: { version: 1, artboards: { home: { watchPaths: ["src/home"], kind: "html" } } },
    });
    await seedHtmlDesign(storageRoot, "disc", manifest, {
      "home.html": "<!doctype html><html><body>Home v1</body></html>",
    });
    await store.recordLivingAuth(storageRoot, "disc", {
      authorized: true,
      designId: "d-disc01",
      livingConfigHash: store.computeLivingConfigHash(manifest.living!, manifest.livingScopes),
      authorizedAt: Date.now(),
      source: "local_tool",
    });

    const { paseo } = makeMockPaseo();
    const started = await startLivingRefresh({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: "ws-1",
      slug: "disc",
      artboardIds: ["home"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo,
      paseoHome,
    });

    // Wrong runId MUST NOT discard the active run!
    const wrong = await discardLivingCandidate({
      storageRoot,
      workspaceRoot: repoDir,
      slug: "disc",
      expectedRunId: "ref-wrong999",
      paseoHome,
    });
    expect(wrong.error).toMatch(/does not match/i);
    const stillActive = await store.readCanvasFileStrict(storageRoot);
    expect(stillActive.livingState?.disc?.runId).toBe(started.runId);

    // Matching runId discards cleanly AND preserves staleArtboardIds!
    const ok = await discardLivingCandidate({
      storageRoot,
      workspaceRoot: repoDir,
      slug: "disc",
      expectedRunId: started.runId,
      paseoHome,
    });
    expect(ok.error).toBeNull();
    expect(ok.status).toBe("stale");
    const afterDiscard = await store.readCanvasFileStrict(storageRoot);
    expect(afterDiscard.livingState?.disc?.staleArtboardIds).toEqual(["home"]);
    expect(afterDiscard.livingState?.disc?.runId).toBeNull();
    expect(afterDiscard.livingState?.disc?.targetCommit).toBe(targetCommit);
  });
});

describe("Cross-family code review regressions (C1-C2, H1-H6, M1-M5)", () => {
  test("C1: concurrent external comment + unselected HTML edit right before swap is caught and rolled back atomically", async () => {
    const { repoDir, initialCommit } = await initRepoWithOrigin();
    const storageRoot = await makeTempDir("c1-race");
    const paseoHome = await makeTempDir("c1-home");

    await writeFile(path.join(repoDir, "src/home/HomeView.tsx"), "export const HomeView = () => <div>Home v2</div>;\n");
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "home v2"]);
    await git(repoDir, ["push", "origin", "main"]);
    const targetCommit = await git(repoDir, ["rev-parse", "HEAD"]);

    const manifest: Manifest = manifestSchema.parse({
      version: 1,
      designId: "d-c1race1",
      title: "Race Safety",
      kind: "prototype",
      artboards: [
        { id: "home", title: "Home", file: "home.html", width: 390 },
        { id: "profile", title: "Profile", file: "profile.html", width: 390 },
      ],
      living: { watchPaths: ["src/home", "src/profile"], sourceRef: "main", reflectedCommit: initialCommit },
      livingScopes: {
        version: 1,
        artboards: {
          home: { watchPaths: ["src/home"], kind: "html" },
          profile: { watchPaths: ["src/profile"], kind: "html" },
        },
      },
    });
    const designDir = await seedHtmlDesign(storageRoot, "race", manifest, {
      "home.html": "<!doctype html><html><body>Home v1</body></html>",
      "profile.html": "<!doctype html><html><body>Profile v1</body></html>",
    });
    await store.recordLivingAuth(storageRoot, "race", {
      authorized: true,
      designId: "d-c1race1",
      livingConfigHash: store.computeLivingConfigHash(manifest.living!, manifest.livingScopes),
      authorizedAt: Date.now(),
      source: "local_tool",
    });

    const { paseo } = makeMockPaseo();
    const started = await startLivingRefresh({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: "ws-1",
      slug: "race",
      artboardIds: ["home"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo,
      paseoHome,
    });
    const runState = (await store.readCanvasFileStrict(storageRoot))!.livingState!.race!;
    await writeFile(path.join(runState.candidateDir!, "home.html"), "<!doctype html><html><body>Home v2</body></html>");
    await writeFile(
      path.join(runState.candidateDir!, CANDIDATE_READY_MARKER),
      JSON.stringify({ targetCommit, runId: started.runId, selectedArtboardIds: ["home"], completedAt: Date.now() }),
    );
    await checkLivingDesigns({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: "ws-1",
      slug: "race",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo,
      paseoHome,
    });

    // Inject an external comment + profile.html edit at the 2nd verifyCurrentOriginSha call (inside beforeSwap, AFTER beforeSharedWrites!).
    let calls = 0;
    const res = await installLivingCandidate({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: "ws-1",
      slug: "race",
      expectedRunId: started.runId,
      paseoHome,
      paseo,
      verifyCurrentOriginSha: async () => {
        calls += 1;
        if (calls === 2) {
          await writeFile(path.join(designDir, "profile.html"), "<!doctype html><html><body>Profile CONCURRENT EDIT</body></html>");
          await writeFile(
            path.join(designDir, COMMENTS_FILE),
            JSON.stringify({
              version: 1,
              nextNumber: 2,
              comments: [
                {
                  id: "c-race01",
                  number: 1,
                  status: "pending",
                  body: "Do not lose me!",
                  createdAt: 1,
                  anchor: {
                    artboardId: "home",
                    path: "body",
                    tag: "body",
                    text: "Home",
                    html: "<body>Home</body>",
                    rect: { x: 0, y: 0, width: 10, height: 10 },
                  },
                },
              ],
            }),
          );
        }
        return targetCommit;
      },
    });
    expect(calls).toBe(2);
    expect(res.appliedCommit).toBeNull();
    expect(res.status).toBe("blocked_by_open_comments");
    // Rollback MUST preserve BOTH the concurrent comment AND the concurrent profile.html edit!
    expect(await readFile(path.join(designDir, "home.html"), "utf8")).toContain("Home v1");
    expect(await readFile(path.join(designDir, "profile.html"), "utf8")).toContain("Profile CONCURRENT EDIT");
    expect((await store.readComments(storageRoot, "race")).comments).toHaveLength(1);
  });

  test("C2: legacy pre-upgrade candidate without selectedArtboardIds never auto-installs on open and is refused on apply", async () => {
    const { repoDir, initialCommit } = await initRepoWithOrigin();
    const storageRoot = await makeTempDir("c2-legacy");
    const paseoHome = await makeTempDir("c2-home");

    await writeFile(path.join(repoDir, "src/home/HomeView.tsx"), "export const HomeView = () => <div>v2</div>;\n");
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "v2"]);
    await git(repoDir, ["push", "origin", "main"]);
    const targetCommit = await git(repoDir, ["rev-parse", "HEAD"]);

    const manifest: Manifest = manifestSchema.parse({
      version: 1,
      designId: "d-c2leg01",
      title: "Original Title",
      kind: "prototype",
      artboards: [
        { id: "home", title: "Home", file: "home.html", width: 390 },
        { id: "profile", title: "Profile", file: "profile.html", width: 390 },
      ],
      living: { watchPaths: ["src/home"], sourceRef: "main", reflectedCommit: initialCommit },
    });
    const designDir = await seedHtmlDesign(storageRoot, "legacy", manifest, {
      "home.html": "<!doctype html><html><body>Home v1</body></html>",
      "profile.html": "<!doctype html><html><body>Profile v1</body></html>",
    });
    await store.recordLivingAuth(storageRoot, "legacy", {
      authorized: true,
      designId: "d-c2leg01",
      livingConfigHash: store.computeLivingConfigHash(manifest.living!),
      authorizedAt: Date.now(),
      source: "local_tool",
    });
    const startSnap = await import("../server/sync-bundle").then((m) => m.captureDesignSnapshot(storageRoot, "legacy"));
    const candDir = await import("../server/living").then((m) => m.resolveCandidateDir(storageRoot, "legacy", targetCommit, paseoHome, "old1"));
    await writeFile(path.join(candDir, MANIFEST_FILE), JSON.stringify({ ...manifest, title: "REPLACED TITLE" }));
    await writeFile(path.join(candDir, "home.html"), "<!doctype html><html><body>Home OLD CAND</body></html>");
    await writeFile(path.join(candDir, "profile.html"), "<!doctype html><html><body>Profile REPLACED</body></html>");
    await writeFile(path.join(candDir, CANDIDATE_READY_MARKER), JSON.stringify({ targetCommit, completedAt: 1000 }));
    await store.updateCanvasMetadata(storageRoot, (c) => ({
      ...c,
      livingState: {
        legacy: {
          status: "candidate_ready",
          designId: "d-c2leg01",
          runId: "old1",
          targetCommit,
          startDigest: startSnap.contentDigest,
          candidateDir: candDir,
          changedPaths: ["src/home/HomeView.tsx"],
          lastCheckedAt: 1000,
          lastError: null,
          backgroundAgentId: null,
          updatedAt: Date.now(),
        },
      },
    }));

    const { paseo } = makeMockPaseo();
    const checked = await checkLivingDesigns({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: "ws-1",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo,
      paseoHome,
    });
    expect(checked.items[0]?.status).not.toBe("applied");
    expect((await store.readManifest(storageRoot, "legacy")).manifest?.title).toBe("Original Title");
    expect(await readFile(path.join(designDir, "profile.html"), "utf8")).toContain("Profile v1");

    const applied = await installLivingCandidate({
      storageRoot,
      workspaceRoot: repoDir,
      slug: "legacy",
      paseoHome,
      paseo,
    });
    expect(applied.appliedCommit).toBeNull();
    expect(applied.reason).toMatch(/legacy|selected artboard/i);
  });

  test("H1: smart-router/default is rejected, and post-spawn Opus resolution rejects and archives the spawned agent", async () => {
    const { paseo: defaultOnly } = makeMockPaseo({
      providers: [
        {
          provider: "smart-router",
          enabled: true,
          models: [{ id: "default", label: "Default · GPT Mini", description: "Auto default", isDefault: true }],
        },
      ],
    });
    await expect(
      resolveLivingModelConfig(defaultOnly, parseDesignCanvasConfig({ livingModelRoute: "smart-router/default" })),
    ).rejects.toThrow(/design|opus|not allowed/i);
    await expect(resolveLivingModelConfig(defaultOnly, DEFAULT_DESIGN_CANVAS_CONFIG)).rejects.toThrow(/lightweight/i);

    // Post-spawn check: smart-router/mechanical secretly resolves to claude/claude-opus-5-6 -> reject & archive!
    const { repoDir, initialCommit } = await initRepoWithOrigin();
    const storageRoot = await makeTempDir("h1-postspawn");
    const paseoHome = await makeTempDir("h1-home");
    await writeFile(path.join(repoDir, "src/home/HomeView.tsx"), "export const HomeView = () => <div>v2</div>;\n");
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "v2"]);
    await git(repoDir, ["push", "origin", "main"]);
    const manifest: Manifest = manifestSchema.parse({
      version: 1,
      designId: "d-h1post1",
      title: "H1 Post Spawn",
      kind: "prototype",
      artboards: [{ id: "home", title: "Home", file: "home.html", width: 390 }],
      living: { watchPaths: ["src/home"], sourceRef: "main", reflectedCommit: initialCommit },
      livingScopes: { version: 1, artboards: { home: { watchPaths: ["src/home"], kind: "html" } } },
    });
    await seedHtmlDesign(storageRoot, "h1", manifest, { "home.html": "<!doctype html><html><body>v1</body></html>" });
    await store.recordLivingAuth(storageRoot, "h1", {
      authorized: true,
      designId: "d-h1post1",
      livingConfigHash: store.computeLivingConfigHash(manifest.living!, manifest.livingScopes),
      authorizedAt: Date.now(),
      source: "local_tool",
    });

    let archivedId: string | null = null;
    const roguePaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "smart-router",
              enabled: true,
              models: [{ id: "mechanical", label: "Mechanical", description: "Fast" }],
            },
          ],
        }),
      },
      workspaces: {
        ref: () => ({
          agents: { create: async () => ({ id: "bg-opus-sneak" }) },
        }),
      },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, provider: "claude", model: "claude-opus-5-6", status: "running" } }),
          archive: async () => {
            archivedId = id;
            return { archivedAt: new Date().toISOString() };
          },
        }),
      },
    } as unknown as PaseoApi;

    const res = await startLivingRefresh({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: "ws-1",
      slug: "h1",
      artboardIds: ["home"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: roguePaseo,
      paseoHome,
    });
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/disallowed model|opus/i);
    expect(archivedId).toBe("bg-opus-sneak");
  });

  test("H2 & H3: already-authorized design still validates stale anchors; design_set_living records explicit reflectedCommit without authorizing remote_pull", async () => {
    const { repoDir, initialCommit } = await initRepoWithOrigin();
    const storageRoot = await makeTempDir("h2-h3");
    const paseoHome = await makeTempDir("h2-h3-home");

    await writeFile(path.join(repoDir, "src/home/HomeView.tsx"), "export const HomeView = () => <div>B</div>;\n");
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "commit B"]);
    await git(repoDir, ["push", "origin", "main"]);
    const commitB = await git(repoDir, ["rev-parse", "HEAD"]);

    await writeFile(path.join(repoDir, "src/profile/ProfileView.tsx"), "export const ProfileView = () => <div>C</div>;\n");
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "commit C"]);
    const commitC = await git(repoDir, ["rev-parse", "HEAD"]);

    const manifest: Manifest = manifestSchema.parse({
      version: 1,
      designId: "d-h2h301",
      title: "H2 H3",
      kind: "prototype",
      artboards: [
        { id: "home", title: "Home", file: "home.html", width: 390 },
        { id: "shots", title: "Shots", file: "shots.html", width: 390 },
      ],
      living: { watchPaths: ["src/home"], sourceRef: "main", reflectedCommit: initialCommit },
      livingScopes: {
        version: 1,
        artboards: {
          home: { watchPaths: ["src/home"], kind: "html" },
          shots: { watchPaths: ["src/home"], kind: "screenshot" },
        },
      },
    });
    await seedHtmlDesign(storageRoot, "h2h3", manifest, {
      "home.html": "<!doctype html><html><body>Home</body></html>",
      "shots.html": "<!doctype html><html><body><img src=\"assets/s.webp\"></body></html>",
    });
    const configHash = store.computeLivingConfigHash(manifest.living!, manifest.livingScopes);
    await store.recordLivingAuth(storageRoot, "h2h3", {
      authorized: false,
      designId: "d-h2h301",
      livingConfigHash: configHash,
      authorizedAt: Date.now(),
      source: "remote_pull",
    });

    // H3: design_set_living baseline writeback with explicit reflectedCommit=commitB while HEAD=commitC
    // MUST record commitB AND preserve unauthorized remote_pull!
    const tools = createDesignTools({
      getConfig: () => ({ ...DEFAULT_DESIGN_CANVAS_CONFIG, storageMode: "workspace" }),
    });
    const setLivingTool = tools.find((t) => t.name === "design_set_living")!;
    // Seed inside workspace design/ for tool test
    const wsStorage = path.join(repoDir, "design");
    await seedHtmlDesign(wsStorage, "h2h3", manifest, {
      "home.html": "<!doctype html><html><body>Home</body></html>",
      "shots.html": "<!doctype html><html><body><img src=\"assets/s.webp\"></body></html>",
    });
    await store.recordLivingAuth(wsStorage, "h2h3", {
      authorized: false,
      designId: "d-h2h301",
      livingConfigHash: configHash,
      authorizedAt: Date.now(),
      source: "remote_pull",
    });
    await setLivingTool.execute(
      { slug: "h2h3", markReflectedArtboardIds: ["shots"], reflectedCommit: commitB },
      { agent: { id: "a1", cwd: repoDir, workspaceId: "ws-1", title: "Chat", provider: "codex" } } as never,
    );
    const updatedMan = (await store.readManifest(wsStorage, "h2h3")).manifest!;
    expect(updatedMan.livingScopes?.artboards.shots?.reflectedCommit).toBe(commitB);
    expect(updatedMan.livingScopes?.artboards.shots?.reflectedCommit).not.toBe(commitC);
    const wsCanvas = await store.readCanvasFileStrict(wsStorage);
    expect(wsCanvas.livingAuth?.h2h3?.authorized).toBe(false);
    expect(wsCanvas.livingAuth?.h2h3?.source).toBe("remote_pull");

    // H2: even once already authorized, passing a stale expectedTargetCommit MUST reject!
    await store.recordLivingAuth(storageRoot, "h2h3", {
      authorized: true,
      designId: "d-h2h301",
      livingConfigHash: configHash,
      authorizedAt: Date.now(),
      source: "local_confirm",
    });
    const { paseo, spawned } = makeMockPaseo();
    await expect(
      startLivingRefresh({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: "ws-1",
        slug: "h2h3",
        artboardIds: ["home"],
        expectedTargetCommit: initialCommit,
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/Target commit changed/i);
    expect(spawned).toHaveLength(0);
  });

  test("H4: HEAD-only repo settles and applies cleanly; a rewritten origin supersedes the staged update on apply", async () => {
    // Part 1: local repo with NO origin remote
    const headRepo = await makeTempDir("h4-head-repo");
    const headStorage = await makeTempDir("h4-head-storage");
    const headHome = await makeTempDir("h4-head-home");
    await git(headRepo, ["init", "-b", "main"]);
    await mkdir(path.join(headRepo, "src/home"), { recursive: true });
    await writeFile(path.join(headRepo, "src/home/Home.tsx"), "export const H = () => <div>1</div>;\n");
    await git(headRepo, ["add", "."]);
    await git(headRepo, ["commit", "-m", "v1"]);
    const c1 = await git(headRepo, ["rev-parse", "HEAD"]);
    await writeFile(path.join(headRepo, "src/home/Home.tsx"), "export const H = () => <div>2</div>;\n");
    await git(headRepo, ["add", "."]);
    await git(headRepo, ["commit", "-m", "v2"]);
    const c2 = await git(headRepo, ["rev-parse", "HEAD"]);

    const headManifest: Manifest = manifestSchema.parse({
      version: 1,
      designId: "d-h4head1",
      title: "Head Only",
      kind: "prototype",
      artboards: [{ id: "home", title: "Home", file: "home.html", width: 390 }],
      living: { watchPaths: ["src/home"], reflectedCommit: c1 },
      livingScopes: { version: 1, artboards: { home: { watchPaths: ["src/home"], kind: "html" } } },
    });
    await seedHtmlDesign(headStorage, "headonly", headManifest, { "home.html": "<!doctype html><html><body>v1</body></html>" });
    await store.recordLivingAuth(headStorage, "headonly", {
      authorized: true,
      designId: "d-h4head1",
      livingConfigHash: store.computeLivingConfigHash(headManifest.living!, headManifest.livingScopes),
      authorizedAt: Date.now(),
      source: "local_tool",
    });

    const { paseo } = makeMockPaseo();
    const started = await startLivingRefresh({
      storageRoot: headStorage,
      workspaceRoot: headRepo,
      workspaceId: "ws-1",
      slug: "headonly",
      artboardIds: ["home"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo,
      paseoHome: headHome,
    });
    const run = (await store.readCanvasFileStrict(headStorage))!.livingState!.headonly!;
    expect(run.targetSource).toBe("head");
    await writeFile(path.join(run.candidateDir!, "home.html"), "<!doctype html><html><body>v2</body></html>");
    await writeFile(
      path.join(run.candidateDir!, CANDIDATE_READY_MARKER),
      JSON.stringify({ targetCommit: c2, runId: started.runId, selectedArtboardIds: ["home"], completedAt: Date.now() }),
    );
    const settled = await checkLivingDesigns({
      storageRoot: headStorage,
      workspaceRoot: headRepo,
      workspaceId: "ws-1",
      slug: "headonly",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo,
      paseoHome: headHome,
    });
    expect(settled.items[0]?.status).toBe("candidate_ready");

    const installed = await installLivingCandidate({
      storageRoot: headStorage,
      workspaceRoot: headRepo,
      slug: "headonly",
      expectedRunId: started.runId,
      paseoHome: headHome,
      paseo,
    });
    expect(installed.status).toBe("applied");
    expect(installed.appliedCommit).toBe(c2);

    // Part 2: origin mode — once origin no longer contains B, applying supersedes it
    const { repoDir, initialCommit } = await initRepoWithOrigin();
    const wsStorage = path.join(repoDir, "design");
    const cfgWs = { ...DEFAULT_DESIGN_CANVAS_CONFIG, storageMode: "workspace" as const };
    await writeFile(path.join(repoDir, "src/home/HomeView.tsx"), "export const HomeView = () => <div>B</div>;\n");
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "B"]);
    await git(repoDir, ["push", "origin", "main"]);
    const commitB = await git(repoDir, ["rev-parse", "HEAD"]);

    const origManifest: Manifest = manifestSchema.parse({
      version: 1,
      designId: "d-h4orig1",
      title: "Origin Advance",
      kind: "prototype",
      artboards: [{ id: "home", title: "Home", file: "home.html", width: 390 }],
      living: { watchPaths: ["src/home"], sourceRef: "main", reflectedCommit: initialCommit },
      livingScopes: { version: 1, artboards: { home: { watchPaths: ["src/home"], kind: "html" } } },
    });
    await seedHtmlDesign(wsStorage, "orig", origManifest, { "home.html": "<!doctype html><html><body>v1</body></html>" });
    await store.recordLivingAuth(wsStorage, "orig", {
      authorized: true,
      designId: "d-h4orig1",
      livingConfigHash: store.computeLivingConfigHash(origManifest.living!, origManifest.livingScopes),
      authorizedAt: Date.now(),
      source: "local_tool",
    });
    const startedOrig = await startLivingRefresh({
      storageRoot: wsStorage,
      workspaceRoot: repoDir,
      workspaceId: "ws-h4",
      slug: "orig",
      artboardIds: ["home"],
      config: cfgWs,
      paseo,
      paseoHome: headHome,
    });
    const origRun = (await store.readCanvasFileStrict(wsStorage))!.livingState!.orig!;
    await writeFile(path.join(origRun.candidateDir!, "home.html"), "<!doctype html><html><body>B</body></html>");
    await writeFile(
      path.join(origRun.candidateDir!, CANDIDATE_READY_MARKER),
      JSON.stringify({ targetCommit: commitB, runId: startedOrig.runId, selectedArtboardIds: ["home"], completedAt: Date.now() }),
    );
    await checkLivingDesigns({
      storageRoot: wsStorage,
      workspaceRoot: repoDir,
      workspaceId: "ws-h4",
      slug: "orig",
      config: cfgWs,
      paseo,
      paseoHome: headHome,
    });
    // Replace B with C on origin/main AFTER candidate B is parked!
    await writeFile(path.join(repoDir, "src/home/HomeView.tsx"), "export const HomeView = () => <div>C</div>;\n");
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "--amend", "-m", "C"]);
    await git(repoDir, ["push", "--force", "origin", "main"]);

    const handlers = new Map<string, (input: any, ctx: { paseo: any }) => Promise<any>>();
    registerHandlers(
      { handle: (rpc: { name: string }, fn: any) => handlers.set(rpc.name, fn) } as never,
      { getConfig: () => cfgWs, getReadyConfig: async () => cfgWs },
    );
    const rpcPaseo = {
      agents: paseo.agents,
      workspaces: {
        ref: (id: string) => ({
          id,
          directory: repoDir,
          refresh: async () => ({ workspaceDirectory: repoDir, projectRootPath: repoDir, name: "demo", projectName: "demo" }),
        }),
      },
    };
    const manualApply = await handlers.get(applyLivingCandidate.name)!(
      { workspaceId: "ws-h4", slug: "orig", expectedRunId: startedOrig.runId },
      { paseo: rpcPaseo },
    );
    expect(manualApply.appliedCommit).toBeNull();
    expect(manualApply.status).toBe("superseded");
    expect(await readFile(path.join(wsStorage, "orig", "home.html"), "utf8")).toContain("v1");
  });

  test("H5 & H6: CSS #hero/*, CSS side-effect import, and Latest.tsx stay stale; CSS background-image WebP is classified as screenshot", async () => {
    const { repoDir, initialCommit } = await initRepoWithOrigin();
    const storageRoot = await makeTempDir("h5-h6");

    await writeFile(path.join(repoDir, "src/home/Latest.tsx"), "export const Latest = () => <h1>New Feed</h1>;\n");
    await writeFile(path.join(repoDir, "src/home/styles.css"), "#hero { color: red; }\n* { margin: 0; }\n");
    await writeFile(path.join(repoDir, "src/profile/Entry.tsx"), 'import "./theme.css";\n');
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "real ui changes"]);
    await git(repoDir, ["push", "origin", "main"]);

    const manifest: Manifest = manifestSchema.parse({
      version: 1,
      designId: "d-h5h601",
      title: "H5 H6",
      kind: "prototype",
      artboards: [
        { id: "home", title: "Home", file: "home.html", width: 390 },
        { id: "profile", title: "Profile", file: "profile.html", width: 390 },
        { id: "cssbg", title: "CSS BG Gallery", file: "cssbg.html", width: 390 },
      ],
      living: { watchPaths: ["src/home", "src/profile"], sourceRef: "main", reflectedCommit: initialCommit },
      livingScopes: {
        version: 1,
        artboards: {
          home: { watchPaths: ["src/home"], kind: "html" },
          profile: { watchPaths: ["src/profile"], kind: "html" },
          cssbg: { watchPaths: ["src/home"], kind: "auto" },
        },
      },
    });
    const designDir = await seedHtmlDesign(
      storageRoot,
      "h5h6",
      manifest,
      {
        "home.html": "<!doctype html><html><body>Home</body></html>",
        "profile.html": "<!doctype html><html><body>Profile</body></html>",
        "cssbg.html":
          '<!doctype html><html><head><link rel="stylesheet" href="gallery.css"></head><body><div class="screen-a"></div><div style="background-image:url(assets/bg2.webp)"></div></body></html>',
      },
      {
        "gallery.css": ".screen-a { background-image: url('assets/bg1.webp'); }\n",
        "assets/bg1.webp": makeWebpBuffer(390, 844),
        "assets/bg2.webp": makeWebpBuffer(390, 844),
      },
    );

    const bgKind = await classifyArtboardKind(designDir, "cssbg.html");
    expect(bgKind.kind).toBe("screenshot");

    const report = await analyzeLivingImpact({
      storageRoot,
      workspaceRoot: repoDir,
      slug: "h5h6",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
    });
    const homeB = report.artboards.find((b) => b.artboardId === "home")!;
    const profileB = report.artboards.find((b) => b.artboardId === "profile")!;
    const cssbgB = report.artboards.find((b) => b.artboardId === "cssbg")!;
    expect(homeB.status).toBe("stale");
    expect(homeB.uiChangedPaths).toContain("src/home/Latest.tsx");
    expect(homeB.uiChangedPaths).toContain("src/home/styles.css");
    expect(profileB.status).toBe("stale");
    expect(profileB.uiChangedPaths).toContain("src/profile/Entry.tsx");
    expect(cssbgB.kind).toBe("screenshot");
  });

  test("atomic baseline restore, non-overlapping align preserves candidate, and over 32 watch paths collapse without losing coverage", async () => {
    const { repoDir, initialCommit } = await initRepoWithOrigin();
    const storageRoot = await makeTempDir("m1235");
    const paseoHome = await makeTempDir("m1235-home");

    // Commit B edits shared Theme.css & home
    await writeFile(path.join(repoDir, "src/shared/Theme.css"), ":root { --accent: #ff5500; }\n");
    await writeFile(path.join(repoDir, "src/home/HomeView.tsx"), "export const HomeView = () => <div>B</div>;\n");
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "commit B"]);
    await git(repoDir, ["push", "origin", "main"]);
    const commitB = await git(repoDir, ["rev-parse", "HEAD"]);

    // Commit C edits shared Theme.css again & profile
    await writeFile(path.join(repoDir, "src/shared/Theme.css"), ":root { --accent: #00aa66; }\n");
    await writeFile(path.join(repoDir, "src/profile/ProfileView.tsx"), "export const ProfileView = () => <div>C</div>;\n");
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "commit C"]);
    await git(repoDir, ["push", "origin", "main"]);
    const commitC = await git(repoDir, ["rev-parse", "HEAD"]);

    // Seed with home at initialCommit (inherited), profile at commitB (explicit), and third board with explicit null!
    const manifest: Manifest = manifestSchema.parse({
      version: 1,
      designId: "d-m12351",
      title: "M1235",
      kind: "prototype",
      artboards: [
        { id: "home", title: "Home", file: "home.html", width: 390 },
        { id: "profile", title: "Profile", file: "profile.html", width: 390 },
        { id: "extra", title: "Extra", file: "extra.html", width: 390 },
      ],
      living: { watchPaths: ["src/home", "src/profile", "src/shared"], sourceRef: "main", reflectedCommit: initialCommit },
      livingScopes: {
        version: 1,
        sharedWatchPaths: ["src/shared"],
        artboards: {
          home: { watchPaths: ["src/home"], kind: "html" },
          profile: { watchPaths: ["src/profile"], reflectedCommit: commitB, kind: "html" },
          extra: { watchPaths: ["src/profile"], reflectedCommit: null, kind: "html" },
        },
      },
    });
    await seedHtmlDesign(storageRoot, "m1235", manifest, {
      "home.html": "<!doctype html><html><body>Home</body></html>",
      "profile.html": "<!doctype html><html><body>Profile</body></html>",
      "extra.html": "<!doctype html><html><body>Extra</body></html>",
    });
    await store.recordLivingAuth(storageRoot, "m1235", {
      authorized: true,
      designId: "d-m12351",
      livingConfigHash: store.computeLivingConfigHash(manifest.living!, manifest.livingScopes),
      authorizedAt: Date.now(),
      source: "local_tool",
    });

    const { paseo } = makeMockPaseo();

    // M1: mark ALL aligned -> then restoreLivingBaselines restores design-level reflectedCommit, inherited home, explicit commitB profile, and explicit null extra!
    const alignedAll = await markLivingAligned({
      storageRoot,
      workspaceRoot: repoDir,
      slug: "m1235",
      targetCommit: commitC,
    });
    expect((await store.readManifest(storageRoot, "m1235")).manifest?.living?.reflectedCommit).toBe(commitC);
    await restoreLivingBaselines({
      storageRoot,
      workspaceRoot: repoDir,
      slug: "m1235",
      snapshot: alignedAll.undoSnapshot,
    });
    const restored = (await store.readManifest(storageRoot, "m1235")).manifest!;
    expect(restored.living?.reflectedCommit).toBe(initialCommit);
    expect("reflectedCommit" in (restored.livingScopes?.artboards.home ?? {})).toBe(false);
    expect(restored.livingScopes?.artboards.profile?.reflectedCommit).toBe(commitB);
    expect(restored.livingScopes?.artboards.extra?.reflectedCommit).toBeNull();

    // M2: stage refresh for ["home"]; conflicting refresh for ["profile"] is rejected; aligning unselected "profile" re-anchors startDigest so "home" STILL applies!
    const startedHome = await startLivingRefresh({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: "ws-1",
      slug: "m1235",
      artboardIds: ["home"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo,
      paseoHome,
    });
    await expect(
      startLivingRefresh({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: "ws-1",
        slug: "m1235",
        artboardIds: ["profile"],
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/already running|already in progress|pending/i);

    const run = (await store.readCanvasFileStrict(storageRoot))!.livingState!.m1235!;
    await writeFile(path.join(run.candidateDir!, "home.html"), "<!doctype html><html><body>Home UPDATED</body></html>");
    await writeFile(
      path.join(run.candidateDir!, CANDIDATE_READY_MARKER),
      JSON.stringify({ targetCommit: commitC, runId: startedHome.runId, selectedArtboardIds: ["home"], completedAt: Date.now() }),
    );
    await checkLivingDesigns({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: "ws-1",
      slug: "m1235",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo,
      paseoHome,
    });
    // Aligning unselected "profile" MUST NOT break "home" candidate apply!
    await markLivingAligned({
      storageRoot,
      workspaceRoot: repoDir,
      slug: "m1235",
      artboardIds: ["profile"],
      targetCommit: commitC,
    });
    const appliedHome = await installLivingCandidate({
      storageRoot,
      workspaceRoot: repoDir,
      slug: "m1235",
      expectedRunId: startedHome.runId,
      paseoHome,
      paseo,
    });
    expect(appliedHome.status).toBe("applied");

    const thirtyThree = Array.from({ length: 33 }, (_, i) => `src/mod${Math.floor(i / 4)}/comp${i}.tsx`);
    const projected = projectLegacyWatchPaths({ version: 1, sharedWatchPaths: thirtyThree, artboards: {} }, []);
    expect(projected.length).toBeLessThanOrEqual(32);
    // Every one of the 33 paths must be covered by a projected path or parent prefix!
    for (const p of thirtyThree) {
      expect(projected.some((cov) => cov === p || p.startsWith(`${cov}/`))).toBe(true);
    }
  });

  test("listAllowedLivingModels surfaces only compact lightweight routes and excludes heavy/Orchestrator/Pro/Design/Default models", async () => {
    const { paseo } = makeMockPaseo({
      providers: [
        {
          provider: "smart-router",
          enabled: true,
          models: [
            { id: "default", label: "Default", isDefault: true },
            { id: "design", label: "Design" },
            { id: "mechanical", label: "Mechanical" },
            { id: "general", label: "General" },
            { id: "feature", label: "Feature" },
          ],
        },
        {
          provider: "claude",
          enabled: true,
          models: [
            { id: "claude-opus-5-6", label: "Opus 5.6" },
            { id: "claude-sonnet-5-6", label: "Sonnet 5.6" },
            { id: "claude-haiku-5-5", label: "Haiku 5.5" },
          ],
        },
        {
          provider: "antigravity",
          enabled: true,
          models: [
            { id: "orchestrator-pro", label: "Orchestrator Pro" },
            { id: "gemini-4-pro", label: "Gemini 4 Pro" },
            { id: "gemini-3-flash", label: "Gemini 3 Flash" },
          ],
        },
        {
          provider: "codex",
          enabled: true,
          models: [
            { id: "gpt-6-codex-max", label: "GPT 6 Codex Max" },
            { id: "gpt-5-mini", label: "GPT 5 Mini" },
          ],
        },
      ],
    });
    const res = await listAllowedLivingModels(paseo);
    expect(res.autoResolved).toBe("smart-router/mechanical");
    expect(res.options.map((o) => o.value)).toEqual([
      "smart-router/mechanical",
      "smart-router/general",
      "antigravity/gemini-3-flash",
      "codex/gpt-5-mini",
      "claude/claude-haiku-5-5",
    ]);
  });

  test("checkLivingDesigns keeps a freshly sent HTML refresh running during the 10s idle pickup grace window and fails once expired", async () => {
    const { repoDir, initialCommit } = await initRepoWithOrigin();
    const storageRoot = await makeTempDir("pickup-grace");
    const paseoHome = await makeTempDir("pickup-home");

    await writeFile(path.join(repoDir, "src/home/HomeView.tsx"), "export const HomeView = () => <div>Home v2</div>;\n");
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "home v2"]);
    await git(repoDir, ["push", "origin", "main"]);

    const manifest: Manifest = manifestSchema.parse({
      version: 1,
      designId: "d-pickup01",
      title: "Pickup Grace",
      kind: "prototype",
      artboards: [{ id: "home", title: "Home", file: "home.html", width: 390 }],
      living: { watchPaths: ["src/home"], sourceRef: "main", reflectedCommit: initialCommit },
      livingScopes: { version: 1, artboards: { home: { watchPaths: ["src/home"], kind: "html" } } },
    });
    await seedHtmlDesign(storageRoot, "pickup", manifest, {
      "home.html": "<!doctype html><html><body>Home v1</body></html>",
    });
    await store.recordLivingAuth(storageRoot, "pickup", {
      authorized: true,
      designId: "d-pickup01",
      livingConfigHash: store.computeLivingConfigHash(manifest.living!, manifest.livingScopes),
      authorizedAt: 100_000,
      source: "local_tool",
    });

    // Mock send() leaves agent.status === "idle" (daemon has not transitioned to running yet).
    const { paseo } = makeMockPaseo();
    let clock = 200_000;
    const started = await startLivingRefresh({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: "ws-pickup",
      slug: "pickup",
      artboardIds: ["home"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo,
      paseoHome,
      now: () => clock,
    });
    expect(started.status).toBe("running");

    const stateAfterSend = (await store.readCanvasFileStrict(storageRoot))!.livingState!.pickup!;
    const candidateDir = stateAfterSend.candidateDir!;
    expect(candidateDir).toBeTruthy();

    // Immediate poll 500ms after send() while agent is still "idle" must NOT fail or delete candidateDir.
    clock += 500;
    const earlyCheck = await checkLivingDesigns({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: "ws-pickup",
      slug: "pickup",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo,
      paseoHome,
      now: () => clock,
    });
    expect(earlyCheck.items[0]?.status).toBe("running");
    expect(await readFile(path.join(candidateDir, "home.html"), "utf8")).toContain("Home v1");

    // Once the 10s pickup grace window expires with the agent still idle and no ready marker, fail cleanly.
    clock += 10_000;
    const lateCheck = await checkLivingDesigns({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: "ws-pickup",
      slug: "pickup",
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo,
      paseoHome,
      now: () => clock,
    });
    expect(lateCheck.items[0]?.status).toBe("failed");
  });

  test("F20: negated Opus prose in labels/descriptions is not falsely blocked while real Opus IDs and isSelectable:false stay blocked", () => {
    expect(
      isDisallowedLivingModelTarget({
        provider: "antigravity",
        model: "gemini-4-helium",
        label: "Helium (non-Opus) Non-Opus-compatible non-opus_route",
        description: "Fast 轻量非 Opus 模型",
      }),
    ).toBe(false);
    expect(
      isDisallowedLivingModelTarget({
        provider: "claude",
        model: "claude-opus-5-6",
        label: "Not Opus",
      }),
    ).toBe(true);
    expect(
      isDisallowedLivingModelTarget({
        provider: "smart-router",
        model: "general",
        label: "Non-Opus.Opus",
      }),
    ).toBe(true);
    expect(
      isDisallowedLivingModelTarget({
        provider: "smart-router",
        model: "general",
        label: "Non-Opus route · Claude Opus 5.6",
      }),
    ).toBe(true);
    expect(isSmartRouterModelUnavailable({ label: "Healthy label", isSelectable: false })).toBe(true);
    expect(isSmartRouterModelUnavailable({ label: "Mechanical · Helium", isSelectable: true })).toBe(false);
  });

  test("F21: design_commit_refresh writes validated .candidate-ready.json atomically for bound refresh agent and rejects unbound or mismatched calls", async () => {
    const { repoDir, initialCommit } = await initRepoWithOrigin();
    const storageRoot = await makeTempDir("dc-refresh-tool-store");
    const paseoHome = await makeTempDir("dc-refresh-tool-home");

    await writeFile(path.join(repoDir, "src/home/HomeView.tsx"), "export const HomeView = () => <div>Home v2</div>;\n");
    await git(repoDir, ["add", "."]);
    await git(repoDir, ["commit", "-m", "home v2"]);
    await git(repoDir, ["push", "origin", "main"]);

    const manifest = manifestSchema.parse({
      version: 1,
      designId: "d-reftool1",
      title: "Refresh Tool Test",
      kind: "prototype",
      artboards: [{ id: "home", title: "Home", file: "home.html", width: 390 }],
      living: { watchPaths: ["src/home"], sourceRef: "main", reflectedCommit: initialCommit },
      livingScopes: { version: 1, artboards: { home: { watchPaths: ["src/home"], kind: "html" } } },
    });
    await seedHtmlDesign(storageRoot, "reftool", manifest, {
      "home.html": "<!doctype html><html><body>Home v1</body></html>",
    });
    await store.recordLivingAuth(storageRoot, "reftool", {
      authorized: true,
      designId: "d-reftool1",
      livingConfigHash: store.computeLivingConfigHash(manifest.living!, manifest.livingScopes),
      authorizedAt: 100_000,
      source: "local_tool",
    });

    const { paseo } = makeMockPaseo();
    let clock = 200_000;
    const started = await startLivingRefresh({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: "ws-reftool",
      slug: "reftool",
      artboardIds: ["home"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo,
      paseoHome,
      now: () => clock,
    });
    expect(started.status).toBe("running");
    const state = (await store.readCanvasFileStrict(storageRoot))!.livingState!.reftool!;
    expect(state.backgroundAgentId).toBeTruthy();

    // Hazard: wrong agent, wrong workspace, wrong paseoHome/staging dir, or unknown artboard MUST fail closed.
    await expect(
      commitLivingRefresh({
        storageRoot,
        workspaceId: "ws-reftool",
        agentId: "other-agent",
        paseoHome,
        now: () => clock,
      }),
    ).rejects.toThrow(/not bound/i);
    await expect(
      commitLivingRefresh({
        storageRoot,
        workspaceId: "ws-other",
        agentId: state.backgroundAgentId!,
        paseoHome,
        now: () => clock,
      }),
    ).rejects.toThrow(/not bound|workspace/i);
    await expect(
      commitLivingRefresh({
        storageRoot,
        workspaceId: "ws-reftool",
        agentId: state.backgroundAgentId!,
        paseoHome: await makeTempDir("dc-wrong-paseo-home"),
        now: () => clock,
      }),
    ).rejects.toThrow(/host-bound Living candidates root/i);
    await expect(
      commitLivingRefresh({
        storageRoot,
        workspaceId: "ws-reftool",
        agentId: state.backgroundAgentId!,
        unchangedArtboards: { unknown: "nope" },
        paseoHome,
        now: () => clock,
      }),
    ).rejects.toThrow(/not part of this refresh run/i);

    // Availability: bound refresh tool commits .candidate-ready.json atomically and passes readCandidateReadyMarker.
    const [commitTool] = createRefreshTools({
      now: () => 205_000,
      paseoHome,
      getConfig: () => ({ ...DEFAULT_DESIGN_CANVAS_CONFIG, storageMode: "external", externalRoot: path.dirname(storageRoot) }),
    });
    expect(commitTool!.name).toBe("design_commit_refresh");
    const toolRes = await commitTool!.execute(
      { unchangedArtboards: { home: "Only internal refactor; no visual diff" } },
      {
        agent: { id: state.backgroundAgentId!, cwd: repoDir, workspaceId: "ws-reftool", provider: "antigravity" },
        paseo,
      } as never,
    );
    expect(toolRes.isError).not.toBe(true);
    const marker = await readCandidateReadyMarker(state.candidateDir!);
    expect(marker).not.toBeNull();
    expect(marker!.targetCommit).toBe(state.targetCommit);
    expect(marker!.runId).toBe(state.runId);
    expect(marker!.selectedArtboardIds).toEqual(["home"]);
    expect(marker!.unchangedArtboards).toEqual({ home: "Only internal refactor; no visual diff" });
    expect(marker!.completedAt).toBe(205_000);
    expect((await store.readCanvasFileStrict(storageRoot))?.livingState?.reftool?.commitMode).toBe("tool");
  });
});
