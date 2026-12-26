import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { COMMENTS_FILE, MANIFEST_FILE, type Manifest, manifestSchema } from "../shared/design";
import { DEFAULT_DESIGN_CANVAS_CONFIG, parseDesignCanvasConfig } from "../shared/settings";
import {
  CANDIDATE_READY_MARKER,
  checkLivingDesigns,
  installLivingCandidate,
  markLivingAligned,
  restoreLivingBaselines,
  startLivingRefresh,
} from "../server/living";
import { analyzeLivingImpact, listAllowedLivingModels, resolveLivingModelConfig } from "../server/living-impact";
import { recordRecaptureOpenCapability } from "../server/living-agent";
import { commitLivingRecapture, findBoundRecaptureForAgent, startLivingRecapture } from "../server/living-recapture";
import { recordLivingRecapture, syncLivingDesign } from "../server/living-sync";
import { createRecaptureTools } from "../server/tools";
import designCanvasPlugin from "../index.server";
import { listKeptVersions } from "../server/history";
import * as store from "../server/store";
import type { PaseoApi } from "../server/workspace";
import { LivingController, livingBar } from "../client/living";

const execFileAsync = promisify(execFile);
const SLUG = "app";
const WORKSPACE = "ws-1";

let root: string;
let repoDir: string;
let upstreamDir: string;
let storageRoot: string;
let paseoHome: string;
let initialCommit: string;

interface MockAgentRecord {
  id: string;
  workspaceId: string;
  provider: string;
  model: string | null;
  status: string;
  background: boolean;
  autoArchive?: boolean;
  archivedAt: string | null;
  labels: Record<string, string>;
  metadata: Record<string, unknown>;
  pendingPermissions?: unknown[];
  attentionReason?: string | null;
  createPrompt?: string;
  sentMessages: Array<{ text: string; messageId?: string }>;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
  return (await execFileAsync("git", ["-C", cwd, ...identity, ...args])).stdout.trim();
}

async function put(dir: string, file: string, content: string | Buffer): Promise<void> {
  await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
  await writeFile(path.join(dir, file), content);
}

async function pushUpstream(files: Record<string, string>): Promise<string> {
  for (const [file, content] of Object.entries(files)) await put(upstreamDir, file, content);
  await git(upstreamDir, "add", ".");
  await git(upstreamDir, "commit", "-m", "upstream change");
  await git(upstreamDir, "push", "origin", "main");
  return git(upstreamDir, "rev-parse", "HEAD");
}

const page = (body: string): string => `<!doctype html><html><head></head><body><main>${body}</main></body></html>`;

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  let c = 0xffffffff;
  for (const byte of Buffer.concat([typeBuf, data])) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function pngOf(width: number, height: number, tag = 0): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const pixelPayload = Buffer.from([0, tag & 0xff, (tag >> 8) & 0xff, (tag >> 16) & 0xff]);
  const idat = deflateSync(pixelPayload);
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);
}

