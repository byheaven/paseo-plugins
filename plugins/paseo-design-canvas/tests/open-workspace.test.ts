import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_DESIGN_CANVAS_CONFIG } from "../shared/settings";
import { clearHomeIndexCaches } from "../server/home-index";
import { openDesignWorkspace } from "../server/open-workspace";
import { externalStorageKey, normalizeWorkspacePath } from "../server/paths";
import * as store from "../server/store";
import { type PaseoApi, resolveRpcStorage } from "../server/workspace";

const config = DEFAULT_DESIGN_CANVAS_CONFIG;
const previousHome = process.env.PASEO_HOME;
let root: string;
let paseoHome: string;
let projectRoot: string;

interface FakeWorkspace {
  id: string;
  dir: string;
  projectId: string | null;
}
interface FakeAgent {
  id: string;
  workspaceId: string;
  archivedAt: string | null;
  labels: Record<string, string>;
}

let hosts = 0;

/** An in-memory Paseo host: archived workspaces simply stop being listed, as on the real daemon. */
function fakeHost(input: { workspaces?: FakeWorkspace[]; agents?: FakeAgent[] } = {}) {
  const host = `h${(hosts += 1)}`;
  const workspaces = new Map((input.workspaces ?? []).map((ws) => [ws.id, ws]));
  const agents = new Map((input.agents ?? []).map((agent) => [agent.id, agent]));
  const created: Array<{ title?: string; source: Record<string, unknown> }> = [];
  const state = { lookupError: null as Error | null, agentError: null as Error | null };
  const describeWorkspace = (ws: FakeWorkspace) => ({
    id: ws.id,
    name: path.basename(ws.dir),
    workspaceDirectory: ws.dir,
    projectId: ws.projectId,
    projectDisplayName: "Shop",
    projectRootPath: projectRoot,
    projectKind: "git",
    archivingAt: null,
  });
  const describeAgent = (agent: FakeAgent) => ({
    ...agent,
    provider: "codex",
    model: "gpt",
    title: "Chat",
    status: "idle",
    internal: false,
    background: false,
    cwd: "",
  });
  const paseo = {
    projects: { list: async () => ({ projects: [{ projectId: "prj_shop", projectRootPath: projectRoot, projectKind: "git" }] }) },
    providers: {
      snapshot: async () => ({
        entries: [{ provider: "codex", status: "ready", enabled: true, defaultModeId: null, models: [{ id: "gpt", label: "GPT", isDefault: true }] }],
      }),
    },
    workspaces: {
      list: async () => ({ entries: [...workspaces.values()].map(describeWorkspace), pageInfo: { hasMore: false } }),
      create: async (options: { title?: string; source: Record<string, unknown> }) => {
        created.push(options);
        await new Promise((resolve) => setTimeout(resolve, 5));
        const id = `wks_${host}_${created.length}`;
        const dir =
          options.source.kind === "directory" ? String(options.source.path) : path.join(root, `made-${created.length}`);
        await mkdir(dir, { recursive: true });
        workspaces.set(id, { id, dir, projectId: "prj_shop" });
        return { id };
      },
      ref: (id: string) => ({
        id,
        directory: workspaces.get(id)?.dir ?? null,
        refresh: async () => {
          if (state.lookupError) throw state.lookupError;
          const ws = workspaces.get(id);
          return ws ? describeWorkspace(ws) : null;
        },
        agents: {
          create: async (options: { labels: Record<string, string> }) => {
            if (state.agentError) throw state.agentError;
            const agent = { id: `agt_new${agents.size + 1}`, workspaceId: id, archivedAt: null, labels: options.labels };
            agents.set(agent.id, agent);
            return { id: agent.id, refresh: async () => ({ agent: describeAgent(agent) }) };
          },
        },
      }),
    },
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          const agent = agents.get(id);
          return agent ? { agent: describeAgent(agent) } : null;
        },
      }),
      list: async () => ({
        entries: [...agents.values()].map((agent) => ({ agent: describeAgent(agent) })),
        pageInfo: { hasMore: false },
      }),
    },
  } as unknown as PaseoApi;
  return { newId: (n: number) => `wks_${host}_${n}`, paseo, created, agents, workspaces, state };
}

