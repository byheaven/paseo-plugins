import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { recordLivingRecapture, syncLivingDesign } from "../server/living-sync";
import * as store from "../server/store";
import { git } from "./living-sync-git-fixture";
import { SLUG, WORKSPACE, page, useLivingSyncFixture } from "./living-sync-fixture";

const fixture = useLivingSyncFixture();

describe("one click", () => {
  test("required fetch failure preserves a disk candidate even when its marker claims tool mode", async () => {
    const { repoDir, click, pushUpstream, finishRefresh, runState, check } = fixture();
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await click();
    await finishRefresh({ "profile.html": page("Profile v2") });
    const before = await runState();
    const marker = join(before.candidateDir!, ".candidate-ready.json");
    const forged = JSON.stringify({ ...JSON.parse(await readFile(marker, "utf8")), commitMode: "tool" });
    await writeFile(marker, forged);
    await git(repoDir, "remote", "set-url", "origin", "./absent");
    expect((await click()).error).toContain("git_preflight_failed");
    expect((await runState()).runId).toBe(before.runId);
    expect(await readFile(marker, "utf8")).toBe(forged);
    await check();
    expect((await runState()).commitMode).toBe("disk_fallback");
  });

  test("missing baseline blocks just that artboard while its sibling refreshes", async () => {
    const { storageRoot, readDesign, click, pushUpstream } = fixture();
    const manifest = await readDesign();
    await store.writeManifest(storageRoot, SLUG, {
      ...manifest, livingScopes: { artboards: { home: { reflectedCommit: "f".repeat(40) } } },
    });
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    const result = await click();
    expect(result.error).toContain("git_preflight_failed");
    expect(result.refreshingArtboardIds).toEqual(["profile"]);
    expect(result.report.artboards.find(board => board.artboardId === "home")?.reason).toContain("git_preflight_failed");
  });

  test("local HEAD without a tracked upstream can start a first refresh", async () => {
    const { repoDir, storageRoot, readDesign, click } = fixture();
    const manifest = await readDesign();
    await git(repoDir, "remote", "remove", "origin");
    await store.writeManifest(storageRoot, SLUG, {
      ...manifest, living: { watchPaths: ["src"], reflectedCommit: null },
    });
    expect(await click()).toMatchObject({
      report: { originFetched: false, targetSource: "head" }, error: null, refreshingArtboardIds: ["home", "profile"],
    });
  });

  test("fetches upstream, refreshes the changed HTML artboard, and recaptures the changed screenshot in its own session", async () => {
    const { agents, pushUpstream, readDesign, click } = fixture();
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
    const { agents, pushUpstream, click } = fixture();
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await click();
    expect((await click()).refreshingArtboardIds).toEqual(["profile"]);
    expect(agents.size).toBe(1);
  });

  test("with nothing new upstream it starts nothing", async () => {
    const { agents, click } = fixture();
    expect(await click()).toMatchObject({ refreshingArtboardIds: [], recaptureArtboardIds: [], paused: null, error: null });
    expect(agents.size).toBe(0);
  });

  test("an artboard that was never compared is compared with the current code", async () => {
    const { storageRoot, agents, readDesign, click } = fixture();
    const manifest = await readDesign();
    await store.writeManifest(storageRoot, SLUG, { ...manifest, living: { ...manifest.living!, reflectedCommit: null } });
    expect((await click()).refreshingArtboardIds).toEqual(["home", "profile"]);
    expect([...agents.values()][0]!.prompt).toContain("no usable baseline");
  });

  test("an open comment holds back only the artboard it is on", async () => {
    const { agents, pushUpstream, click, comment } = fixture();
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
    const { pushUpstream, click, comment } = fixture();
    await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    await comment("camera");
    expect(await click()).toMatchObject({ paused: "comments", recaptureArtboardIds: [] });
  });

  test("a clone that tracks only some branches still sees the newest upstream", async () => {
    const { repoDir, pushUpstream, click } = fixture();
    await git(repoDir, "config", "remote.origin.fetch", "+refs/heads/other:refs/remotes/origin/other");
    const targetCommit = await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    expect(await click()).toMatchObject({ refreshingArtboardIds: ["profile"], report: { originFetched: true, targetCommit } });
  });

  test("a design replaced while the click was looking is left alone", async () => {
    const { storageRoot, agents, paseo, pushUpstream, readDesign, click } = fixture();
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
    const { paseo, pushUpstream, read, click, check, open, apply, finishRefresh } = fixture();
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
    const { storageRoot, agents, pushUpstream, click } = fixture();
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
    const { agents, pushUpstream, base, click, check, open } = fixture();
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

describe("screenshots recaptured in a standalone session", () => {
  test("stay marked as in progress across opens and re-clicks until recaptured or stopped", async () => {
    const { agents, pushUpstream, base, click, check, open } = fixture();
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
