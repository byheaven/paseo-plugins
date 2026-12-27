import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { COMMENTS_FILE, MANIFEST_FILE, type Manifest, manifestSchema } from "../shared/design";
import { DEFAULT_DESIGN_CANVAS_CONFIG } from "../shared/settings";
import {
  CANDIDATE_READY_MARKER,
  checkLivingDesigns,
  installLivingCandidate,
  markLivingAligned,
  resolveCandidateDir,
  undoLivingRefresh,
} from "../server/living";
import { analyzeLivingImpact } from "../server/living-impact";
import { recordLivingRecapture, syncLivingDesign } from "../server/living-sync";
import * as store from "../server/store";
import type { PaseoApi } from "../server/workspace";

const execFileAsync = promisify(execFile);
const SLUG = "app";
const WORKSPACE = "ws-1";

let root: string;
let repoDir: string;
let upstreamDir: string;
let storageRoot: string;
let paseoHome: string;
let initialCommit: string;
let agents: Map<
  string,
  {
    status: string;
    prompt: string;
    provider: string;
    model: string;
    background: boolean;
    labels: Record<string, string>;
    metadata: Record<string, unknown>;
  }
>;
let paseo: PaseoApi;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
  return (await execFileAsync("git", ["-C", cwd, ...identity, ...args])).stdout.trim();
}

async function put(dir: string, file: string, content: string | Buffer): Promise<void> {
  await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
  await writeFile(path.join(dir, file), content);
}

/** A teammate's commit: it reaches origin, but this workspace has not fetched it. */
async function pushUpstream(files: Record<string, string>): Promise<string> {
  for (const [file, content] of Object.entries(files)) await put(upstreamDir, file, content);
  await git(upstreamDir, "add", ".");
  await git(upstreamDir, "commit", "-m", "upstream change");
  await git(upstreamDir, "push", "origin", "main");
  return git(upstreamDir, "rev-parse", "HEAD");
}

const page = (body: string): string => `<!doctype html><html><head></head><body><main>${body}</main></body></html>`;

function pngOf(width: number, height: number): Buffer {
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write("IHDR", 12, "ascii");
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png;
}

const read = (file: string): Promise<string> => readFile(path.join(storageRoot, SLUG, file), "utf8");
const readDesign = async (): Promise<Manifest> => (await store.readManifest(storageRoot, SLUG)).manifest!;
const runState = async () => (await store.readCanvasFileStrict(storageRoot))!.livingState![SLUG]!;

const base = () => ({ storageRoot, workspaceRoot: repoDir, slug: SLUG, config: DEFAULT_DESIGN_CANVAS_CONFIG, paseo, paseoHome });
const click = () => syncLivingDesign({ ...base(), workspaceId: WORKSPACE });
const check = (fetchOrigin = false) => checkLivingDesigns({ ...base(), fetchOrigin });
const open = () => analyzeLivingImpact(base());
const apply = () => installLivingCandidate(base());
const undo = (runId: string) => undoLivingRefresh({ ...base(), runId });

async function comment(artboardId: string, status: "pending" | "resolved" = "pending"): Promise<void> {
  const rect = { x: 0, y: 0, width: 10, height: 10 };
  const anchor = { artboardId, path: "main", tag: "main", text: "", html: "<main></main>", rect };
  await put(
    path.join(storageRoot, SLUG),
    COMMENTS_FILE,
    JSON.stringify({ version: 1, nextNumber: 2, comments: [{ id: "c-000001", number: 1, status, body: "Hm", createdAt: 1, anchor }] }),
  );
}

