import { describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { COMMENTS_FILE, MANIFEST_FILE } from "../shared/design";
import { DEFAULT_DESIGN_CANVAS_CONFIG, parseDesignCanvasConfig } from "../shared/settings";
import { CANDIDATE_READY_MARKER, checkLivingDesigns, installLivingCandidate } from "../server/living";
import { analyzeLivingImpact } from "../server/living-impact";
import { commitLivingRecapture, startLivingRecapture } from "../server/living-recapture";
import { recordLivingRecapture, syncLivingDesign } from "../server/living-sync";
import { createRecaptureTools } from "../server/tools";
import * as store from "../server/store";
import { LivingController, livingBar } from "../client/living";
import { put } from "./living-sync-git-fixture";
import {
  SLUG,
  WORKSPACE,
  openLivingReport,
  page,
  pngOf,
  useLivingRecaptureFixture,
} from "./living-recapture-isolation-fixture";

const fixture = useLivingRecaptureFixture();

describe("Red-First: Standalone non-Opus screenshot recapture isolation", () => {
  test("one-click sync spawns an isolated background Mechanical session on the host without touching the left Opus chat and returns empty legacy recaptureArtboardIds", async () => {
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
    await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    const mock = createStrictMockPaseo();
    const release = Promise.withResolvers<void>();
    const readProviders = mock.paseo.providers.snapshot;
    let modelLookups = 0;
    mock.paseo.providers.snapshot = async (...args) => {
      const providers = await readProviders(...args);
      // Both clicks plan a recapture before either can create the agent.
      if (++modelLookups === 2) release.resolve();
      await release.promise;
      return providers;
    };
    const input = {
      storageRoot,
      workspaceRoot: repoDir,
      workspaceId: WORKSPACE,
      slug: SLUG,
      config: DEFAULT_DESIGN_CANVAS_CONFIG,
      paseo: mock.paseo,
      paseoHome,
    };
    const clicks = [syncLivingDesign(input), syncLivingDesign(input)];
    // Unblock the other click if either returns before it reaches model selection.
    void Promise.race(clicks).then(() => release.resolve(), () => release.resolve());

    const [r1, r2] = await Promise.all(clicks);
    expect(modelLookups).toBe(2);
    expect(mock.createRequests).toHaveLength(1);
    expect(r1.error).toBeNull();
    expect(r2.error).toBeNull();
    expect(r1.report.recapture?.agentId).toBe("agent-1");
    expect(r2.report.recapture?.agentId).toBe("agent-1");

    // A later request must join from disk after the in-flight promise has gone away.
    const reopened = await startLivingRecapture({ ...input, artboardIds: ["camera"] });
    expect(reopened).toMatchObject({ reused: true, agentId: "agent-1" });
    expect(mock.createRequests).toHaveLength(1);
  });

  test("ambiguous send timeout when daemon already accepted prompt does not archive or spawn a duplicate on retry", async () => {
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    const { repoDir, storageRoot, paseoHome, pushUpstream, createStrictMockPaseo } = fixture();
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
    try {
      await openLivingReport(controller);
      const bar = livingBar(controller.getState());
      expect(bar).toMatchObject({
        kind: "failed",
        count: 1,
        agentId: "agt_recap_live",
        ignoreArtboardIds: ["home"],
      });
      await controller.ignore();
      expect(alignedCalls).toEqual([{ slug: SLUG, options: { targetCommit: "b".repeat(40), artboardIds: ["home"] } }]);
    } finally {
      controller.destroy();
    }
  });
});
