import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { inlineHtml } from "../server/inline";
import {
  assertSafeDesignDir,
  externalStorageKey,
  normalizeWorkspacePath,
  PathError,
  resolveInsideExisting,
  resolveInsideForCreate,
  resolveLexicalInside,
  resolveStorageLocation,
} from "../server/paths";
import * as store from "../server/store";
import type { DesignCanvasConfig } from "../shared/settings";

let root: string;
let externalRoot: string;

function extConfig(): DesignCanvasConfig {
  return { storageMode: "external", externalRoot, defaultPlacement: "explorer", pngScale: 2 };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dc-paths-"));
  externalRoot = path.join(root, "external-store");
  await mkdir(externalRoot, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("external storage isolation & identity (P0 + Red-Team #1)", () => {
  test("never collides with an existing repository design/mockups/ folder that has no canvas.json", async () => {
    const repoDir = path.join(root, "product-repo");
    await mkdir(path.join(repoDir, "design", "mockups"), { recursive: true });
    await writeFile(path.join(repoDir, "design", "mockups", "home.html"), "<h1>Tracked mockup</h1>");

    const resolved = await resolveStorageLocation({
      workspaceRoot: repoDir,
      workspaceId: "wks_product_1",
      config: extConfig(),
    });
    expect(resolved.mode).toBe("external");
    expect(resolved.readOnly).toBe(false);
    expect(resolved.storageRoot.startsWith(externalRoot)).toBe(true);

    await store.initCanvas(resolved.storageRoot, {
      workspaceId: "wks_product_1",
      workspaceRoot: resolved.workspaceRoot,
      project: "Product",
    });

    // Repo's design/ directory stays completely untouched.
    await expect(stat(path.join(repoDir, "design", "canvas.json"))).rejects.toThrow();
    expect(await readFile(path.join(repoDir, "design", "mockups", "home.html"), "utf8")).toBe("<h1>Tracked mockup</h1>");
  });

  test("honors legacy <workspace>/design/ ONLY when canvas.json explicitly exists there", async () => {
    const legacyRepo = path.join(root, "legacy-repo");
    await mkdir(path.join(legacyRepo, "design"), { recursive: true });
    await writeFile(path.join(legacyRepo, "design", "canvas.json"), JSON.stringify({ version: 1 }));

    const resolved = await resolveStorageLocation({
      workspaceRoot: legacyRepo,
      workspaceId: "wks_legacy",
      config: extConfig(),
    });
    expect(resolved.mode).toBe("workspace");
    expect(resolved.storageKey).toBeNull();
    expect(resolved.storageRoot.endsWith(path.join("legacy-repo", "design"))).toBe(true);
  });

  test("persists workspaceId so renamed workspace folders keep finding the same external storage", async () => {
    const originalDir = path.join(root, "folder-v1");
    const renamedDir = path.join(root, "folder-v2");
    await mkdir(originalDir, { recursive: true });
    await mkdir(renamedDir, { recursive: true });

    const first = await resolveStorageLocation({
      workspaceRoot: originalDir,
      workspaceId: "wks_rename_test",
      config: extConfig(),
    });
    await store.initCanvas(first.storageRoot, {
      workspaceId: "wks_rename_test",
      workspaceRoot: first.workspaceRoot,
    });

    const afterRename = await resolveStorageLocation({
      workspaceRoot: renamedDir,
      workspaceId: "wks_rename_test",
      config: extConfig(),
    });
    expect(afterRename.storageRoot).toBe(first.storageRoot);
    expect(afterRename.storageKey).toBe(first.storageKey);
  });

  test("disambiguates external storage key when a directory path is reused by a different workspaceId", async () => {
    const sharedDir = path.join(root, "reused-path");
    await mkdir(sharedDir, { recursive: true });

    const ws1 = await resolveStorageLocation({
      workspaceRoot: sharedDir,
      workspaceId: "wks_first_project",
      config: extConfig(),
    });
    await store.initCanvas(ws1.storageRoot, {
      workspaceId: "wks_first_project",
      workspaceRoot: ws1.workspaceRoot,
    });

    const ws2 = await resolveStorageLocation({
      workspaceRoot: sharedDir,
      workspaceId: "wks_second_project",
      config: extConfig(),
    });
    expect(ws2.storageRoot).not.toBe(ws1.storageRoot);
    expect(ws2.storageKey).not.toBe(ws1.storageKey);
  });

  test("resolves orphaned external storageKey as readOnly until explicitly rebound", async () => {
    const repoDir = path.join(root, "vanished-repo");
    await mkdir(repoDir, { recursive: true });
    const created = await resolveStorageLocation({
      workspaceRoot: repoDir,
      workspaceId: "wks_gone",
      config: extConfig(),
    });
    await store.initCanvas(created.storageRoot, {
      workspaceId: "wks_gone",
      workspaceRoot: created.workspaceRoot,
    });

    const orphaned = await resolveStorageLocation({
      storageKey: created.storageKey!,
      config: extConfig(),
    });
    expect(orphaned.readOnly).toBe(true);
    expect(orphaned.storageRoot).toBe(created.storageRoot);
    expect(orphaned.workspaceId).toBe("wks_gone");
  });
});

describe("macOS symlink resolution & traversal protection (P0 + Red-Team #2)", () => {
  test("allows symlinked workspace/storage roots (such as macOS /var/folders -> /private/var/folders)", async () => {
    const realStorage = path.join(root, "real-storage");
    const linkStorage = path.join(root, "link-storage");
    const designFolder = path.join(realStorage, "demo");
    await mkdir(designFolder, { recursive: true });
    await symlink(realStorage, linkStorage);
    await writeFile(path.join(designFolder, "page.html"), '<link rel="stylesheet" href="app.css"><link rel="stylesheet" href="tweaks.css"><p>Hi</p>');
    await writeFile(path.join(designFolder, "app.css"), "body{color:#111}");

    const linkDesign = path.join(linkStorage, "demo");
    const resolvedCss = await resolveInsideExisting(linkStorage, linkDesign, "app.css");
    expect(resolvedCss.endsWith(path.join("real-storage", "demo", "app.css"))).toBe(true);

    // Non-existent tweaks.css resolves lexically without failing on symlink roots.
    const missingTweaks = await resolveLexicalInside(linkStorage, linkDesign, "tweaks.css");
    expect(missingTweaks.endsWith(path.join("real-storage", "demo", "tweaks.css"))).toBe(true);

    // inlineHtml inlines app.css cleanly and tracks missing tweaks.css without error.
    const inlined = await inlineHtml(
      await readFile(path.join(linkDesign, "page.html"), "utf8"),
      path.join(linkDesign, "page.html"),
      linkStorage,
    );
    expect(inlined.html).toContain("body{color:#111}");
    expect(inlined.files.some((f) => f.endsWith("tweaks.css"))).toBe(true);
  });

  test("rejects outbound symlinks on both read and create paths", async () => {
    const storage = path.join(root, "storage-sec");
    const outside = path.join(root, "outside-secret");
    await mkdir(path.join(storage, "demo"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "secret.txt"), "top-secret");
    await symlink(path.join(outside, "secret.txt"), path.join(storage, "demo", "leak.css"));
    await symlink(outside, path.join(storage, "demo", "assets"));
    await symlink(outside, path.join(storage, "evil-slug"));

    await expect(resolveInsideExisting(storage, path.join(storage, "demo"), "leak.css")).rejects.toThrow(PathError);
    await expect(resolveInsideForCreate(path.join(storage, "demo"), ["assets"], "pic.png")).rejects.toThrow(PathError);
    await expect(assertSafeDesignDir(storage, "evil-slug")).rejects.toThrow(PathError);
  });
});

describe("corrupt canvas.json preservation & strict initialization checks (Red-Team #3)", () => {
  test("rejects symlinked storage root itself and refuses silent fallback on corrupt canvas.json (Blocking #3)", async () => {
    const repo = path.join(root, "symlinked-design-repo");
    const outside = path.join(root, "outside-target");
    await mkdir(repo, { recursive: true });
    await mkdir(outside, { recursive: true });
    await symlink(outside, path.join(repo, "design"));

    await expect(
      resolveStorageLocation({
        workspaceRoot: repo,
        workspaceId: "wks_sym",
        config: { storageMode: "workspace", externalRoot, defaultPlacement: "explorer", pngScale: 2 },
      }),
    ).rejects.toThrow(PathError);

    // Symlinked external storage key is also rejected
    await symlink(outside, path.join(externalRoot, "hijacked-key"));
    await expect(
      resolveStorageLocation({ storageKey: "hijacked-key", config: extConfig() }),
    ).rejects.toThrow(PathError);

    // Corrupt canvas.json throws on resolveStorageLocation instead of silently falling through
    const corruptRepo = path.join(root, "corrupt-marker-repo");
    await mkdir(corruptRepo, { recursive: true });
    const first = await resolveStorageLocation({ workspaceRoot: corruptRepo, workspaceId: "wks_corrupt", config: extConfig() });
    await mkdir(first.storageRoot, { recursive: true });
    await writeFile(path.join(first.storageRoot, "canvas.json"), "{bad", "utf8");
    await expect(
      resolveStorageLocation({ workspaceRoot: corruptRepo, workspaceId: "wks_corrupt", config: extConfig() }),
    ).rejects.toThrow(PathError);
  });

  test("refuses to overwrite corrupt canvas.json, writes no partial README, and preserves unknown fields on valid updates", async () => {
    const storage = path.join(root, "corrupt-test");
    await mkdir(storage, { recursive: true });
    const marker = path.join(storage, "canvas.json");
    await writeFile(marker, "{ broken json", "utf8");

    await expect(store.initCanvas(storage)).rejects.toThrow(store.CorruptCanvasFileError);
    await expect(stat(path.join(storage, "README.md"))).rejects.toThrow();
    await expect(store.rememberDesignAgent(storage, "demo", "agt_1")).rejects.toThrow(store.CorruptCanvasFileError);
    // Original corrupt content was NOT clobbered.
    expect(await readFile(marker, "utf8")).toBe("{ broken json");

    // Valid JSON with extra future fields preserves them across updates.
    await writeFile(
      marker,
      JSON.stringify({ version: 1, futureFlag: "keep-me", agents: { old: "agt_old" } }),
      "utf8",
    );
    await store.rememberDesignAgent(storage, "demo", { agentId: "agt_new", provider: "codex", title: "Demo" });
    const saved = JSON.parse(await readFile(marker, "utf8"));
    expect(saved.futureFlag).toBe("keep-me");
    expect(saved.agents.old).toBe("agt_old");
    expect(saved.agents.demo.agentId).toBe("agt_new");
  });

  test("isInitialized propagates non-ENOENT permission errors instead of returning false", async () => {
    if (process.getuid?.() === 0) return; // root bypasses chmod 000
    const locked = path.join(root, "locked-dir");
    await mkdir(locked, { recursive: true });
    await writeFile(path.join(locked, "canvas.json"), '{"version":1}');
    await chmod(locked, 0o000);
    try {
      await expect(store.isInitialized(locked)).rejects.toThrow();
    } finally {
      await chmod(locked, 0o700);
    }
  });

  test("resolveStorageLocation disambiguates path-key collisions even when workspaceId is null", async () => {
    const dirA = path.join(root, "collision-a");
    const dirB = path.join(root, "collision-b");
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });
    const normA = await normalizeWorkspacePath(dirA);
    const collidingDir = path.join(externalRoot, externalStorageKey(normA));
    await mkdir(collidingDir, { recursive: true });
    await writeFile(
      path.join(collidingDir, "canvas.json"),
      JSON.stringify({ version: 1, canvasId: "dc-other", workspaceId: "ws-other", workspaceRoot: dirB }),
      "utf8",
    );

    const first = await resolveStorageLocation({ workspaceRoot: dirA, workspaceId: null, config: extConfig() });
    expect(first.storageRoot).not.toBe(collidingDir);
    expect(first.storageKey).not.toBe(externalStorageKey(normA));

    // Deterministic across repeat calls when workspaceId remains null.
    const second = await resolveStorageLocation({ workspaceRoot: dirA, workspaceId: null, config: extConfig() });
    expect(second.storageRoot).toBe(first.storageRoot);
  });

  test("trashDesign refuses non-design folders like systems/ and symlinked .trash directories", async () => {
    const storage = path.join(root, "trash-guard");
    await mkdir(path.join(storage, "systems"), { recursive: true });
    await writeFile(path.join(storage, "systems", "tokens.css"), ":root{}");

    await expect(store.trashDesign(storage, "systems", 1700000000000)).rejects.toThrow(/design|not a design|shared/i);
    expect(await readFile(path.join(storage, "systems", "tokens.css"), "utf8")).toBe(":root{}");

    const validDir = path.join(storage, "hero");
    await mkdir(validDir, { recursive: true });
    await writeFile(
      path.join(validDir, "design.json"),
      JSON.stringify({ version: 1, title: "Hero", kind: "prototype", artboards: [{ id: "a", title: "A", file: "a.html", width: 800 }] }),
    );
    const outsideTrash = path.join(root, "outside-trash");
    await mkdir(outsideTrash, { recursive: true });
    await symlink(outsideTrash, path.join(storage, ".trash"));
    await expect(store.trashDesign(storage, "hero", 1700000000000)).rejects.toThrow(/symlink|trash/i);
    expect(await readFile(path.join(validDir, "design.json"), "utf8")).toContain('"Hero"');
  });

  test("rememberDesignAgent respects rebind guard so stale workspace calls cannot hijack canvas.json", async () => {
    const storage = path.join(root, "rebind-guard");
    await store.initCanvas(storage, { workspaceId: "ws-old", workspaceRoot: "/old" });
    await store.initCanvas(storage, { workspaceId: "ws-new", workspaceRoot: "/new", rebind: true });

    await store.rememberDesignAgent(storage, "demo", "agt_late", {
      workspaceId: "ws-old",
      workspaceRoot: "/old",
      workspaceName: "Old Name",
    });
    const saved = JSON.parse(await readFile(path.join(storage, "canvas.json"), "utf8"));
    expect(saved.workspaceId).toBe("ws-new");
    expect(saved.workspaceRoot).toBe("/new");
    expect(saved.agents.demo.agentId).toBe("agt_late");
  });
});