/** What the background agent does: edits its staged copy, then says it is done. */
async function finishRefresh(files: Record<string, string>): Promise<void> {
  const state = await runState();
  for (const [file, html] of Object.entries(files)) await put(state.candidateDir!, file, html);
  await put(
    state.candidateDir!,
    CANDIDATE_READY_MARKER,
    JSON.stringify({
      targetCommit: state.targetCommit,
      runId: state.runId,
      selectedArtboardIds: state.selectedArtboardIds,
      completedAt: Date.now(),
    }),
  );
  // Paseo archives a background agent the moment it finishes.
  agents.get(state.backgroundAgentId!)!.status = "closed";
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "dc-living-sync-"));
  [repoDir, upstreamDir, storageRoot, paseoHome] = ["work", "teammate", "storage", "home"].map((d) => path.join(root, d)) as [
    string,
    string,
    string,
    string,
  ];
  const originDir = path.join(root, "origin.git");
  await execFileAsync("git", ["init", "--bare", "-b", "main", originDir]);
  await execFileAsync("git", ["clone", originDir, upstreamDir]).catch(() => {});
  await git(upstreamDir, "checkout", "-B", "main");
  initialCommit = await pushUpstream({
    "src/home/HomeView.tsx": "export const HomeView = () => 'v1';\n",
    "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v1';\n",
    "src/camera/CameraView.tsx": "export const CameraView = () => 'v1';\n",
    "src/shared/Theme.css": ":root { --accent: blue; }\n",
  });
  await execFileAsync("git", ["clone", originDir, repoDir]);

  agents = new Map();
  let spawned = 0;
  paseo = {
    providers: {
      snapshot: async () => ({
        entries: [{ provider: "smart-router", enabled: true, models: [{ id: "design" }, { id: "default" }, { id: "mechanical" }] }],
      }),
    },
    workspaces: {
      ref: (wsId: string) => ({
        refresh: async () => ({ id: wsId, workspaceDirectory: repoDir, archivingAt: null }),
        agents: {
          create: async (input: {
            prompt?: string;
            background?: boolean;
            labels?: Record<string, string>;
            metadata?: Record<string, unknown>;
            config: { provider: string };
          }) => {
            const id = `agent-${++spawned}`;
            const routeId = input.config.provider.startsWith("smart-router/")
              ? input.config.provider.slice("smart-router/".length)
              : null;
            const rec = {
              status: input.prompt ? "running" : "idle",
              prompt: input.prompt ?? "",
              provider: "antigravity",
              model: "gemini-helium",
              background: Boolean(input.background),
              labels: { ...(input.labels ?? {}) },
              metadata: {
                ...(input.metadata ?? {}),
                ...(routeId
                  ? { "smart-router.route": { routeId, provider: "antigravity", model: "gemini-helium", switches: [] } }
                  : {}),
              },
            };
            agents.set(id, rec);
            return { id, current: () => ({ id, workspaceId: wsId, ...rec }) };
          },
        },
      }),
    },
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          const rec = agents.get(id);
          return rec ? { agent: { id, workspaceId: WORKSPACE, ...rec } } : null;
        },
        send: async (text: string) => {
          const rec = agents.get(id);
          if (!rec) throw new Error(`Unknown agent ${id}`);
          rec.prompt = text;
          rec.status = "running";
        },
        archive: async () => {
          const rec = agents.get(id);
          if (rec) rec.status = "closed";
        },
      }),
    },
  } as unknown as PaseoApi;

  // Pulled from GitHub, with one list of code for the whole design: the case that used to need every knob.
  const manifest = manifestSchema.parse({
    version: 1,
    designId: "d-livesync1",
    title: "App",
    kind: "prototype",
    artboards: [
      { id: "home", title: "Home", file: "home.html", width: 390 },
      { id: "profile", title: "Profile", file: "profile.html", width: 390 },
      { id: "camera", title: "Camera", file: "camera.html", width: 390 },
    ],
    living: { watchPaths: ["src"], sourceRef: "main", reflectedCommit: initialCommit },
  });
  const design = path.join(storageRoot, SLUG);
  await put(design, MANIFEST_FILE, `${JSON.stringify(manifest, null, 2)}\n`);
  await put(design, "home.html", page("Home v1"));
  await put(design, "profile.html", page("Profile v1"));
  await put(design, "camera.html", '<!doctype html><html><head></head><body><img src="assets/camera.png"></body></html>');
  await put(design, "assets/camera.png", pngOf(1170, 2532));
  await store.initCanvas(storageRoot, { workspaceId: WORKSPACE, workspaceRoot: repoDir });
  await store.recordLivingAuth(storageRoot, SLUG, {
    authorized: false,
    designId: "d-livesync1",
    livingConfigHash: store.computeLivingConfigHash(manifest.living!, manifest.livingScopes),
    authorizedAt: Date.now(),
    source: "remote_pull",
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Makes the workspace and the design match the newest upstream code. */
async function align(files: Record<string, string>): Promise<void> {
  const targetCommit = await pushUpstream(files);
  await git(repoDir, "fetch", "origin", "main");
  await markLivingAligned({ ...base(), targetCommit });
}

const staleIds = (report: Awaited<ReturnType<typeof open>>): string[] =>
  report.artboards.filter((board) => board.status === "stale").map((board) => board.artboardId);

async function trackWithOverview(watchPaths: string[], reflectedCommit: string): Promise<void> {
  await git(repoDir, "pull", "--ff-only", "origin", "main");
  const manifest = await readDesign();
  await put(path.join(storageRoot, SLUG), "overview.html", page("Overview"));
  await store.writeManifest(storageRoot, SLUG, {
    ...manifest,
    artboards: [...manifest.artboards, { id: "overview", title: "Overview", file: "overview.html", width: 390 }],
    living: { watchPaths, reflectedCommit },
  });
}

describe("artboards follow their own code without being told", () => {
  test("opening a design that shares one list only marks the artboard whose code changed, and saves nothing", async () => {
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await git(repoDir, "fetch", "origin", "main");
    const before = await read(MANIFEST_FILE);
    expect(staleIds(await open())).toEqual(["profile"]);
    expect(await read(MANIFEST_FILE)).toBe(before);
    expect(agents.size).toBe(0);
  });

  test("a design that follows the whole source folder still tells its screens apart", async () => {
    const upstream = await pushUpstream({
      "app/src/screens/home/HomeView.tsx": "export const HomeView = () => 'v1';\n",
      "app/src/screens/profile/ProfileView.tsx": "export const ProfileView = () => 'v1';\n",
      "app/src/screens/camera/CameraView.tsx": "export const CameraView = () => 'v1';\n",
      "app/src/theme/tokens.css": ":root { --accent: blue; }\n",
      "app/server/index.ts": "export {};\n",
    });
    await git(repoDir, "pull", "origin", "main");
    await store.writeManifest(storageRoot, SLUG, {
      ...(await readDesign()),
      living: { watchPaths: ["app"], reflectedCommit: upstream },
    });
    await pushUpstream({ "app/src/screens/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await git(repoDir, "fetch", "origin", "main");
    expect(staleIds(await open())).toEqual(["profile"]);
  });

  test("mixed folders isolate feature edits but keep top-level files and shared subtrees visible after sync", async () => {
    const feed = "App/Explore/HomeFeed/Feed.swift";
    const card = "App/Explore/ProfileCard/Card.swift";
    const shared = "src/shared/Home/Style.swift";
    const theme = "App/Explore/Theme.swift";
    const baseline = await pushUpstream({
      [feed]: "let rows = 3\n",
      [card]: "let radius = 4\n",
      [shared]: "let spacing = 4\n",
      [theme]: "let tint = 4\n",
      "src/shared/Profile/Style.swift": "let spacing = 5\n",
      ...Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`App/Explore/Layout${i}.swift`, "let size = 4\n"])),
    });
    await trackWithOverview(["App/Explore", "src/camera", "src/shared"], baseline);
    const design = await readDesign();
    await store.writeManifest(storageRoot, SLUG, {
      ...design,
      artboards: design.artboards.map((board) => board.id === "home" ? { ...board, id: "explore-home" } : board),
    });
    await put(path.join(storageRoot, SLUG), "home.html", page('<div data-dc-id="explore-layout-theme"></div>'));

    await pushUpstream({ [card]: "let radius = 8\n" });
    await git(repoDir, "fetch", "origin", "main");
    const report = await open();
    expect(staleIds(report)).toEqual(["profile", "overview"]);
    expect(report.artboards.find((b) => b.artboardId === "explore-home")?.watchPaths).toEqual(["App/Explore/HomeFeed"]);
    expect(report.artboards.find((b) => b.artboardId === "profile")?.watchPaths).toEqual(["App/Explore/ProfileCard"]);
    expect((await click()).refreshingArtboardIds).toEqual(["profile", "overview"]);

    const layout = "App/Explore/Layout6.swift";
    await pushUpstream({ [layout]: "let size = 8\n", [shared]: "let spacing = 8\n", [theme]: "let tint = 8\n" });
    await git(repoDir, "fetch", "origin", "main");
    const after = await open();
    expect(staleIds(after)).toEqual(["explore-home", "profile", "camera", "overview"]);
    for (const board of after.artboards) {
      expect([...board.sharedChangedPaths, ...board.uiChangedPaths]).toEqual(expect.arrayContaining([layout, shared, theme]));
    }
  });

  // The four existing folders plus 28 files fill the budget before counting the overview's root.
  test.each([28, 80])("the shared scope budget covers existing and new files alongside %i direct files", async (count) => {
    const baseline = await pushUpstream(
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`src/Layout${i}.swift`, "let size = 4\n"])),
    );
    await trackWithOverview(["src"], baseline);
    await click();
    const saved = await readDesign();
    expect(saved.living?.watchPaths).toEqual(["src"]);
    expect(saved.livingScopes?.artboards.profile?.watchPaths).toEqual(["src/profile"]);
    expect(saved.livingScopes?.sharedWatchPaths?.length ?? 0).toBeLessThanOrEqual(32);
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await git(repoDir, "fetch", "origin", "main");
    expect(staleIds(await open())).toEqual(["profile", "overview"]);
    const last = `src/Layout${count - 1}.swift`;
    await pushUpstream({ [last]: "let size = 8\n", "src/New.swift": "let size = 1\n" });
    await git(repoDir, "fetch", "origin", "main");
    for (const board of (await open()).artboards) {
      expect([...board.sharedChangedPaths, ...board.uiChangedPaths]).toEqual(expect.arrayContaining([last, "src/New.swift"]));
    }
  });

  test("a new shared folder is not lost when the combined scopes exceed the legacy path budget", async () => {
    const baseline = await pushUpstream({
      ...Object.fromEntries(Array.from({ length: 27 }, (_, i) => [`src/Home-${i}/Tile.swift`, "let size = 4\n"])),
      "src/Layout.swift": "let inset = 4\n",
      "src/Router.swift": "let count = 2\n",
      "src/Palette.swift": "let tint = 3\n",
    });
    await trackWithOverview(["src"], baseline);
    await click();
    await pushUpstream({ "src/Core/Brand.swift": "let color = 8\n" });
    await git(repoDir, "fetch", "origin", "main");
    expect(staleIds(await open())).toEqual(["home", "profile", "camera", "overview"]);
  });

  test("the feature folder limit keeps oversized trees intact", async () => {
    const features = ["Home", "Profile", "Camera"];
    for (let i = 4; i < 65; i++) {
      await mkdir(path.join(repoDir, "src", `${features[i % features.length]}-${i}`));
    }
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await git(repoDir, "fetch", "origin", "main");
    const report = await open();
    expect(staleIds(report)).toEqual(["home", "profile", "camera"]);
    for (const board of report.artboards) expect(board.watchPaths).toEqual(["src"]);
  });

  test("explicit artboard paths override folder names in a mixed directory", async () => {
    for (const name of ["Layout", "Router", "Palette"]) await put(repoDir, `src/${name}.swift`, "let size = 4\n");
    const manifest = await readDesign();
    const livingScopes = {
      version: 1 as const,
      sharedWatchPaths: ["src/shared"],
      artboards: {
        home: { watchPaths: ["src/profile"] },
        profile: { watchPaths: ["src/home"] },
        camera: { watchPaths: ["src/camera"] },
      },
    };
    await store.writeManifest(storageRoot, SLUG, { ...manifest, livingScopes });
    await pushUpstream({ "src/home/HomeView.tsx": "export const HomeView = () => 'v2';\n" });
    expect((await click()).refreshingArtboardIds).toEqual(["profile"]);
    expect((await readDesign()).livingScopes).toEqual(livingScopes);
  });

  test("shared code, and code no artboard can be matched to, counts for all of them", async () => {
    await pushUpstream({ "src/shared/Theme.css": ":root { --accent: red; }\n" });
    await git(repoDir, "fetch", "origin", "main");
    expect(staleIds(await open())).toEqual(["home", "profile", "camera"]);
  });

  test("a folder added after the split was saved is still noticed", async () => {
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await click();
    expect((await readDesign()).livingScopes?.artboards.profile?.watchPaths).toEqual(["src/profile"]);
    await pushUpstream({ "src/navigation/TabBar.tsx": "export const TabBar = () => 'new';\n" });
    await git(repoDir, "fetch", "origin", "main");
    expect(staleIds(await open())).toEqual(["home", "profile", "camera"]);
  });
});