/** A design left behind by workspace `wks_old`, which this host no longer knows. */
async function leftBehind(oldDir: string, slugs = ["checkout"]): Promise<{ storageKey: string; storageRoot: string }> {
  const storageKey = externalStorageKey(await normalizeWorkspacePath(oldDir));
  const storageRoot = path.join(paseoHome, "design-canvas", storageKey);
  await store.initCanvas(storageRoot, { workspaceId: "wks_old", workspaceRoot: oldDir, projectId: "prj_shop" });
  for (const slug of slugs) {
    await mkdir(path.join(storageRoot, slug), { recursive: true });
    await writeFile(path.join(storageRoot, slug, "main.html"), "<!doctype html><p>hi</p>");
    await store.writeManifest(storageRoot, slug, {
      version: 1,
      title: `Title ${slug}`,
      kind: "prototype",
      artboards: [{ id: "main", title: "Main", file: "main.html", x: 0, y: 0, width: 390, height: 844 }],
    } as never);
    await store.rememberDesignAgent(storageRoot, slug, { agentId: "agt_old", workspaceId: "wks_old" });
  }
  return { storageKey, storageRoot };
}

async function open(paseo: PaseoApi, storageKey: string, slug = "checkout") {
  const storage = await resolveRpcStorage(paseo, { storageKey }, config);
  return openDesignWorkspace(paseo, storage, slug, config, { paseoHome });
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dc-open-ws-"));
  paseoHome = path.join(root, "home");
  projectRoot = path.join(root, "shop");
  await mkdir(paseoHome, { recursive: true });
  await mkdir(projectRoot, { recursive: true });
  process.env.PASEO_HOME = paseoHome;
  clearHomeIndexCaches();
  const git = (...args: string[]) => execFileSync("git", ["-C", projectRoot, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "init");
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(root, { recursive: true, force: true });
});

