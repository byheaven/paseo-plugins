import { beforeEach } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { COMMENTS_FILE, MANIFEST_FILE, type Manifest, manifestSchema } from "../shared/design";
import { DEFAULT_DESIGN_CANVAS_CONFIG } from "../shared/settings";
import {
  CANDIDATE_READY_MARKER,
  checkLivingDesigns,
  installLivingCandidate,
  markLivingAligned,
  undoLivingRefresh,
} from "../server/living";
import { analyzeLivingImpact } from "../server/living-impact";
import { syncLivingDesign } from "../server/living-sync";
import * as store from "../server/store";
import type { PaseoApi } from "../server/workspace";
import { git, put, useLivingGitFixture, type LivingGitFixture } from "./living-sync-git-fixture";

export const SLUG = "app";
export const WORKSPACE = "ws-1";

type AgentRecord = {
  status: string;
  prompt: string;
  provider: string;
  model: string;
  background: boolean;
  labels: Record<string, string>;
  metadata: Record<string, unknown>;
};

export const page = (body: string): string => `<!doctype html><html><head></head><body><main>${body}</main></body></html>`;

export function pngOf(width: number, height: number): Buffer {
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write("IHDR", 12, "ascii");
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png;
}

export const staleIds = (report: Awaited<ReturnType<typeof analyzeLivingImpact>>): string[] =>
  report.artboards.filter((board) => board.status === "stale").map((board) => board.artboardId);

export function useLivingSyncFixture() {
  const repos = useLivingGitFixture("dc-living-sync-", {
    "src/home/HomeView.tsx": "export const HomeView = () => 'v1';\n",
    "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v1';\n",
    "src/camera/CameraView.tsx": "export const CameraView = () => 'v1';\n",
    "src/shared/Theme.css": ":root { --accent: blue; }\n",
  });
  let fixture: Awaited<ReturnType<typeof setUpLivingSync>>;
  beforeEach(async () => {
    fixture = await setUpLivingSync(repos());
  });
  return () => fixture;
}

async function setUpLivingSync({
  repoDir,
  storageRoot,
  paseoHome,
  initialCommit,
  pushUpstream,
}: LivingGitFixture) {
  const agents = new Map<string, AgentRecord>();
  let spawned = 0;
  const paseo = {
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

  /** Makes the workspace and the design match the newest upstream code. */
  async function align(files: Record<string, string>): Promise<void> {
    const targetCommit = await pushUpstream(files);
    await git(repoDir, "fetch", "origin", "main");
    await markLivingAligned({ ...base(), targetCommit });
  }

  return {
    repoDir,
    storageRoot,
    paseoHome,
    agents,
    paseo,
    pushUpstream,
    read,
    readDesign,
    runState,
    base,
    click,
    check,
    open,
    apply,
    undo,
    comment,
    finishRefresh,
    align,
  };
}