describe("which artboards a change reaches", () => {
  test("a screen that shows another feature's component follows that code too", async () => {
    await align({
      "src/home/HomeView.tsx": "import { ProfileView } from '../profile/ProfileView';\nexport const HomeView = () => ProfileView();\n",
    });
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    expect((await click()).refreshingArtboardIds).toEqual(["home", "profile"]);
  });

  test("swapping an import is a change, reordering imports is not", async () => {
    const view = (imports: string) => `${imports}\nexport const HomeView = () => Header() + Footer();\n`;
    await align({ "src/home/HomeView.tsx": view("import Header from './Old';\nimport Footer from './Footer';") });
    await pushUpstream({ "src/home/HomeView.tsx": view("import Footer from './Footer';\nimport Header from './Old';") });
    expect((await click()).refreshingArtboardIds).toEqual([]);
    await pushUpstream({ "src/home/HomeView.tsx": view("import Footer from './Footer';\nimport Header from './New';") });
    expect((await click()).refreshingArtboardIds).toEqual(["home"]);
  });

  test("a screenshot stored inside the page is still a screenshot", async () => {
    const png = pngOf(1170, 2532).toString("base64");
    await put(path.join(storageRoot, SLUG), "camera.html", page(`<img src="data:image/png;base64,${png}">`));
    await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    expect(await click()).toMatchObject({
      refreshingArtboardIds: [],
      recaptureArtboardIds: [],
      recapturingArtboardIds: ["camera"],
    });
  });
});

