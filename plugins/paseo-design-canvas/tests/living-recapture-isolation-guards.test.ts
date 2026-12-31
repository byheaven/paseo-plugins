import { describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import designCanvasPlugin from "../index.server";
import { MANIFEST_FILE } from "../shared/design";
import { DEFAULT_DESIGN_CANVAS_CONFIG } from "../shared/settings";
import { defaultCommandRunner } from "../server/github-guard";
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
import { syncLivingDesign } from "../server/living-sync";
import { listKeptVersions } from "../server/history";
import * as store from "../server/store";
import { LivingController, livingBar } from "../client/living";
import { git, put } from "./living-sync-git-fixture";
import {
  SLUG,
  WORKSPACE,
  openLivingReport,
  page,
  pngOf,
  useLivingRecaptureFixture,
} from "./living-recapture-isolation-fixture";

const fixture = useLivingRecaptureFixture();

describe("Independent review hardening regressions (Findings #1-#11)", () => {
  async function authorizeLocalDesign(): Promise<void> {
    const { storageRoot } = fixture();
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    const baseRunner: typeof defaultCommandRunner = {
      ...defaultCommandRunner,
      async run(cmd, args, options) {
        const result = await defaultCommandRunner.run(cmd, args, options);
        if (result.exitCode === 0 && cmd === "git" && args.includes("fetch")) {
          const replaced = { ...rawManifest, designId: "d-replaced1", title: "Replaced Remote Design" };
          await writeFile(path.join(storageRoot, SLUG, MANIFEST_FILE), `${JSON.stringify(replaced, null, 2)}\n`, "utf8");
        }
        return result;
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    try {
      await openLivingReport(controller);
      const barBefore = livingBar(controller.getState());
      expect(barBefore?.kind).toBe("stale");
      await controller.sync();
      expect(notices.some((n) => n.kind === "error" && /host plugin update required/i.test(n.error ?? ""))).toBe(true);
    } finally {
      controller.destroy();
    }
  });

  test("Finding #6: rejects heavy-only native hosts in auto & explicit routes, and skips Smart Router routes marked 未配置候选", async () => {
    const { createStrictMockPaseo } = fixture();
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    const { repoDir, upstreamDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
