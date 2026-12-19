import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resolveStorageLocation } from "../server/paths";
import * as store from "../server/store";
import { createDesignTools } from "../server/tools";
import type { DesignCanvasConfig } from "../shared/settings";

let root: string;
let workspaceDir: string;
let externalRoot: string;

function config(): DesignCanvasConfig {
  return { storageMode: "external", externalRoot, defaultPlacement: "explorer", pngScale: 2 };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dc-tools-"));
  workspaceDir = path.join(root, "repo");
  externalRoot = path.join(root, "ext");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(externalRoot, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("store & agent tools end-to-end in external storage", () => {
  test("design_create, design_list, design_read, comments lifecycle, and design_resolve_comments", async () => {
    const tools = createDesignTools({ now: () => 1700000000000, getConfig: config });
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    const ctx = {
      agent: { id: "agt_creator", workspaceId: "wks_1", cwd: workspaceDir, provider: "claude", title: "Profile UI" },
      paseo: {},
      signal: new AbortController().signal,
    } as unknown as AgentToolContext;

    // 1. Create design via tool -> lands in external storage, NOT inside repo/design/
    const created = await byName.design_create!.execute(
      byName.design_create!.input.parse({
        slug: "profile-v2",
        title: "Profile Redesign",
        kind: "prototype",
        artboards: [{ id: "mobile", title: "Mobile", width: 390, height: 844 }],
      }),
      ctx,
    );
    expect(created.isError).toBeUndefined();
    const structured = created.structuredContent as { directory: string; storageRoot: string };
    expect(structured.storageRoot.startsWith(externalRoot)).toBe(true);
    expect(created.text).toContain(structured.directory);
    await expect(stat(path.join(workspaceDir, "design"))).rejects.toThrow();

    // Verify agent provenance saved in canvas.json
    const agents = await store.readDesignAgents(structured.storageRoot);
    expect(agents["profile-v2"]).toMatchObject({ agentId: "agt_creator", workspaceId: "wks_1", provider: "claude" });

    // 2. Add comment, mark sent, then cross-model Codex reads and resolves it
    const anchor = {
      artboardId: "mobile",
      dcId: "placeholder",
      path: "main",
      tag: "main",
      text: "Mobile",
      html: '<main data-dc-id="placeholder"></main>',
      rect: { x: 10, y: 20, width: 100, height: 40 },
    };
    const comment = await store.addComment(structured.storageRoot, "profile-v2", "Make title larger", anchor, 1700000001000);
    expect(comment.number).toBe(1);
    expect(comment.status).toBe("pending");
    await store.markSent(structured.storageRoot, "profile-v2", [comment.id], 1700000002000);

    const codexCtx = {
      agent: { id: "agt_codex", workspaceId: "wks_1", cwd: workspaceDir, provider: "codex", title: "Codex Reviewer" },
      paseo: {},
      signal: new AbortController().signal,
    } as unknown as AgentToolContext;

    const listed = await byName.design_list!.execute({}, codexCtx);
    expect(listed.text).toContain("profile-v2");
    expect(listed.text).toContain("1 open comments");

    const readRes = await byName.design_read!.execute(byName.design_read!.input.parse({ slug: "profile-v2" }), codexCtx);
    expect(readRes.text).toContain("Make title larger");
    expect(readRes.text).toContain('[data-dc-id="placeholder"]');

    const resolved = await byName.design_resolve_comments!.execute(
      byName.design_resolve_comments!.input.parse({
        slug: "profile-v2",
        resolutions: [{ comment: 1, note: "Bumped h1 to 28px" }],
      }),
      codexCtx,
    );
    expect(resolved.isError).toBe(false);
    expect(resolved.text).toContain("Resolved #1");

    const after = await store.readComments(structured.storageRoot, "profile-v2");
    expect(after.comments[0]?.status).toBe("resolved");
    expect(after.comments[0]?.resolution).toBe("Bumped h1 to 28px");
  });

  test("renameDesign and trashDesign work cleanly in external storage", async () => {
    const resolved = await resolveStorageLocation({ workspaceRoot: workspaceDir, workspaceId: "wks_2", config: config() });
    await store.initCanvas(resolved.storageRoot);
    const dir = path.join(resolved.storageRoot, "landing");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "design.json"),
      JSON.stringify({
        version: 1,
        title: "Old Name",
        kind: "prototype",
        artboards: [{ id: "desk", title: "Desk", file: "desk.html", width: 1200 }],
      }),
    );
    await writeFile(path.join(dir, "desk.html"), "<p>Hi</p>");

    await store.renameDesign(resolved.storageRoot, "landing", "New Name");
    expect((await store.readManifest(resolved.storageRoot, "landing")).manifest?.title).toBe("New Name");

    const trashed = await store.trashDesign(resolved.storageRoot, "landing", 1700000000000);
    expect(trashed.trashedTo.startsWith(".trash/landing-")).toBe(true);
    expect(await store.listSlugs(resolved.storageRoot)).toEqual([]);
    expect(await readFile(path.join(resolved.storageRoot, trashed.trashedTo, "desk.html"), "utf8")).toBe("<p>Hi</p>");
  });
});
