import { describe, expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { MANIFEST_FILE } from "../shared/design";
import { checkLivingDesigns, markLivingAligned, resolveCandidateDir } from "../server/living";
import { put } from "./living-sync-git-fixture";
import { SLUG, page, staleIds, useLivingSyncFixture } from "./living-sync-fixture";

const fixture = useLivingSyncFixture();

describe("installing what the click produced", () => {
  test("work on other artboards, comments there and newer upstream commits do not get in the way", async () => {
    const { storageRoot, pushUpstream, read, click, check, open, apply, comment, finishRefresh } = fixture();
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
    const { storageRoot, pushUpstream, read, runState, click, check, open, apply, finishRefresh } = fixture();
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
    const { agents, pushUpstream, click, check, open, apply, comment, finishRefresh } = fixture();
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
    const { pushUpstream, read, base, click, check, apply, finishRefresh } = fixture();
    const older = await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await click();
    await finishRefresh({ "profile.html": page("Profile v2") });
    await check();
    await markLivingAligned({ ...base(), targetCommit: older });
    expect(await apply()).toMatchObject({ status: "superseded", appliedCommit: null });
    expect(await read("profile.html")).toBe(page("Profile v1"));
  });

  test("an update noticed long after it finished still installs", async () => {
    const { pushUpstream, runState, base, click, apply, finishRefresh } = fixture();
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await click();
    await finishRefresh({ "profile.html": page("Profile v2") });
    const { deadlineAt } = await runState();
    await checkLivingDesigns({ ...base(), now: () => deadlineAt! + 1 });
    expect(await apply()).toMatchObject({ status: "applied" });
  });

  test("without a copy to undo to, nothing is replaced", async () => {
    const { storageRoot, paseoHome, pushUpstream, read, runState, click, check, apply, finishRefresh } = fixture();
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
    const { storageRoot, pushUpstream, read, click, check, apply, finishRefresh } = fixture();
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await put(path.join(storageRoot, SLUG), ".history/old.html", "kept");
    await click();
    await finishRefresh({ "profile.html": page("Profile v2") });
    await check();
    expect(await apply()).toMatchObject({ status: "applied" });
    expect(await read(".history/old.html")).toBe("kept");
  });

  test("the next upstream change installs on top of the previous update", async () => {
    const { pushUpstream, read, click, check, apply, finishRefresh } = fixture();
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
    const { apply, check, click, finishRefresh, pushUpstream } = fixture();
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
    const { storageRoot, read, open, undo } = fixture();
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
    const { storageRoot, read, undo } = fixture();
    const runId = await update();
    await put(path.join(storageRoot, SLUG), "profile.html", page("Profile v2, touched up"));
    await expect(undo(runId)).rejects.toThrow("edited since");
    expect(await read("profile.html")).toContain("touched up");
  });
});

test("undo refuses once the artboards were compared with newer code", async () => {
  const { pushUpstream, read, click, check, apply, undo, finishRefresh, align } = fixture();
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