function createStrictMockPaseo(options?: {
  providers?: Array<{
    provider: string;
    enabled: boolean;
    status?: string;
    models: Array<{ id: string; label?: string; description?: string; isDefault?: boolean }>;
  }>;
  resolveCreate?: (req: Record<string, unknown>, id: string) => Partial<MockAgentRecord>;
  onSend?: (agent: MockAgentRecord, text: string, opts?: { messageId?: string }) => Promise<void> | void;
  onRefresh?: (id: string, rec: MockAgentRecord | undefined) => Promise<{ agent: MockAgentRecord } | null>;
  onArchive?: (id: string, rec: MockAgentRecord | undefined) => Promise<void>;
  workspaceArchiving?: boolean;
}) {
  const agents = new Map<string, MockAgentRecord>();
  const createRequests: Array<Record<string, unknown>> = [];
  const archivedIds: string[] = [];
  let workspaceArchiving = Boolean(options?.workspaceArchiving);
  let seq = 0;

  const providers = options?.providers ?? [
    {
      provider: "smart-router",
      enabled: true,
      models: [
        { id: "design", label: "Design / UI · Opus 5.6", description: "claude/claude-opus-5-6" },
        { id: "default", label: "Default", description: "first route" },
        { id: "feature", label: "Feature · Gemini Neon", description: "antigravity/gemini-4-neon" },
        { id: "general", label: "General · Gemini Neon", description: "antigravity/gemini-4-neon" },
        { id: "mechanical", label: "Mechanical · Gemini Helium", description: "antigravity/gemini-helium" },
      ],
    },
    {
      provider: "antigravity",
      enabled: true,
      models: [
        { id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true },
        { id: "gemini-helium", label: "Gemini Helium" },
      ],
    },
  ];

  // Pre-seed a realistic left design chat on Opus 5.6 to assert zero pollution / zero sends.
  const leftChat: MockAgentRecord = {
    id: "left-opus-chat",
    workspaceId: WORKSPACE,
    provider: "claude",
    model: "claude-opus-5-6",
    status: "idle",
    background: false,
    archivedAt: null,
    labels: { "design-canvas/enabled": "true" },
    metadata: { "smart-router.route": { routeId: "design", provider: "claude", model: "claude-opus-5-6", switches: [] } },
    sentMessages: [],
  };
  agents.set(leftChat.id, leftChat);

  const paseo = {
    providers: {
      snapshot: async () => ({ entries: providers }),
    },
    workspaces: {
      ref: (workspaceId: string) => ({
        refresh: async () => ({
          id: workspaceId,
          workspaceDirectory: repoDir,
          archivingAt: workspaceArchiving ? new Date().toISOString() : null,
        }),
        agents: {
          create: async (req: Record<string, unknown>) => {
            createRequests.push(req);
            const id = `agent-${++seq}`;
            const cfg = (req.config ?? {}) as { provider?: string };
            const requested = String(cfg.provider ?? "");
            const isRouter = requested.startsWith("smart-router/");
            const routeId = isRouter ? requested.slice("smart-router/".length) : null;
            const defaultResolved: MockAgentRecord = {
              id,
              workspaceId,
              provider: isRouter ? "antigravity" : requested.split("/")[0] || "antigravity",
              model: isRouter ? (routeId === "general" ? "gemini-4-neon" : "gemini-helium") : (requested.split("/")[1] ?? null),
              status: req.prompt ? "running" : "idle",
              background: Boolean(req.background),
              autoArchive: Boolean(req.autoArchive),
              archivedAt: null,
              labels: { ...((req.labels as Record<string, string>) ?? {}) },
              metadata: {
                ...((req.metadata as Record<string, unknown>) ?? {}),
                ...(isRouter
                  ? {
                      "smart-router.route": {
                        routeId,
                        provider: "antigravity",
                        model: routeId === "general" ? "gemini-4-neon" : "gemini-helium",
                        switches: [],
                      },
                    }
                  : {}),
              },
              createPrompt: typeof req.prompt === "string" ? req.prompt : undefined,
              sentMessages: typeof req.prompt === "string" ? [{ text: req.prompt }] : [],
            };
            const record: MockAgentRecord = {
              ...defaultResolved,
              ...(options?.resolveCreate ? options.resolveCreate(req, id) : {}),
              id,
            };
            agents.set(id, record);
            // Match real Paseo SDK handle shape (`id` + `current()`, NOT raw `provider`/`model` on handle).
            return {
              id,
              current: () => ({ ...record }),
            };
          },
        },
      }),
    },
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          const rec = agents.get(id);
          if (options?.onRefresh) return options.onRefresh(id, rec);
          return rec ? { agent: { ...rec } } : null;
        },
        send: async (text: string, opts?: { messageId?: string }) => {
          const rec = agents.get(id);
          if (!rec) throw new Error(`Unknown agent ${id}`);
          if (options?.onSend) {
            await options.onSend(rec, text, opts);
          } else {
            rec.sentMessages.push({ text, messageId: opts?.messageId });
            rec.status = "running";
          }
        },
        archive: async () => {
          archivedIds.push(id);
          const rec = agents.get(id);
          if (options?.onArchive) {
            await options.onArchive(id, rec);
            return;
          }
          if (rec) {
            rec.archivedAt = new Date().toISOString();
            rec.status = "closed";
          }
        },
      }),
    },
  } as unknown as PaseoApi;

  return {
    paseo,
    agents,
    createRequests,
    archivedIds,
    leftChat,
    setWorkspaceArchiving: (value: boolean) => {
      workspaceArchiving = value;
    },
  };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "dc-recapture-iso-"));
  [repoDir, upstreamDir, storageRoot, paseoHome] = ["work", "teammate", "storage", "home"].map((d) =>
    path.join(root, d),
  ) as [string, string, string, string];
  const originDir = path.join(root, "origin.git");
  await execFileAsync("git", ["init", "--bare", "-b", "main", originDir]);
  await execFileAsync("git", ["clone", originDir, upstreamDir]).catch(() => {});
  await git(upstreamDir, "checkout", "-B", "main");
  initialCommit = await pushUpstream({
    "src/home/HomeView.tsx": "export const HomeView = () => 'v1';\n",
    "src/camera/CameraView.tsx": "export const CameraView = () => 'v1';\n",
    "src/gallery/GalleryView.tsx": "export const GalleryView = () => 'v1';\n",
  });
  await execFileAsync("git", ["clone", originDir, repoDir]);

  const manifest = manifestSchema.parse({
    version: 1,
    designId: "d-recap01",
    title: "App",
    kind: "prototype",
    artboards: [
      { id: "home", title: "Home", file: "home.html", width: 390 },
      { id: "camera", title: "Camera", file: "camera.html", width: 390 },
      { id: "gallery", title: "Gallery", file: "gallery.html", width: 390 },
    ],
    living: { watchPaths: ["src"], sourceRef: "main", reflectedCommit: initialCommit },
    livingScopes: {
      version: 1,
      artboards: {
        home: { watchPaths: ["src/home"], kind: "html" },
        camera: { watchPaths: ["src/camera"], kind: "screenshot" },
        gallery: { watchPaths: ["src/gallery"], kind: "screenshot" },
      },
    },
  });
  const design = path.join(storageRoot, SLUG);
  await put(design, MANIFEST_FILE, `${JSON.stringify(manifest, null, 2)}\n`);
  await put(design, "home.html", page("Home v1"));
  await put(design, "camera.html", '<!doctype html><html><head></head><body><img src="assets/camera.png"></body></html>');
  await put(design, "gallery.html", '<!doctype html><html><head></head><body><img src="assets/gallery.png"></body></html>');
  await put(design, "assets/camera.png", pngOf(1170, 2532, 1));
  await put(design, "assets/gallery.png", pngOf(1170, 2532, 2));
  await store.initCanvas(storageRoot, { workspaceId: WORKSPACE, workspaceRoot: repoDir });
  await store.recordLivingAuth(storageRoot, SLUG, {
    authorized: false,
    designId: "d-recap01",
    livingConfigHash: store.computeLivingConfigHash(manifest.living!, manifest.livingScopes),
    authorizedAt: Date.now(),
    source: "remote_pull",
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("Red-First: Standalone non-Opus screenshot recapture isolation", () => {
  test("one-click sync spawns an isolated background Mechanical session on the host without touching the left Opus chat and returns empty legacy recaptureArtboardIds", async () => {
    const target = await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    const mock = createStrictMockPaseo();

    const result = await syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });

    // Mixed-version safety: legacy `recaptureArtboardIds` MUST be empty so unrefreshed clients never send to left chat.
    expect(result.error).toBeNull();
    expect(result.recaptureArtboardIds).toEqual([]);
    expect((result as unknown as { recapturingArtboardIds?: string[] }).recapturingArtboardIds).toEqual(["camera"]);
    expect(mock.leftChat.sentMessages).toEqual([]);

    // Host created a standalone background (non-autoArchive) session on smart-router/mechanical with directReroute disabled.
    expect(mock.createRequests).toHaveLength(1);
    const req = mock.createRequests[0]!;
    expect((req.config as { provider?: string }).provider).toBe("smart-router/mechanical");
    expect(req.background).toBe(true);
    expect(req.autoArchive).toBeFalsy();
    expect(req.prompt).toBeUndefined(); // Created WITHOUT prompt so Opus check runs BEFORE a single token is sent!
    expect((req.metadata as Record<string, unknown>)?.["smart-router.directReroute"]).toBe(false);
    expect((req.labels as Record<string, string>)?.["design-canvas/living-recapture"]).toBe("true");

    const spawned = mock.agents.get("agent-1")!;
    expect(spawned.sentMessages).toHaveLength(1);
    expect(spawned.sentMessages[0]!.text).toContain("camera");
    expect(spawned.sentMessages[0]!.text).toContain("design_commit_recapture");
    expect(spawned.sentMessages[0]!.text).toContain(target);

    // Report carries the standalone agentId directly for the top bar jump button.
    expect(result.report.recapture).toMatchObject({
      agentId: "agent-1",
      targetCommit: target,
      artboardIds: ["camera"],
      active: true,
    });
  });

  test("zero-token Opus guard: tampered smart-router/mechanical resolving to Opus at create time is archived BEFORE send()", async () => {
    await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    const mock = createStrictMockPaseo({
      resolveCreate: () => ({
        provider: "claude",
        model: "claude-opus-5-6",
        metadata: {
          "smart-router.route": { routeId: "mechanical", provider: "claude", model: "claude-opus-5-6", switches: [] },
        },
      }),
    });

    const result = await syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });

    expect(result.error).toMatch(/opus|disallowed|policy/i);
    expect(mock.archivedIds).toEqual(["agent-1"]);
    expect(mock.agents.get("agent-1")!.sentMessages).toEqual([]);
    expect(mock.leftChat.sentMessages).toEqual([]);
    expect(result.report.recapture).toBeNull();
  });

  test("positive model verification rejects { provider: 'claude', model: null } and unresolved virtual 'smart-router' BEFORE send() for both screenshot and HTML", async () => {
    await pushUpstream({
      "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n",
      "src/home/HomeView.tsx": "export const HomeView = () => 'v2';\n",
    });

    // Case A: null model on claude.
    const nullModelMock = createStrictMockPaseo({
      resolveCreate: () => ({
        provider: "claude",
        model: null,
        metadata: {},
      }),
    });
    const resA = await syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: nullModelMock.paseo,
      paseoHome,
    });
    expect(resA.error).toBeTruthy();
    for (const [id, agent] of nullModelMock.agents) {
      if (id === "left-opus-chat") continue;
      expect(agent.sentMessages).toEqual([]);
      expect(nullModelMock.archivedIds).toContain(id);
    }

    // Case B: unresolved virtual smart-router provider.
    const virtualMock = createStrictMockPaseo({
      resolveCreate: () => ({
        provider: "smart-router",
        model: "mechanical",
        metadata: {},
      }),
    });
    const resB = await syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: virtualMock.paseo,
      paseoHome,
    });
    expect(resB.error).toBeTruthy();
    for (const [id, agent] of virtualMock.agents) {
      if (id === "left-opus-chat") continue;
      expect(agent.sentMessages).toEqual([]);
      expect(virtualMock.archivedIds).toContain(id);
    }
  });

  test("fail closed when no compliant non-Opus model exists (never falls back to left chat or Opus)", async () => {
    await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    const mock = createStrictMockPaseo({
      providers: [
        {
          provider: "smart-router",
          enabled: true,
          models: [{ id: "design", label: "Design · Opus 5.6", description: "claude/claude-opus-5-6" }],
        },
        {
          provider: "claude",
          enabled: true,
          models: [{ id: "claude-opus-5-6", label: "Claude Opus 5.6", isDefault: true }],
        },
      ],
    });

    const result = await syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });

    expect(result.error).toMatch(/lightweight|non-opus|available/i);
    expect(mock.createRequests).toHaveLength(0);
    expect(mock.leftChat.sentMessages).toEqual([]);
  });

  test("concurrent double-click / desktop+mobile sync deduplicates into one standalone recapture session", async () => {
    await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => (releaseCreate = resolve));
    const mock = createStrictMockPaseo();
    const origCreate = mock.paseo.workspaces.ref(WORKSPACE).agents.create;
    let calls = 0;
    (mock.paseo.workspaces as unknown as { ref: (id: string) => unknown }).ref = (wsId: string) => ({
      refresh: async () => ({ id: wsId, workspaceDirectory: repoDir, archivingAt: null }),
      agents: {
        create: async (req: Record<string, unknown>) => {
          calls += 1;
          if (calls === 1) await createGate;
          return origCreate(req as never);
        },
      },
    });

    const first = syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    const second = syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    await new Promise((r) => setTimeout(r, 40));
    releaseCreate();

    const [r1, r2] = await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(r1.error).toBeNull();
    expect(r2.error).toBeNull();
    expect(r1.report.recapture?.agentId).toBe("agent-1");
    expect(r2.report.recapture?.agentId).toBe("agent-1");
  });

  test("ambiguous send timeout when daemon already accepted prompt does not archive or spawn a duplicate on retry", async () => {
    await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    const mock = createStrictMockPaseo({
      onSend: async (agent, text, opts) => {
        // Simulate daemon accepting message and transitioning agent to running before network timeout.
        agent.sentMessages.push({ text, messageId: opts?.messageId });
        agent.status = "running";
        throw new Error("Request timed out after 30000ms");
      },
    });

    const r1 = await syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(mock.archivedIds).toEqual([]);
    expect(r1.report.recapture).toMatchObject({ agentId: "agent-1", active: true });

    const r2 = await syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(mock.createRequests).toHaveLength(1);
    expect(r2.report.recapture?.agentId).toBe("agent-1");
  });

  test("error/closed/archived recapture agent is immediately inactive (not masked by pickup grace) and can be rerun cleanly", async () => {
    const target = await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    const mock = createStrictMockPaseo();
    const t0 = 1_700_000_000_000;

    await syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
      now: () => t0,
    });
    // Agent immediately errors 1s later (well within RECAPTURE_PICKUP_MS = 10s).
    mock.agents.get("agent-1")!.status = "error";
    const impact = await analyzeLivingImpact({
      storageRoot,
      workspaceRoot: repoDir,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
      now: () => t0 + 1_000,
    });
    expect(impact.recapture).toMatchObject({ agentId: "agent-1", targetCommit: target, active: false });

    // Clicking sync again spawns a clean fresh session (agent-2).
    const rerun = await syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
      now: () => t0 + 2_000,
    });
    expect(rerun.error).toBeNull();
    expect(rerun.report.recapture).toMatchObject({ agentId: "agent-2", active: true });
  });

  test("legacy recordLivingRecapture cannot overwrite an active standalone recapture with a left-chat Opus agent", async () => {
    const target = await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    const mock = createStrictMockPaseo();

    await syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    await recordLivingRecapture({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      agentId: "left-opus-chat",
      targetCommit: target,
      artboardIds: ["camera"],
    });
    const impact = await analyzeLivingImpact({
      storageRoot,
      workspaceRoot: repoDir,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(impact.recapture?.agentId).toBe("agent-1");
  });

  test("mixed design starts HTML refresh and standalone screenshot recapture independently on one click", async () => {
    await pushUpstream({
      "src/home/HomeView.tsx": "export const HomeView = () => 'v2';\n",
      "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n",
    });
    const mock = createStrictMockPaseo();

    const result = await syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });

    expect(result.error).toBeNull();
    expect(result.refreshingArtboardIds).toEqual(["home"]);
    expect(result.recaptureArtboardIds).toEqual([]);
    expect((result as unknown as { recapturingArtboardIds?: string[] }).recapturingArtboardIds).toEqual(["camera"]);
    expect(mock.createRequests).toHaveLength(2);
    expect(mock.leftChat.sentMessages).toEqual([]);
    expect(result.report.pendingRefresh?.status).toBe("running");
    expect(result.report.recapture?.active).toBe(true);
  });

  test("remote_pull design never spawns recapture on check/analyze and fails closed when livingCatchupEnabled is false", async () => {
    await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    const mock = createStrictMockPaseo();

    await checkLivingDesigns({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
      fetchOrigin: true,
    });
    expect(mock.createRequests).toHaveLength(0);

    const disabledCfg = parseDesignCanvasConfig({ livingCatchupEnabled: false });
    await expect(
      syncLivingDesign({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: WORKSPACE,
        slug: SLUG,
        config: disabledCfg,
        paseo: mock.paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/disabled/i);
    expect(mock.createRequests).toHaveLength(0);
  });

  test("scoped recapture tools commit staging screenshots atomically, block out-of-bounds/HTML-redraw/shared-comment/Opus-switch, and support partial commit", async () => {
    const target = await pushUpstream({
      "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n",
      "src/gallery/GalleryView.tsx": "export const GalleryView = () => 'v2';\n",
    });
    // Use workspace storageMode so createRecaptureTools resolves storageRoot = path.join(repoDir, "design").
    const wsStorage = path.join(repoDir, "design");
    const manifest = (await store.readManifest(storageRoot, SLUG)).manifest!;
    const wsDesign = path.join(wsStorage, SLUG);
    await put(wsDesign, MANIFEST_FILE, `${JSON.stringify(manifest, null, 2)}\n`);
    await put(wsDesign, "home.html", page("Home v1"));
    await put(wsDesign, "camera.html", '<!doctype html><html><head></head><body><img src="assets/camera.png"></body></html>');
    await put(wsDesign, "gallery.html", '<!doctype html><html><head></head><body><img src="assets/gallery.png"></body></html>');
    await put(wsDesign, "assets/camera.png", pngOf(1170, 2532, 1));
    await put(wsDesign, "assets/gallery.png", pngOf(1170, 2532, 2));
    await store.initCanvas(wsStorage, { workspaceId: WORKSPACE, workspaceRoot: repoDir });
    await store.recordLivingAuth(wsStorage, SLUG, {
      authorized: false,
      designId: "d-recap01",
      livingConfigHash: store.computeLivingConfigHash(manifest.living!, manifest.livingScopes),
      authorizedAt: Date.now(),
      source: "remote_pull",
    });

    const cfgWs = { ...DEFAULT_DESIGN_CANVAS_CONFIG, storageMode: "workspace" as const };
    const mock = createStrictMockPaseo();
    const synced = await syncLivingDesign({
      storageRoot: wsStorage,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: cfgWs,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(synced.error).toBeNull();
    const agentId = synced.recaptureAgentId!;
    const tools = createRecaptureTools({ getConfig: () => cfgWs });
    expect(tools.map((t) => t.name)).toEqual(["design_read", "design_commit_recapture"]);
    const readTool = tools.find((t) => t.name === "design_read")!;
    const commitTool = tools.find((t) => t.name === "design_commit_recapture")!;
    const toolCtx = {
      agent: { id: agentId, cwd: repoDir, workspaceId: WORKSPACE, title: "Recap", provider: "antigravity" },
      paseo: mock.paseo,
    } as never;

    // 1. Scoped design_read refuses another slug and unbound agents, and returns stagingDir for bound slug.
    const wrongSlugRes = await readTool.execute({ slug: "other" }, toolCtx);
    expect(wrongSlugRes.isError).toBe(true);
    const unboundRes = await readTool.execute(
      {},
      { agent: { id: "left-opus-chat", cwd: repoDir, workspaceId: WORKSPACE, title: "Left", provider: "claude" }, paseo: mock.paseo } as never,
    );
    expect(unboundRes.isError).toBe(true);
    const boundRead = (await readTool.execute({}, toolCtx)) as { text: string; isError?: boolean; structuredContent?: { stagingDir: string } };
    expect(boundRead.isError).toBeFalsy();
    const stagingDir = boundRead.structuredContent!.stagingDir;
    expect(stagingDir).toBeTruthy();

    // 2. Out-of-bounds edit (touching home.html in staging) MUST be refused.
    const newCameraPng = pngOf(1170, 2532, 99);
    await writeFile(path.join(stagingDir, "assets/camera.png"), newCameraPng);
    await writeFile(path.join(stagingDir, "home.html"), page("HACKED HOME"));
    const oobRes = (await commitTool.execute({ artboardIds: ["camera"] }, toolCtx)) as { text: string; isError?: boolean };
    expect(oobRes.isError).toBe(true);
    expect(oobRes.text).toMatch(/out-of-bounds/i);
    // Restore staging home.html so only camera.png differs.
    await writeFile(path.join(stagingDir, "home.html"), page("Home v1"));

    // 3. Mid-session switch to Opus MUST refuse commit.
    const recAgent = mock.agents.get(agentId)!;
    recAgent.provider = "claude";
    recAgent.model = "claude-opus-5-6";
    const opusRes = (await commitTool.execute({ artboardIds: ["camera"] }, toolCtx)) as { text: string; isError?: boolean };
    expect(opusRes.isError).toBe(true);
    expect(opusRes.text).toMatch(/opus|disallowed|policy/i);
    recAgent.provider = "antigravity";
    recAgent.model = "gemini-helium";

    // 4. Partial commit for ["camera"] succeeds, updates assets/camera.png + camera baseline, keeps ["gallery"] pending.
    const commit1 = await commitTool.execute({ artboardIds: ["camera"] }, toolCtx);
    expect(commit1.isError).toBeFalsy();
    expect(await readFile(path.join(wsDesign, "assets/camera.png"))).toEqual(newCameraPng);
    expect(await readFile(path.join(wsDesign, "home.html"), "utf8")).toBe(page("Home v1"));
    const manAfter1 = (await store.readManifest(wsStorage, SLUG)).manifest!;
    expect(manAfter1.livingScopes?.artboards.camera?.reflectedCommit).toBe(target);
    expect(manAfter1.livingScopes?.artboards.gallery?.reflectedCommit).toBeUndefined();
    const canvasAfter1 = await store.readCanvasFileStrict(wsStorage);
    expect(canvasAfter1.livingState?.[SLUG]?.recapture?.artboardIds).toEqual(["gallery"]);

    // 5. Commit ["gallery"] via unchangedArtboards attestation completes the run and clears recapture.
    const commit2 = await commitTool.execute(
      { artboardIds: ["gallery"], unchangedArtboards: { gallery: "Visual layout unchanged in this commit" } },
      toolCtx,
    );
    expect(commit2.isError).toBeFalsy();
    const canvasAfter2 = await store.readCanvasFileStrict(wsStorage);
    expect(canvasAfter2.livingState?.[SLUG]?.recapture).toBeNull();
    const manAfter2 = (await store.readManifest(wsStorage, SLUG)).manifest!;
    expect(manAfter2.livingScopes?.artboards.gallery?.reflectedCommit).toBe(target);
  });

  test("commitLivingRecapture rejects HTML redraw of embedded screenshot, shared-image open comment, and local image edits", async () => {
    // Embedded screenshot artboard.
    const embPng = pngOf(1170, 2532, 7).toString("base64");
    await put(path.join(storageRoot, SLUG), "camera.html", page(`<img src="data:image/png;base64,${embPng}">`));
    // Make gallery share assets/shared.png with home (wait: add shared image to camera? Use gallery + home sharing assets/gallery.png).
    await put(
      path.join(storageRoot, SLUG),
      "home.html",
      '<!doctype html><html><body><main>Home</main><img src="assets/gallery.png"></body></html>',
    );
    await pushUpstream({
      "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n",
      "src/gallery/GalleryView.tsx": "export const GalleryView = () => 'v2';\n",
    });

    const mock = createStrictMockPaseo();
    const synced = await syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    const agentId = synced.recaptureAgentId!;
    const stagingDir = (await store.readCanvasFileStrict(storageRoot)).livingState?.[SLUG]?.recapture?.stagingDir!;

    // A. Redrawing embedded screenshot camera.html as pure HTML MUST be rejected.
    await writeFile(path.join(stagingDir, "camera.html"), page("<div>Fake HTML redraw</div><button>Shoot</button>"));
    await expect(
      commitLivingRecapture({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: WORKSPACE,
        agentId,
        artboardIds: ["camera"],
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo: mock.paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/redrawn as HTML|no longer a screenshot/i);

    // Restore valid embedded screenshot update in staging for camera.
    const embPng2 = pngOf(1170, 2532, 8).toString("base64");
    await writeFile(path.join(stagingDir, "camera.html"), page(`<img src="data:image/png;base64,${embPng2}">`));

    // B. Shared image assets/gallery.png blocked when home has an open comment.
    await writeFile(path.join(stagingDir, "assets/gallery.png"), pngOf(1170, 2532, 55));
    const rect = { x: 0, y: 0, width: 10, height: 10 };
    await put(
      path.join(storageRoot, SLUG),
      COMMENTS_FILE,
      JSON.stringify({
        version: 1,
        nextNumber: 2,
        comments: [
          {
            id: "c-shared1",
            number: 1,
            status: "pending",
            body: "Keep this image",
            createdAt: 1,
            anchor: { artboardId: "home", path: "img", tag: "img", text: "", html: "<img>", rect },
          },
        ],
      }),
    );
    await expect(
      commitLivingRecapture({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: WORKSPACE,
        agentId,
        artboardIds: ["gallery"],
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo: mock.paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/shared with artboard "home"/i);

    // C. Remove comment, then mutate live assets/gallery.png locally -> local edit protection rejects overwrite.
    await put(path.join(storageRoot, SLUG), COMMENTS_FILE, JSON.stringify({ version: 1, nextNumber: 2, comments: [] }));
    await put(path.join(storageRoot, SLUG), "assets/gallery.png", pngOf(1170, 2532, 77));
    await expect(
      commitLivingRecapture({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: WORKSPACE,
        agentId,
        artboardIds: ["gallery"],
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo: mock.paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/modified locally/i);

    // D. Embedded screenshot camera STILL commits cleanly when untouched locally (reset staging gallery.png first).
    await writeFile(path.join(stagingDir, "assets/gallery.png"), pngOf(1170, 2532, 2));
    const ok = await commitLivingRecapture({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      agentId,
      artboardIds: ["camera"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(ok.committedArtboardIds).toEqual(["camera"]);
    expect(await readFile(path.join(storageRoot, SLUG, "camera.html"), "utf8")).toContain(embPng2);
  });

  test("mixed design coexistence: screenshot commits while HTML refresh is running AND HTML installs without clobbering screenshot; HTML running does not block screenshot start", async () => {
    const c1 = await pushUpstream({ "src/home/HomeView.tsx": "export const HomeView = () => 'v2';\n" });
    const mock = createStrictMockPaseo();

    // Step 1: HTML refresh starts first.
    const r1 = await syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(r1.refreshingArtboardIds).toEqual(["home"]);
    expect(r1.recapturingArtboardIds).toEqual([]);

    // Step 2: Camera also changes while HTML is still running -> second click starts standalone screenshot recapture without disturbing HTML!
    const c2 = await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    const r2 = await syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(r2.error).toBeNull();
    expect(r2.refreshingArtboardIds).toEqual(["home"]);
    expect(r2.recapturingArtboardIds).toEqual(["camera"]);
    expect(r2.recaptureAgentId).toBeTruthy();

    // Step 3: Screenshot commits FIRST!
    const state = (await store.readCanvasFileStrict(storageRoot)).livingState?.[SLUG]!;
    const newCam = pngOf(1170, 2532, 42);
    await writeFile(path.join(state.recapture!.stagingDir!, "assets/camera.png"), newCam);
    const committed = await commitLivingRecapture({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      agentId: r2.recaptureAgentId!,
      artboardIds: ["camera"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(committed.committedArtboardIds).toEqual(["camera"]);
    expect(committed.targetCommit).toBe(c2);

    // Step 4: Now HTML refresh finishes for c1 and installs cleanly, preserving the newly committed camera screenshot & baseline!
    await writeFile(path.join(state.candidateDir!, "home.html"), page("Home v2"));
    await writeFile(
      path.join(state.candidateDir!, CANDIDATE_READY_MARKER),
      JSON.stringify({ targetCommit: c1, runId: state.runId, selectedArtboardIds: ["home"], completedAt: Date.now() }),
    );
    mock.agents.get(state.backgroundAgentId!)!.status = "closed";
    await checkLivingDesigns({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    const applied = await installLivingCandidate({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      expectedRunId: state.runId,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(applied.status).toBe("applied");
    expect(await readFile(path.join(storageRoot, SLUG, "home.html"), "utf8")).toContain("Home v2");
    expect(await readFile(path.join(storageRoot, SLUG, "assets/camera.png"))).toEqual(newCam);
    const finalMan = (await store.readManifest(storageRoot, SLUG)).manifest!;
    expect(finalMan.livingScopes?.artboards.home?.reflectedCommit).toBe(c1);
    expect(finalMan.livingScopes?.artboards.camera?.reflectedCommit).toBe(c2);
  });

  test("different screenshot artboard set conflict, waiting_permission, transient refresh unknown, and explicit livingModelRoute enforcement", async () => {
    await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    const mock = createStrictMockPaseo();

    // 1. Explicit livingModelRoute = smart-router/general works; smart-router/design fails closed.
    await expect(
      syncLivingDesign({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: WORKSPACE,
        slug: SLUG,
        config: parseDesignCanvasConfig({ livingModelRoute: "smart-router/design" }),
        paseo: mock.paseo,
        paseoHome,
      }),
    ).resolves.toMatchObject({ error: expect.stringMatching(/design|opus|not allowed/i) });
    expect(mock.createRequests).toHaveLength(0);

    const started = await syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: parseDesignCanvasConfig({ livingModelRoute: "smart-router/general" }),
      paseo: mock.paseo,
      paseoHome,
    });
    expect(started.error).toBeNull();
    expect((mock.createRequests[0]!.config as { provider?: string }).provider).toBe("smart-router/general");
    expect(started.report.recapture?.resolvedModel).toBe("antigravity/gemini-4-neon");

    // 2. waiting_permission stays active and prevents duplicate spawns.
    mock.agents.get("agent-1")!.status = "idle";
    mock.agents.get("agent-1")!.attentionReason = "permission";
    const permImpact = await analyzeLivingImpact({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
      now: () => Date.now() + 30_000,
    });
    expect(permImpact.recapture).toMatchObject({ active: true, state: "waiting_permission" });

    // 3. Transient lookup failure stays state: "unknown", active: true (never duplicates).
    const origRef = mock.paseo.agents.ref;
    mock.paseo.agents.ref = ((id: string) => ({
      ...origRef(id),
      refresh: async () => {
        throw new Error("ECONNRESET temporary daemon socket drop");
      },
    })) as typeof origRef;
    const unknownImpact = await analyzeLivingImpact({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(unknownImpact.recapture).toMatchObject({ active: true, state: "unknown" });
    mock.paseo.agents.ref = origRef;

    // 4. Upstream now also changes gallery -> clicking Sync does NOT drop gallery or spawn a second agent.
    mock.agents.get("agent-1")!.attentionReason = null;
    mock.agents.get("agent-1")!.status = "running";
    await pushUpstream({ "src/gallery/GalleryView.tsx": "export const GalleryView = () => 'v2';\n" });
    const conflict = await syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(conflict.error).toMatch(/already running for different artboards or a different commit/i);
    expect(mock.createRequests).toHaveLength(1);
  });

  test("mixed UI state preserves recapture jump link and scopes Ignore to non-recapturing artboards", async () => {
    const alignedCalls: Array<{ slug: string; options: { targetCommit: string; artboardIds?: string[] } }> = [];
    const mixedReport = {
      slug: SLUG,
      designId: "d-recap01",
      livingConfigHash: "1".repeat(64),
      liveDigest: "2".repeat(64),
      hasLiving: true,
      livingEnabled: true,
      status: "stale" as const,
      sourceBranch: "main",
      targetSource: "origin" as const,
      reflectedCommit: "a".repeat(40),
      targetCommit: "b".repeat(40),
      originFetched: true,
      checkedAt: 1,
      staleArtboardCount: 2,
      totalArtboardCount: 2,
      openCommentCount: 0,
      hasSyncConflict: false,
      authState: { authorized: true, source: "local_confirm" as const, reason: null },
      sharedWatchPaths: [],
      ignorePaths: [],
      artboards: [
        {
          artboardId: "home",
          title: "Home",
          file: "home.html",
          kind: "html" as const,
          kindSource: "explicit" as const,
          kindReason: "",
          status: "stale" as const,
          reflectedCommit: "a".repeat(40),
          targetCommit: "b".repeat(40),
          watchPaths: ["src/home"],
          sharedWatchPaths: [],
          uiChangedPaths: ["src/home/HomeView.tsx"],
          sharedChangedPaths: [],
          filteredPaths: [],
          dirtyPaths: [],
          openComments: 0,
          reason: null,
        },
        {
          artboardId: "camera",
          title: "Camera",
          file: "camera.html",
          kind: "screenshot" as const,
          kindSource: "explicit" as const,
          kindReason: "",
          status: "stale" as const,
          reflectedCommit: "a".repeat(40),
          targetCommit: "b".repeat(40),
          watchPaths: ["src/camera"],
          sharedWatchPaths: [],
          uiChangedPaths: ["src/camera/CameraView.tsx"],
          sharedChangedPaths: [],
          filteredPaths: [],
          dirtyPaths: [],
          openComments: 0,
          reason: null,
        },
      ],
      pendingRefresh: {
        status: "failed" as const,
        runId: null,
        targetCommit: "b".repeat(40),
        selectedArtboardIds: ["home"],
        candidateReady: false,
        applyWhenReady: true,
        resolvedModel: "antigravity/gemini-helium",
        lastError: "HTML refresh failed",
        deadlineAt: null,
      },
      recapture: {
        agentId: "agt_recap_live",
        targetCommit: "b".repeat(40),
        artboardIds: ["camera"],
        sentAt: 1,
        active: true,
        state: "running" as const,
        resolvedModel: "antigravity/gemini-helium",
        error: null,
        isolated: true,
      },
      error: null,
    };

    const controller = new LivingController({
      api: () => ({
        getLivingImpact: async () => mixedReport,
        markLivingAligned: async (slug, options) => {
          alignedCalls.push({ slug, options });
          return {};
        },
      }),
      flushEdits: async () => {},
      isEditing: () => false,
      onDesignChanged: () => {},
      onLivingChanged: () => {},
      notify: () => {},
      pollMs: 60_000,
    });
    controller.setSlug(SLUG);
    await new Promise((r) => setTimeout(r, 25));

    const bar = livingBar(controller.getState());
    expect(bar).toMatchObject({
      kind: "failed",
      count: 1,
      agentId: "agt_recap_live",
      ignoreArtboardIds: ["home"],
    });
    await controller.ignore();
    expect(alignedCalls).toEqual([{ slug: SLUG, options: { targetCommit: "b".repeat(40), artboardIds: ["home"] } }]);
    controller.destroy();
  });
});

describe("Independent review hardening regressions (Findings #1-#11)", () => {
  async function authorizeLocalDesign(): Promise<void> {
    const manifest = (await store.readManifest(storageRoot, SLUG)).manifest!;
    await store.recordLivingAuth(storageRoot, SLUG, {
      authorized: true,
      designId: manifest.designId ?? null,
      livingConfigHash: store.computeLivingConfigHash(manifest.living!, manifest.livingScopes),
      authorizedAt: Date.now(),
      source: "local_confirm",
    });
  }

  test("Finding #1: blocks Opus drift before send(), null-model switch history in runtime, and pre-swap Opus drift on HTML & screenshot install", async () => {
    const c2 = await pushUpstream({
      "src/home/HomeView.tsx": "export const HomeView = () => 'v2';\n",
      "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n",
    });
    await git(repoDir, "fetch", "origin", "main");

    // 1A: Model mutates to Opus BETWEEN initial verify and send() (e.g. during onAgentVerified persistence) -> 0 sends!
    let refreshCalls = 0;
    const preSendMock = createStrictMockPaseo({
      onRefresh: async (id, rec) => {
        if (!rec) return null;
        if (id.startsWith("agent-")) {
          refreshCalls += 1;
          if (refreshCalls >= 2) {
            rec.provider = "claude";
            rec.model = "claude-opus-5-6";
          }
        }
        return { agent: { ...rec } };
      },
    });
    const preSendRes = await syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: preSendMock.paseo,
      paseoHome,
    });
    expect(preSendRes.error).toMatch(/policy violation|opus/i);
    const createdPreSend = preSendMock.agents.get("agent-1");
    expect(createdPreSend?.sentMessages).toHaveLength(0);
    expect(preSendMock.archivedIds).toContain("agent-1");

    // 1B: model: null + Opus switch provenance in runtime AND pre-swap Opus drift on HTML candidate_ready!
    await authorizeLocalDesign();
    const mock = createStrictMockPaseo();
    const startedHtml = await startLivingRefresh({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      artboardIds: ["home"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(startedHtml.status).toBe("running");
    const htmlState = (await store.readCanvasFileStrict(storageRoot)).livingState![SLUG]!;
    const htmlAgent = mock.agents.get(htmlState.backgroundAgentId!)!;
    await put(htmlState.candidateDir!, "home.html", page("Home v2"));
    await put(
      htmlState.candidateDir!,
      CANDIDATE_READY_MARKER,
      JSON.stringify({ targetCommit: c2, runId: htmlState.runId, selectedArtboardIds: ["home"], completedAt: Date.now() }),
    );
    htmlAgent.status = "idle";
    const parked = await checkLivingDesigns({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(parked.items[0]?.status).toBe("candidate_ready");

    // Mutate HTML worker to Opus AFTER parking candidate_ready -> installLivingCandidate MUST refuse!
    htmlAgent.provider = "claude";
    htmlAgent.model = "claude-opus-5-6";
    const blockedInstall = await installLivingCandidate({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      expectedRunId: htmlState.runId,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(blockedInstall.status).toBe("failed");
    expect(blockedInstall.appliedCommit).toBeNull();
    expect(blockedInstall.reason).toMatch(/policy violation|opus/i);
    expect(await readFile(path.join(storageRoot, SLUG, "home.html"), "utf8")).toContain("Home v1");

    // 1C: Null current model + Opus in smart-router.route.switches MUST fail runtime check AND screenshot commit!
    const recMock = createStrictMockPaseo();
    const recRes = await startLivingRecapture({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      artboardIds: ["camera"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: recMock.paseo,
      paseoHome,
    });
    expect((await listKeptVersions(storageRoot, SLUG)).length).toBeGreaterThan(0);
    const recState = (await store.readCanvasFileStrict(storageRoot)).livingState![SLUG]!.recapture!;
    await put(recState.stagingDir!, "assets/camera.png", pngOf(1280, 720, 77));
    const recAgent = recMock.agents.get(recRes.agentId)!;
    recAgent.model = null;
    recAgent.metadata = {
      "smart-router.route": {
        routeId: "mechanical",
        provider: "antigravity",
        model: "gemini-helium",
        switches: [
          {
            at: Date.now(),
            fromProvider: "antigravity",
            fromModel: "gemini-helium",
            toProvider: "claude",
            toModel: "claude-opus-5-6",
            reason: "fallback",
          },
        ],
      },
    };
    await expect(
      commitLivingRecapture({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: WORKSPACE,
        agentId: recRes.agentId,
        artboardIds: ["camera"],
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo: recMock.paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/policy violation|opus|switched/i);
    expect(await readFile(path.join(storageRoot, SLUG, "assets/camera.png"))).toEqual(pngOf(1170, 2532, 1));
  });

  test("Finding #2: ambiguous send() timeout preserves reservation + stagingDir, prevents duplicate spawn, shows active on reopen, and binds tools pre-ACK", async () => {
    await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    await git(repoDir, "fetch", "origin", "main");
    await authorizeLocalDesign();

    let failLookup = true;
    const mock = createStrictMockPaseo({
      onSend: async (agent, text, opts) => {
        // Host actually accepted the message, but transport timed out and lookup/archive transiently fail.
        agent.sentMessages.push({ text, messageId: opts?.messageId });
        agent.status = "running";
        throw new Error("ACK timeout");
      },
      onRefresh: async (_id, rec) => {
        if (!rec) return null;
        if (failLookup && rec.sentMessages.length > 0) throw new Error("Daemon temporarily unreachable");
        return { agent: { ...rec } };
      },
      onArchive: async () => {
        if (failLookup) throw new Error("Archive unreachable");
      },
    });

    await expect(
      startLivingRecapture({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: WORKSPACE,
        slug: SLUG,
        artboardIds: ["camera"],
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo: mock.paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/ACK timeout/i);

    // Reservation + stagingDir MUST still be persisted in phase "sending"!
    const canvasAfterTimeout = await store.readCanvasFileStrict(storageRoot);
    const resv = canvasAfterTimeout.livingState?.[SLUG]?.recaptureReservation;
    expect(resv).toBeTruthy();
    expect(resv?.phase).toBe("sending");
    expect(resv?.agentId).toBe("agent-1");
    expect(resv?.stagingDir).toBeTruthy();

    // Reopening canvas while in "sending" MUST surface active recapture, NOT null!
    const reopened = await analyzeLivingImpact({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(reopened.recapture?.agentId).toBe("agent-1");
    expect(reopened.recapture?.active).toBe(true);
    expect(reopened.recapture?.isolated).toBe(true);

    // Pre-ACK tool binding MUST recognize the "sending" reservation immediately!
    const bound = await findBoundRecaptureForAgent({
      storageRoot,
      agentId: "agent-1",
      workspaceId: WORKSPACE,
    });
    expect(bound?.slug).toBe(SLUG);
    expect(bound?.fromReservation).toBe(true);

    // Retrying while host is still unreachable MUST NOT spawn agent-2!
    await expect(
      startLivingRecapture({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: WORKSPACE,
        slug: SLUG,
        artboardIds: ["camera"],
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo: mock.paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/dispatch is still unconfirmed|already being dispatched/i);
    expect(mock.createRequests).toHaveLength(1);

    // Once host recovers, retry OR checkLivingDesigns promotes the same agent-1 without spawning agent-2, and commit succeeds!
    failLookup = false;
    const resumed = await startLivingRecapture({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      artboardIds: ["camera"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(resumed.reused).toBe(true);
    expect(resumed.agentId).toBe("agent-1");
    expect(mock.createRequests).toHaveLength(1);

    await put(resv!.stagingDir!, "assets/camera.png", pngOf(1280, 720, 88));
    const committed = await commitLivingRecapture({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      agentId: "agent-1",
      artboardIds: ["camera"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(committed.committedArtboardIds).toEqual(["camera"]);
  });

  test("Finding #3: concurrent checkLivingDesigns while HTML agent is idle pre-send does NOT fail or delete candidateDir", async () => {
    const c2 = await pushUpstream({ "src/home/HomeView.tsx": "export const HomeView = () => 'v2';\n" });
    await git(repoDir, "fetch", "origin", "main");
    await authorizeLocalDesign();

    let midPollStatus: string | undefined;
    const mock = createStrictMockPaseo({
      onSend: async (agent, text, opts) => {
        // Right before send() transitions the agent to running, another client polls checkLivingDesigns!
        expect(agent.status).toBe("idle");
        const poll = await checkLivingDesigns({
          storageRoot,
          workspaceRoot: repoDir,
          workspaceId: WORKSPACE,
          slug: SLUG,
          config: DEFAULT_DESIGN_CANVAS_CONFIG,
          paseo: mock.paseo,
          paseoHome,
        });
        midPollStatus = poll.items[0]?.status;
        agent.sentMessages.push({ text, messageId: opts?.messageId });
        agent.status = "running";
      },
    });

    const started = await startLivingRefresh({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      artboardIds: ["home"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(midPollStatus).toBe("running");
    expect(started.status).toBe("running");

    const state = (await store.readCanvasFileStrict(storageRoot)).livingState![SLUG]!;
    expect(state.dispatchPhase).toBe("sent");
    expect(state.candidateDir).toBeTruthy();

    // Candidate directory is still intact; worker writes result and finishes cleanly!
    await put(state.candidateDir!, "home.html", page("Home v2"));
    await put(
      state.candidateDir!,
      CANDIDATE_READY_MARKER,
      JSON.stringify({ targetCommit: c2, runId: state.runId, selectedArtboardIds: ["home"], completedAt: Date.now() }),
    );
    mock.agents.get(state.backgroundAgentId!)!.status = "idle";
    const settled = await checkLivingDesigns({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(settled.items[0]?.status).toBe("candidate_ready");
  });

  test("Finding #4: legacy design without designId replaced mid-sync aborts cleanly with 0 spawns and no authorization", async () => {
    await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });

    // Remove designId and revoke local auth so sync must bind clicked legacy identity.
    const rawManifest = JSON.parse(await readFile(path.join(storageRoot, SLUG, MANIFEST_FILE), "utf8"));
    delete rawManifest.designId;
    await writeFile(path.join(storageRoot, SLUG, MANIFEST_FILE), `${JSON.stringify(rawManifest, null, 2)}\n`, "utf8");
    await store.recordLivingAuth(storageRoot, SLUG, {
      authorized: false,
      designId: null,
      livingConfigHash: "0".repeat(64),
      authorizedAt: Date.now(),
      source: "remote_pull",
    });

    const mock = createStrictMockPaseo();
    const baseRunner = {
      run: async (cmd: string, args: string[]) => {
        const res = await execFileAsync(cmd, args);
        // Simulate remote replacement landing right after git fetch during syncLivingDesign!
        if (cmd === "git" && args.includes("fetch")) {
          const replaced = { ...rawManifest, designId: "d-replaced1", title: "Replaced Remote Design" };
          await writeFile(path.join(storageRoot, SLUG, MANIFEST_FILE), `${JSON.stringify(replaced, null, 2)}\n`, "utf8");
        }
        return { exitCode: 0, stdout: res.stdout, stderr: res.stderr };
      },
    };

    const res = await syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
      runner: baseRunner,
    });
    expect(res.error).toMatch(/replaced while syncing|identity changed/i);
    expect(mock.createRequests).toHaveLength(0);
    const canvas = await store.readCanvasFileStrict(storageRoot);
    expect(canvas.livingAuth?.[SLUG]?.authorized).toBe(false);
  });

  test("Finding #5: legacy pre-isolation left-chat recapture never deduplicates or jumps, and old-host payload always fails closed", async () => {
    const c2 = await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    await git(repoDir, "fetch", "origin", "main");

    // Seed legacy recapture record pointing at left-opus-chat WITHOUT isolated: true.
    const mock = createStrictMockPaseo();
    mock.leftChat.status = "running";
    await store.updateCanvasMetadata(storageRoot, (cur) => ({
      ...cur,
      livingState: {
        ...(cur.livingState ?? {}),
        [SLUG]: {
          status: "stale",
          designId: "d-recap01",
          targetCommit: c2,
          recapture: {
            agentId: mock.leftChat.id,
            targetCommit: c2,
            artboardIds: ["camera"],
            sentAt: Date.now(),
          },
          updatedAt: Date.now(),
        },
      },
    }));

    const impact = await analyzeLivingImpact({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(impact.recapture).toBeNull();

    // Sync MUST spawn a new isolated non-Opus session instead of reusing left-opus-chat!
    const synced = await syncLivingDesign({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(synced.recaptureAgentId).toBe("agent-1");
    expect(mock.leftChat.sentMessages).toHaveLength(0);

    // Client controller against an older host returning legacy recaptureArtboardIds + legacy recapture MUST fail closed!
    const notices: Array<{ kind: string; error?: string }> = [];
    const legacyReport = {
      ...impact,
      recapture: {
        agentId: "left-opus-chat",
        targetCommit: c2,
        artboardIds: ["camera"],
        sentAt: 1,
        active: false,
        state: "stopped" as const,
      },
    };
    const controller = new LivingController({
      api: () => ({
        getLivingImpact: async () => legacyReport,
        syncLivingDesign: async () => ({
          slug: SLUG,
          targetCommit: c2,
          refreshStarted: false,
          refreshArtboardIds: [],
          recaptureArtboardIds: ["camera"],
          recaptureSession: null,
          error: null,
          report: legacyReport,
        }),
      }),
      flushEdits: async () => {},
      isEditing: () => false,
      onDesignChanged: () => {},
      onLivingChanged: () => {},
      notify: (notice) => notices.push(notice),
      pollMs: 60_000,
    });
    controller.setSlug(SLUG);
    await new Promise((r) => setTimeout(r, 25));
    // Legacy non-isolated recapture must NEVER surface a jump to left-opus-chat!
    const barBefore = livingBar(controller.getState());
    expect(barBefore?.kind).toBe("stale");
    await controller.sync();
    expect(notices.some((n) => n.kind === "error" && /host plugin update required/i.test(n.error ?? ""))).toBe(true);
    controller.destroy();
  });

  test("Finding #6: rejects heavy-only native hosts in auto & explicit routes, and skips Smart Router routes marked 未配置候选", async () => {
    const heavyOnlyMock = createStrictMockPaseo({
      providers: [
        {
          provider: "codex",
          enabled: true,
          models: [{ id: "gpt-6-codex-max", label: "GPT 6 Codex Max", isDefault: true }],
        },
        {
          provider: "antigravity",
          enabled: true,
          models: [{ id: "gemini-4-pro", label: "Gemini 4 Pro", isDefault: true }],
        },
      ],
    });
    const catalog = await listAllowedLivingModels(heavyOnlyMock.paseo);
    expect(catalog.options).toEqual([]);
    await expect(resolveLivingModelConfig(heavyOnlyMock.paseo, DEFAULT_DESIGN_CANVAS_CONFIG)).rejects.toThrow(
      /no compliant lightweight non-opus model/i,
    );
    await expect(
      resolveLivingModelConfig(heavyOnlyMock.paseo, {
        ...DEFAULT_DESIGN_CANVAS_CONFIG,
        livingModelRoute: "codex/gpt-6-codex-max",
      }),
    ).rejects.toThrow(/not a lightweight model/i);

    const unconfiguredMechMock = createStrictMockPaseo({
      providers: [
        {
          provider: "smart-router",
          enabled: true,
          models: [
            { id: "mechanical", label: "Mechanical · 未配置候选", description: "No healthy candidates" },
            { id: "general", label: "General · GPT 6 Mini", description: "codex/gpt-6-mini" },
          ],
        },
      ],
    });
    const resolved = await resolveLivingModelConfig(unconfiguredMechMock.paseo, DEFAULT_DESIGN_CANVAS_CONFIG);
    expect(resolved.provider).toBe("smart-router/general");
    expect(resolved.isRoute).toBe(true);
  });

  test("Finding #7: rejects 0-byte/truncated PNGs and disambiguates embedded screenshot + small decorative icon PNG", async () => {
    await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    await git(repoDir, "fetch", "origin", "main");
    await authorizeLocalDesign();

    // 7A: 0-byte & truncated PNG rejected!
    const mock = createStrictMockPaseo();
    const rec = await startLivingRecapture({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      artboardIds: ["camera"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    const stagingDir = (await store.readCanvasFileStrict(storageRoot)).livingState![SLUG]!.recapture!.stagingDir!;
    await put(stagingDir, "assets/camera.png", Buffer.alloc(0));
    await expect(
      commitLivingRecapture({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: WORKSPACE,
        agentId: rec.agentId,
        artboardIds: ["camera"],
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo: mock.paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/empty|invalid/i);

    // Truncated header-only PNG (no IDAT/IEND)
    const truncated = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(truncated, 0);
    truncated.writeUInt32BE(13, 8);
    truncated.write("IHDR", 12, "ascii");
    truncated.writeUInt32BE(1280, 16);
    truncated.writeUInt32BE(720, 20);
    await put(stagingDir, "assets/camera.png", truncated);
    await expect(
      commitLivingRecapture({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: WORKSPACE,
        agentId: rec.agentId,
        artboardIds: ["camera"],
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo: mock.paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/invalid or truncated/i);

    // 7B: Embedded data-URI screenshot with a decorative 24x24 assets/like.png!
    const icon24 = pngOf(24, 24, 9);
    const embV1 = pngOf(420, 880, 11).toString("base64");
    const embV2 = pngOf(420, 880, 22).toString("base64");
    await put(path.join(storageRoot, SLUG), "assets/like.png", icon24);
    await put(
      path.join(storageRoot, SLUG),
      "camera.html",
      `<!doctype html><html><body><div class="shot"><img src="data:image/png;base64,${embV1}" width="420" height="880" /></div><div class="overlay" data-dc-id="ov-1"><img src="assets/like.png" width="24" height="24" /><span>Keep overlay</span></div></body></html>`,
    );
    // Mark previous agent closed so we start a fresh embedded run cleanly.
    mock.agents.get(rec.agentId)!.status = "closed";
    const embRec = await startLivingRecapture({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      artboardIds: ["camera"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    const embAgent = mock.agents.get(embRec.agentId)!;
    // Prompt MUST target camera.html and NOT decorative assets/like.png!
    expect(embAgent.sentMessages[0]?.text).toContain("camera.html");
    expect(embAgent.sentMessages[0]?.text).not.toContain("assets/like.png");

    const embStaging = (await store.readCanvasFileStrict(storageRoot)).livingState![SLUG]!.recapture!.stagingDir!;
    // Mutating overlay text/data-dc-id while changing embedded image MUST be rejected!
    await put(
      embStaging,
      "camera.html",
      `<!doctype html><html><body><div class="shot"><img src="data:image/png;base64,${embV2}" width="420" height="880" /></div><div class="overlay" data-dc-id="ov-1"><img src="assets/like.png" width="24" height="24" /><span>Tampered overlay</span></div></body></html>`,
    );
    await expect(
      commitLivingRecapture({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: WORKSPACE,
        agentId: embRec.agentId,
        artboardIds: ["camera"],
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo: mock.paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/altered non-image HTML|overlays/i);

    // Replacing ONLY the embedded data:image payload with a valid PNG commits cleanly!
    await put(
      embStaging,
      "camera.html",
      `<!doctype html><html><body><div class="shot"><img src="data:image/png;base64,${embV2}" width="420" height="880" /></div><div class="overlay" data-dc-id="ov-1"><img src="assets/like.png" width="24" height="24" /><span>Keep overlay</span></div></body></html>`,
    );
    const committed = await commitLivingRecapture({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      agentId: embRec.agentId,
      artboardIds: ["camera"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(committed.committedArtboardIds).toEqual(["camera"]);
    expect(await readFile(path.join(storageRoot, SLUG, "camera.html"), "utf8")).toContain(embV2);
  });

  test("Finding #8: shared raster image refuses partial commit, and unchangedArtboards refuses when local image changed", async () => {
    await pushUpstream({
      "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n",
      "src/gallery/GalleryView.tsx": "export const GalleryView = () => 'v2';\n",
    });
    await git(repoDir, "fetch", "origin", "main");
    await authorizeLocalDesign();

    // Make camera and gallery share assets/shared.png!
    await put(path.join(storageRoot, SLUG), "assets/shared.png", pngOf(1280, 720, 10));
    await put(path.join(storageRoot, SLUG), "camera.html", page(`<img src="assets/shared.png" width="1280" height="720" />`));
    await put(path.join(storageRoot, SLUG), "gallery.html", page(`<img src="assets/shared.png" width="1280" height="720" />`));

    const mock = createStrictMockPaseo();
    const rec = await startLivingRecapture({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      artboardIds: ["camera", "gallery"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    const stagingDir = (await store.readCanvasFileStrict(storageRoot)).livingState![SLUG]!.recapture!.stagingDir!;
    await put(stagingDir, "assets/shared.png", pngOf(1280, 720, 20));

    // Partial commit of ["camera"] alone while gallery shares assets/shared.png MUST refuse!
    await expect(
      commitLivingRecapture({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: WORKSPACE,
        agentId: rec.agentId,
        artboardIds: ["camera"],
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo: mock.paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/shared with unselected artboard/i);

    // Local edit to live image + unchangedArtboards attestation MUST refuse!
    await put(path.join(storageRoot, SLUG), "assets/shared.png", pngOf(1280, 720, 99));
    await expect(
      commitLivingRecapture({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: WORKSPACE,
        agentId: rec.agentId,
        artboardIds: ["camera", "gallery"],
        unchangedArtboards: { camera: "unchanged", gallery: "unchanged" },
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo: mock.paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/modified locally during recapture/i);
  });

  test("Finding #9: commitLivingRecapture refuses orphaned force-pushed commit, archiving workspace, and live disabled setting", async () => {
    await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    await git(repoDir, "fetch", "origin", "main");
    await authorizeLocalDesign();

    const mock = createStrictMockPaseo();
    const rec = await startLivingRecapture({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      artboardIds: ["camera"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    const stagingDir = (await store.readCanvasFileStrict(storageRoot)).livingState![SLUG]!.recapture!.stagingDir!;
    await put(stagingDir, "assets/camera.png", pngOf(1280, 720, 55));

    // 9A: Live setting disabled -> refused!
    await expect(
      commitLivingRecapture({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: WORKSPACE,
        agentId: rec.agentId,
        artboardIds: ["camera"],
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        getReadyConfig: async () => ({ ...DEFAULT_DESIGN_CANVAS_CONFIG, livingCatchupEnabled: false }),
        paseo: mock.paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/disabled/i);

    // 9B: Workspace archiving -> refused!
    mock.setWorkspaceArchiving(true);
    await expect(
      commitLivingRecapture({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: WORKSPACE,
        agentId: rec.agentId,
        artboardIds: ["camera"],
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo: mock.paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/archived or being archived/i);
    mock.setWorkspaceArchiving(false);

    // 9C: Upstream force-push rewriting origin/main so targetCommit is orphaned -> refused!
    await put(upstreamDir, "src/camera/CameraView.tsx", "export const CameraView = () => 'v2-rewritten';\n");
    await git(upstreamDir, "add", ".");
    await git(upstreamDir, "commit", "--amend", "-m", "rewritten commit");
    await git(upstreamDir, "push", "--force", "origin", "main");
    await git(repoDir, "fetch", "origin", "main");

    await expect(
      commitLivingRecapture({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: WORKSPACE,
        agentId: rec.agentId,
        artboardIds: ["camera"],
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo: mock.paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/no longer on|rewritten/i);
  });

  test("Finding #10: agent.open.before blocks recapture startup when provider disables tools or design_commit_recapture", async () => {
    await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    await git(repoDir, "fetch", "origin", "main");
    await authorizeLocalDesign();

    // Exercise the actual plugin hook `agent.open.before` with capabilities.tools === false!
    const hooks = new Map<string, (...args: any[]) => any>();
    const dispose = designCanvasPlugin({
      registerSettings: () => ({
        subscribe: () => () => {},
        read: async () => ({ status: "ready", values: DEFAULT_DESIGN_CANVAS_CONFIG }),
      }),
      handle: () => {},
      addHook: (name: string, fn: any) => {
        hooks.set(name, fn);
        return () => {};
      },
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    } as never);
    const openBefore = hooks.get("agent.open.before");
    expect(openBefore).toBeTypeOf("function");

    await expect(
      openBefore!({
        request: {
          purpose: "interactive",
          background: true,
          agentId: "agent-hook-1",
          workspaceId: WORKSPACE,
          provider: "antigravity",
          labels: { "design-canvas/living-recapture": "true" },
          capabilities: { tools: false, disabledTools: [] },
          tools: [],
        },
      }),
    ).rejects.toThrow(/design_commit_recapture|does not support plugin tools/i);
    if (typeof dispose === "function") dispose();

    // And startLivingRecapture MUST fail closed BEFORE send() when capabilities disallow tools!
    const mock = createStrictMockPaseo({
      resolveCreate: (_req, id) => {
        recordRecaptureOpenCapability(id, {
          canCommit: false,
          reason: 'Selected provider disabled required tool "design_commit_recapture".',
        });
        return {};
      },
    });
    await expect(
      startLivingRecapture({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: WORKSPACE,
        slug: SLUG,
        artboardIds: ["camera"],
        config: DEFAULT_DESIGN_CANVAS_CONFIG,
        paseo: mock.paseo,
        paseoHome,
      }),
    ).rejects.toThrow(/design_commit_recapture/i);
    expect(mock.agents.get("agent-1")?.sentMessages).toHaveLength(0);
    expect(mock.archivedIds).toContain("agent-1");
  });

  test("Finding #11: mixed design partial Ignore Undo succeeds after screenshot commits without clobbering screenshot", async () => {
    const c2 = await pushUpstream({
      "src/home/HomeView.tsx": "export const HomeView = () => 'v2';\n",
      "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n",
      "src/gallery/GalleryView.tsx": "export const GalleryView = () => 'v2';\n",
    });
    await git(repoDir, "fetch", "origin", "main");
    await authorizeLocalDesign();

    const mock = createStrictMockPaseo();
    const rec = await startLivingRecapture({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      artboardIds: ["camera", "gallery"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    const stagingDir = (await store.readCanvasFileStrict(storageRoot)).livingState![SLUG]!.recapture!.stagingDir!;

    // 1. User ignores ONLY the failed HTML artboard ("home") while screenshots are recapturing.
    const aligned = await markLivingAligned({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      artboardIds: ["home"],
      targetCommit: c2,
      paseoHome,
    });
    expect(aligned.undoSnapshot.scopedArtboardIds).toEqual(["home"]);

    // 2. Both screenshots commit at c2 (advancing design-level living.reflectedCommit to c2!).
    const newCamPng = pngOf(1280, 720, 42);
    const newGalPng = pngOf(1280, 720, 43);
    await put(stagingDir, "assets/camera.png", newCamPng);
    await put(stagingDir, "assets/gallery.png", newGalPng);
    const committed = await commitLivingRecapture({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      agentId: rec.agentId,
      artboardIds: ["camera", "gallery"],
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(committed.committedArtboardIds).toEqual(["camera", "gallery"]);
    const afterCommitManifest = (await store.readManifest(storageRoot, SLUG)).manifest!;
    expect(afterCommitManifest.living?.reflectedCommit).toBe(c2);

    // 3. User clicks Undo Ignore for "home" -> SUCCEEDS, reverting ONLY "home" back to initialCommit while keeping camera & gallery at c2!
    const restored = await restoreLivingBaselines({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      snapshot: aligned.undoSnapshot,
    });
    expect(restored.restored).toBe(true);
    expect(await readFile(path.join(storageRoot, SLUG, "assets/camera.png"))).toEqual(newCamPng);
    const impactAfterUndo = await analyzeLivingImpact({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    });
    expect(impactAfterUndo.artboards.find((b) => b.artboardId === "home")?.status).toBe("stale");
    expect(impactAfterUndo.artboards.find((b) => b.artboardId === "camera")?.status).toBe("fresh");
    expect(impactAfterUndo.artboards.find((b) => b.artboardId === "gallery")?.status).toBe("fresh");

    // 4. Genuine local edit to home.html STILL blocks partial Undo!
    const alignedAgain = await markLivingAligned({
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      artboardIds: ["home"],
      targetCommit: c2,
      paseoHome,
    });
    await put(path.join(storageRoot, SLUG), "home.html", page("User edited home"));
    await expect(
      restoreLivingBaselines({
        storageRoot,
        workspaceRoot: repoDir,
        workspaceId: WORKSPACE,
        slug: SLUG,
        snapshot: alignedAgain.undoSnapshot,
      }),
    ).rejects.toThrow(/changed after marking aligned/i);
  });
});