describe("opening a design whose workspace is gone", () => {
  test("creates a worktree of its project with a chat, and every design in the folder moves along", async () => {
    const { storageKey, storageRoot } = await leftBehind(path.join(root, "deleted-worktree"), ["checkout", "cart"]);
    const host = fakeHost();

    const opened = await open(host.paseo, storageKey);

    expect(opened).toMatchObject({ workspaceId: host.newId(1), fresh: true, agentError: null });
    expect(host.created).toHaveLength(1);
    expect(host.created[0]).toMatchObject({
      title: "Title checkout",
      source: { kind: "worktree", cwd: projectRoot, projectId: "prj_shop", action: "branch-off" },
    });
    expect(host.agents.get(opened.agentId!)?.workspaceId).toBe(host.newId(1));

    // The new workspace resolves to the same folder, so nothing was copied or left behind.
    const bound = await resolveRpcStorage(host.paseo, { workspaceId: host.newId(1) }, config);
    expect(bound.storageRoot).toBe(storageRoot);
    expect(bound.readOnly).toBe(false);
    expect((await store.listSlugs(bound.storageRoot)).sort()).toEqual(["cart", "checkout"]);

    expect(await open(host.paseo, storageKey)).toMatchObject({ workspaceId: host.newId(1), agentId: opened.agentId, fresh: false });
    expect(await open(host.paseo, storageKey, "cart")).toMatchObject({ workspaceId: host.newId(1), fresh: false });
    expect(host.created).toHaveLength(1);
  });

  test("two clicks at once share one workspace and one chat", async () => {
    const { storageKey } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    const [first, second] = await Promise.all([open(host.paseo, storageKey), open(host.paseo, storageKey)]);
    expect(first.workspaceId).toBe(second.workspaceId);
    expect(first.agentId).toBe(second.agentId);
    expect(host.created).toHaveLength(1);
    expect(host.agents.size).toBe(1);
  });

  test("reuses the original directory while it is still on disk", async () => {
    const oldDir = path.join(root, "kept-worktree");
    await mkdir(oldDir);
    const { storageKey } = await leftBehind(oldDir);
    const host = fakeHost();
    await open(host.paseo, storageKey);
    expect(host.created[0]!.source).toEqual({ kind: "directory", path: oldDir });
  });

  test("ignores a recorded directory that does not match the folder's own key", async () => {
    const { storageKey, storageRoot } = await leftBehind(path.join(root, "deleted-worktree"));
    const unrelated = path.join(root, "someone-elses-repo");
    await mkdir(unrelated);
    await store.updateCanvasMetadata(storageRoot, (c) => ({ ...c, workspaceRoot: unrelated, projectId: "prj_unknown" }));
    const host = fakeHost();
    await open(host.paseo, storageKey);
    expect(host.created[0]!.source).toEqual({ kind: "managed_directory" });
  });

  test("survives being archived again, long after the folder's key stopped matching its workspace", async () => {
    const { storageKey } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    const first = await open(host.paseo, storageKey);
    host.workspaces.delete(first.workspaceId);
    const second = await open(host.paseo, storageKey);
    expect(second).toMatchObject({ workspaceId: host.newId(2), fresh: true });
    expect(host.agents.get(second.agentId!)?.workspaceId).toBe(host.newId(2));
  });

  test("creates nothing when the host merely failed to answer", async () => {
    const { storageKey } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    host.state.lookupError = new Error("socket timed out");
    await expect(open(host.paseo, storageKey)).rejects.toThrow(/Try again/);
    expect(host.created).toHaveLength(0);
  });

  test("still opens the workspace when its chat cannot be started", async () => {
    const { storageKey } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    host.state.agentError = new Error("no credits");
    expect(await open(host.paseo, storageKey)).toEqual({
      workspaceId: host.newId(1),
      agentId: null,
      fresh: true,
      agentError: "no credits",
    });
    host.state.agentError = null;
    expect(await open(host.paseo, storageKey)).toMatchObject({ workspaceId: host.newId(1), agentId: "agt_new1", fresh: true });
    expect(host.created).toHaveLength(1);
  });

  test("a second try after a hiccup finishes the same workspace instead of creating another", async () => {
    const { storageKey } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    const ref = host.paseo.workspaces.ref;
    let hiccup = true;
    host.paseo.workspaces.ref = ((id: string) => {
      const workspace = ref(id);
      if (!hiccup || id !== host.newId(1)) return workspace;
      hiccup = false;
      return { ...workspace, refresh: async () => Promise.reject(new Error("lookup failed")) };
    }) as typeof ref;
    await open(host.paseo, storageKey).catch(() => {});
    expect(await open(host.paseo, storageKey)).toMatchObject({ workspaceId: host.newId(1), agentId: "agt_new1" });
    expect(host.created).toHaveLength(1);
  });

  test("late work for the old workspace does not take the design back", async () => {
    const { storageKey, storageRoot } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    const { workspaceId } = await open(host.paseo, storageKey);
    await store.initCanvas(storageRoot, { workspaceId: "wks_old", workspaceRoot: path.join(root, "deleted-worktree") });
    expect((await store.readCanvasFileStrict(storageRoot))!.workspaceId).toBe(workspaceId);
  });

  test("the new workspace finds its designs when new ones are kept inside the project", async () => {
    const { storageKey, storageRoot } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    const { workspaceId } = await open(host.paseo, storageKey);
    const storage = await resolveRpcStorage(host.paseo, { workspaceId }, { ...config, storageMode: "workspace" });
    expect(storage.storageRoot).toBe(storageRoot);
  });
});

test("an active workspace opens next to one of its own chats, never a foreign or archived one", async () => {
  const dir = path.join(root, "live-worktree");
  await mkdir(dir);
  const { storageKey, storageRoot } = await leftBehind(dir);
  const label = { "paseo-design-canvas.enabled": "true" };
  const host = fakeHost({
    workspaces: [{ id: "wks_old", dir, projectId: "prj_shop" }],
    agents: [
      { id: "agt_old", workspaceId: "wks_old", archivedAt: "2026-12-19T00:00:00Z", labels: label },
      { id: "agt_foreign", workspaceId: "wks_other", archivedAt: null, labels: label },
      { id: "agt_here", workspaceId: "wks_old", archivedAt: null, labels: {} },
    ],
  });
  expect(await open(host.paseo, storageKey)).toEqual({
    workspaceId: "wks_old",
    agentId: "agt_here",
    fresh: false,
    agentError: null,
  });

  await store.rememberDesignAgent(storageRoot, "checkout", "agt_foreign");
  expect((await open(host.paseo, storageKey)).agentId).toBe("agt_here");
  expect(host.created).toHaveLength(0);
});