describe("one click", () => {
  test("fetches upstream, refreshes the changed HTML artboard, and recaptures the changed screenshot in its own session", async () => {
    const target = await pushUpstream({
      "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n",
      "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n",
    });
    const result = await click();
    expect(result).toMatchObject({
      refreshingArtboardIds: ["profile"],
      recaptureArtboardIds: [],
      recapturingArtboardIds: ["camera"],
      paused: null,
      error: null,
      report: {
        targetCommit: target,
        originFetched: true,
        pendingRefresh: { status: "running", applyWhenReady: true },
        recapture: { artboardIds: ["camera"], active: true, isolated: true },
      },
    });
    expect(agents.size).toBe(2);
    const htmlAgent = [...agents.values()].find((a) => a.labels["design-canvas/living-refresh"] === "true")!;
    const recaptureAgent = [...agents.values()].find((a) => a.labels["design-canvas/living-recapture"] === "true")!;
    expect(htmlAgent.prompt).toContain("profile.html");
    expect(htmlAgent.prompt).not.toContain("camera.html");
    expect(recaptureAgent.prompt).toContain("camera.html");
    expect(recaptureAgent.prompt).not.toContain("profile.html");
    // Older versions of the plugin read this list, and it catches whatever the split missed.
    expect((await readDesign()).living?.watchPaths).toEqual(["src"]);
  });

  test("clicking again while it runs starts nothing new", async () => {
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await click();
    expect((await click()).refreshingArtboardIds).toEqual(["profile"]);
    expect(agents.size).toBe(1);
  });

  test("with nothing new upstream it starts nothing", async () => {
    expect(await click()).toMatchObject({ refreshingArtboardIds: [], recaptureArtboardIds: [], paused: null, error: null });
    expect(agents.size).toBe(0);
  });

  test("an artboard that was never compared is compared with the current code", async () => {
    const manifest = await readDesign();
    await store.writeManifest(storageRoot, SLUG, { ...manifest, living: { ...manifest.living!, reflectedCommit: null } });
    expect((await click()).refreshingArtboardIds).toEqual(["home", "profile"]);
    expect([...agents.values()][0]!.prompt).toContain("no usable baseline");
  });

  test("an open comment holds back only the artboard it is on", async () => {
    await pushUpstream({
      "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n",
      "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n",
    });
    await comment("profile");
    expect(await click()).toMatchObject({
      paused: null,
      refreshingArtboardIds: [],
      recaptureArtboardIds: [],
      recapturingArtboardIds: ["camera"],
    });
    expect(agents.size).toBe(1);
    expect([...agents.values()][0]!.labels["design-canvas/living-recapture"]).toBe("true");
    await comment("home");
    expect(await click()).toMatchObject({ paused: null, refreshingArtboardIds: ["profile"] });
  });

  test("a commented screenshot is not sent off either", async () => {
    await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    await comment("camera");
    expect(await click()).toMatchObject({ paused: "comments", recaptureArtboardIds: [] });
  });

  test("a clone that tracks only some branches still sees the newest upstream", async () => {
    await git(repoDir, "config", "remote.origin.fetch", "+refs/heads/other:refs/remotes/origin/other");
    const targetCommit = await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    expect(await click()).toMatchObject({ refreshingArtboardIds: ["profile"], report: { originFetched: true, targetCommit } });
  });

  test("a design replaced while the click was looking is left alone", async () => {
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    const snapshot = paseo.providers.snapshot;
    paseo.providers.snapshot = (async (...args: Parameters<typeof snapshot>) => {
      const manifest = await readDesign();
      if (manifest.designId === "d-livesync1") {
        await store.writeManifest(storageRoot, SLUG, { ...manifest, designId: "d-replaced1" });
      }
      return snapshot(...args);
    }) as typeof snapshot;
    expect((await click()).error).toContain("replaced while syncing");
    expect(agents.size).toBe(0);
  });

  test("an update that turns out to have run on Opus is thrown away", async () => {
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await click();
    const ref = paseo.agents.ref;
    paseo.agents.ref = ((id: string) => ({
      ...ref(id),
      refresh: async () => ({ agent: { status: "closed", provider: "claude", model: "claude-opus-4-6" } }),
    })) as unknown as typeof ref;
    await finishRefresh({ "profile.html": page("Profile v2") });
    await check();
    expect((await open()).pendingRefresh).toMatchObject({ status: "failed" });
    expect(await apply()).not.toMatchObject({ status: "applied" });
    expect(await read("profile.html")).toBe(page("Profile v1"));
  });

  test("a GitHub sync conflict stops everything", async () => {
    await pushUpstream({
      "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n",
      "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n",
    });
    await store.updateCanvasMetadata(storageRoot, (canvas) => ({
      ...canvas,
      syncState: {
        [SLUG]: {
          repositoryId: "o/r",
          baseCommit: null,
          baseContentDigest: null,
          lastSuccessfulSyncAt: null,
          lastStatus: "conflict" as const,
          unresolvedConflict: true,
        },
      },
    }));
    expect(await click()).toMatchObject({ paused: "conflict", refreshingArtboardIds: [], recaptureArtboardIds: [] });
    expect(agents.size).toBe(0);
  });

  test("an agent that stops without a result is reported, and the next click tries again", async () => {
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    const t0 = Date.now() - 3_600_000;
    await syncLivingDesign({ ...base(), workspaceId: WORKSPACE, now: () => t0 });
    agents.get("agent-1")!.status = "idle";
    await check();
    expect((await open()).pendingRefresh).toMatchObject({ status: "failed" });
    await check();
    expect((await open()).pendingRefresh).toMatchObject({ status: "failed" });
    expect((await click()).refreshingArtboardIds).toEqual(["profile"]);
    expect(agents.size).toBe(2);
  });
});

