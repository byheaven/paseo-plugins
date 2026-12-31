import { beforeEach } from "bun:test";
import path from "node:path";
import { deflateSync } from "node:zlib";
import type { LivingController } from "../client/living";
import { MANIFEST_FILE, manifestSchema } from "../shared/design";
import * as store from "../server/store";
import type { PaseoApi } from "../server/workspace";
import { put, useLivingGitFixture, type LivingGitFixture } from "./living-sync-git-fixture";

export const SLUG = "app";
export const WORKSPACE = "ws-1";

export function openLivingReport(controller: LivingController): Promise<void> {
  const loaded = new Promise<void>((resolve) => {
    const unsubscribe = controller.subscribe(() => {
      if (!controller.getState().report) return;
      unsubscribe();
      resolve();
    });
  });
  controller.setSlug(SLUG);
  return loaded;
}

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

export const page = (body: string): string => `<!doctype html><html><head></head><body><main>${body}</main></body></html>`;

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

export function pngOf(width: number, height: number, tag = 0): Buffer {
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

function createStrictMockPaseo(repoDir: string, options?: {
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

export function useLivingRecaptureFixture() {
  const repos = useLivingGitFixture("dc-recapture-iso-", {
    "src/home/HomeView.tsx": "export const HomeView = () => 'v1';\n",
    "src/camera/CameraView.tsx": "export const CameraView = () => 'v1';\n",
    "src/gallery/GalleryView.tsx": "export const GalleryView = () => 'v1';\n",
  });
  let fixture: Awaited<ReturnType<typeof setUpLivingRecapture>>;
  beforeEach(async () => {
    fixture = await setUpLivingRecapture(repos());
  });
  return () => fixture;
}

async function setUpLivingRecapture(repos: LivingGitFixture) {
  const { repoDir, storageRoot, initialCommit } = repos;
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

  return { ...repos, createStrictMockPaseo: createStrictMockPaseo.bind(null, repoDir) };
}