describe("installing what the click produced", () => {
  test("work on other artboards, comments there and newer upstream commits do not get in the way", async () => {
    const target = await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await click();
    await put(path.join(storageRoot, SLUG), "home.html", page("Home edited meanwhile"));
    await comment("home");
    await pushUpstream({ "src/home/HomeView.tsx": "export const HomeView = () => 'v3';\n" });
    await finishRefresh({ "profile.html": page("Profile v2") });

    await check(true);
    expect((await open()).pendingRefresh).toMatchObject({ status: "candidate_ready", applyWhenReady: true });
    expect(await apply()).toMatchObject({ status: "applied", appliedCommit: target });
    expect(await read("profile.html")).toContain("Profile v2");
    expect(await read("home.html")).toContain("Home edited meanwhile");
    // The newer commit is reported next instead of being claimed by this update.
    expect(staleIds(await open())).toEqual(["home"]);
  });

  test("an edit to the artboard being replaced wins over the update", async () => {
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await click();
    await put(path.join(storageRoot, SLUG), "profile.html", page("Profile edited meanwhile"));
    await finishRefresh({ "profile.html": page("Profile v2") });
    await check();
    expect((await open()).pendingRefresh?.status).toBe("blocked_by_local_changes");
    expect(await apply()).toMatchObject({ status: "blocked_by_local_changes", appliedCommit: null });
    expect(await read("profile.html")).toContain("Profile edited meanwhile");
    // Clicking again starts from the edited artboard.
    expect((await click()).refreshingArtboardIds).toEqual(["profile"]);
    expect(await readFile(path.join((await runState()).candidateDir!, "profile.html"), "utf8")).toContain("edited meanwhile");
  });

  test("a comment on the artboard being replaced holds the update until it is resolved", async () => {
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await click();
    await comment("profile");
    await finishRefresh({ "profile.html": page("Profile v2") });
    await check();
    expect(await click()).toMatchObject({ paused: "comments" });
    expect(agents.size).toBe(1);
    await comment("profile", "resolved");
    expect((await open()).pendingRefresh?.status).toBe("candidate_ready");
    expect(await apply()).toMatchObject({ status: "applied" });
  });

  test("an update is not installed once the artboards were compared with that code by hand", async () => {
    const older = await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await click();
    await finishRefresh({ "profile.html": page("Profile v2") });
    await check();
    await markLivingAligned({ ...base(), targetCommit: older });
    expect(await apply()).toMatchObject({ status: "superseded", appliedCommit: null });
    expect(await read("profile.html")).toBe(page("Profile v1"));
  });

  test("an update noticed long after it finished still installs", async () => {
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await click();
    await finishRefresh({ "profile.html": page("Profile v2") });
    const { deadlineAt } = await runState();
    await checkLivingDesigns({ ...base(), now: () => deadlineAt! + 1 });
    expect(await apply()).toMatchObject({ status: "applied" });
  });

  test("without a copy to undo to, nothing is replaced", async () => {
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await click();
    await finishRefresh({ "profile.html": page("Profile v2") });
    await check();
    const { runId, targetCommit } = await runState();
    const copy = await resolveCandidateDir(storageRoot, SLUG, targetCommit!, paseoHome, `undo${runId}`);
    await mkdir(path.join(copy, "profile.html"));
    const applied = await apply();
    expect(applied).toMatchObject({ appliedCommit: null });
    expect(applied.reason).toContain("Undo");
    expect(await read("profile.html")).toBe(page("Profile v1"));
  });

  test("local files that never travel with a design survive an update", async () => {
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await put(path.join(storageRoot, SLUG), ".history/old.html", "kept");
    await click();
    await finishRefresh({ "profile.html": page("Profile v2") });
    await check();
    expect(await apply()).toMatchObject({ status: "applied" });
    expect(await read(".history/old.html")).toBe("kept");
  });

  test("the next upstream change installs on top of the previous update", async () => {
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await click();
    await finishRefresh({ "profile.html": page("Profile v2") });
    await check();
    await apply();
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v3';\n" });
    await click();
    await finishRefresh({ "profile.html": page("Profile v3") });
    await check();
    expect(await apply()).toMatchObject({ status: "applied" });
    expect(await read("profile.html")).toContain("Profile v3");
  });
});

describe("undoing an update", () => {
  async function update(): Promise<string> {
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await click();
    await finishRefresh({
      "profile.html": page('Profile v2 <img src="assets/avatar.png">'),
      "assets/avatar.png": "avatar",
    });
    await check();
    const applied = await apply();
    expect(applied.status).toBe("applied");
    return applied.undoRunId!;
  }

  test("puts the artboard and its baseline back, and leaves later work alone", async () => {
    const runId = await update();
    await put(path.join(storageRoot, SLUG), "home.html", page("Home edited later"));
    await undo(runId);
    expect(await read("profile.html")).toBe(page("Profile v1"));
    expect(await read("home.html")).toContain("Home edited later");
    expect(await read("assets/avatar.png").catch(() => null)).toBeNull();
    expect(staleIds(await open())).toEqual(["profile"]);
    await expect(undo(runId)).rejects.toThrow("no longer be undone");
  });

  test("refuses once the updated artboard was edited", async () => {
    const runId = await update();
    await put(path.join(storageRoot, SLUG), "profile.html", page("Profile v2, touched up"));
    await expect(undo(runId)).rejects.toThrow("edited since");
    expect(await read("profile.html")).toContain("touched up");
  });
});

test("undo refuses once the artboards were compared with newer code", async () => {
  await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
  await click();
  await finishRefresh({ "profile.html": page("Profile v2") });
  await check();
  const { undoRunId } = await apply();
  await align({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v3';\n" });
  const before = await read(MANIFEST_FILE);
  await expect(undo(undoRunId!)).rejects.toThrow("newer code");
  expect(await read(MANIFEST_FILE)).toBe(before);
  expect(await read("profile.html")).toContain("Profile v2");
});

describe("screenshots recaptured in a standalone session", () => {
  test("stay marked as in progress across opens and re-clicks until recaptured or stopped", async () => {
    const targetCommit = await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    const t0 = Date.now() - 3_600_000;
    const first = await syncLivingDesign({ ...base(), workspaceId: WORKSPACE, now: () => t0 });
    expect(first).toMatchObject({
      recaptureArtboardIds: [],
      recapturingArtboardIds: ["camera"],
      recaptureAgentId: "agent-1",
    });
    // Deprecated client-side recordLivingRecapture cannot overwrite the standalone session.
    await recordLivingRecapture({ ...base(), agentId: "chat", targetCommit, artboardIds: ["camera"], now: () => t0 });
    await check();
    expect((await open()).recapture).toMatchObject({ agentId: "agent-1", artboardIds: ["camera"], active: true });
    expect((await click()).recaptureAgentId).toBe("agent-1");
    expect(agents.size).toBe(1);

    agents.get("agent-1")!.status = "idle";
    expect((await open()).recapture?.active).toBe(false);
    const second = await click();
    expect(second.recapturingArtboardIds).toEqual(["camera"]);
    expect(second.recaptureAgentId).toBe("agent-2");
    expect(agents.size).toBe(2);
  });
});
