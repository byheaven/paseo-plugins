import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_DESIGN_CANVAS_CONFIG } from "../shared/settings";
import { clearHomeIndexCaches } from "../server/home-index";
import { findDesignPlace, noteHelperTurnEnded, startDesignChat, withProjectDirectory, withSyncWorkspace } from "../server/open-workspace";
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
  background?: boolean;
  metadata?: Record<string, unknown>;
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
  const created: Array<{ title?: string; source: Record<string, unknown>; background?: boolean }> = [];
  const sent: Array<{ agentId: string; text: string; messageId?: string }> = [];
  const state = {
    lookupError: null as Error | null,
    agentError: null as Error | null,
    sendError: null as Error | null,
    /** Whether a message whose sending failed arrived after all. */
    arrived: false,
    projectsError: null as Error | null,
    models: [{ id: "gpt", label: "GPT", isDefault: true }],
  };
  const running = new Set<string>();
  let lastMessageId: string | undefined;
  const describeWorkspace = (ws: FakeWorkspace) => ({
    id: ws.id,
    name: path.basename(ws.dir),
    workspaceDirectory: ws.dir,
    projectId: ws.projectId,
    projectDisplayName: "Shop",
    projectRootPath: projectRoot,
    projectKind: "git",
    archivingAt: null,
    background: ws.background ?? false,
    metadata: ws.metadata ?? {},
  });
  const keys = new Map<string, string>();
  const describeAgent = (agent: FakeAgent) => ({
    ...agent,
    provider: "codex",
    model: "gpt",
    title: "Chat",
    status: running.has(agent.id) ? "running" : "idle",
    internal: false,
    background: false,
    cwd: "",
  });
  const paseo = {
    projects: {
      list: async () => {
        if (state.projectsError) throw state.projectsError;
        return { projects: [{ projectId: "prj_shop", projectRootPath: projectRoot, projectKind: "git" }] };
      },
    },
    providers: {
      snapshot: async () => ({
        entries: [{ provider: "codex", status: "ready", enabled: true, defaultModeId: null, models: state.models }],
      }),
    },
    workspaces: {
      list: async () => ({ entries: [...workspaces.values()].map(describeWorkspace), pageInfo: { hasMore: false } }),
      create: async (options: { title?: string; source: Record<string, unknown>; background?: boolean; metadata?: Record<string, unknown> }) => {
        created.push(options);
        await new Promise((resolve) => setTimeout(resolve, 5));
        const id = `wks_${host}_${created.length}`;
        const dir =
          options.source.kind === "directory" ? String(options.source.path) : path.join(root, `made-${created.length}`);
        await mkdir(dir, { recursive: true });
        workspaces.set(id, { id, dir, projectId: "prj_shop", background: options.background, metadata: options.metadata });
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
        archive: async (options?: { force?: boolean }) => {
          const busy = [...agents.values()].some((agent) => agent.workspaceId === id && running.has(agent.id));
          if (busy && !options?.force) return { archivedAt: null, warnings: [{ message: "1 agent is still running" }] };
          workspaces.delete(id);
          return { archivedAt: "2026-12-26T00:00:00Z" };
        },
        agents: {
          create: async (options: { labels: Record<string, string>; idempotencyKey?: string }) => {
            const key = options.idempotencyKey;
            if (key && (keys.get(key) ?? id) !== id) throw new Error("agent_request_key_conflict");
            if (key) keys.set(key, id);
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
        send: async (text: string, options?: { messageId?: string }) => {
          lastMessageId = options?.messageId;
          if (state.sendError) throw state.sendError;
          if (!agents.has(id)) throw new Error(`Unknown agent ${id}`);
          sent.push({ agentId: id, text, messageId: options?.messageId });
        },
        timeline: {
          refetch: async () => {
            if (state.arrived) return { entries: [{ messageId: lastMessageId }] };
            return { entries: [] };
          },
        },
      }),
      list: async () => ({
        entries: [...agents.values()].map((agent) => ({ agent: describeAgent(agent) })),
        pageInfo: { hasMore: false },
      }),
    },
  } as unknown as PaseoApi;
  return { newId: (n: number) => `wks_${host}_${n}`, paseo, created, sent, agents, running, workspaces, state };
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
  return findDesignPlace(paseo, await resolveRpcStorage(paseo, { storageKey }, config), slug);
}

async function start(paseo: PaseoApi, storageKey: string, input: { slug?: string; messageId?: string; provider?: string } = {}) {
  const storage = await resolveRpcStorage(paseo, { storageKey }, config);
  return startDesignChat(
    paseo,
    storage,
    config,
    { slug: "checkout", prompt: "Make it green", messageId: `msg-${(messages += 1)}`, ...input },
    { paseoHome },
  );
}

let messages = 0;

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

describe("a design whose workspace is gone", () => {
  test("opens without creating a workspace or a chat, and can be edited", async () => {
    const { storageKey, storageRoot } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    expect(await open(host.paseo, storageKey)).toEqual({ workspaceId: null, agentId: null, isOwnChat: false });
    expect(host.created).toHaveLength(0);
    expect(host.agents.size).toBe(0);

    const storage = await resolveRpcStorage(host.paseo, { storageKey }, config);
    expect(storage).toMatchObject({ storageRoot, readOnly: false, workspaceId: null });
    expect((await withProjectDirectory(host.paseo, storage, config)).workspaceRoot).toBe(projectRoot);
  });

  test("gets one worktree of its project with a chat when the first message is sent", async () => {
    const { storageKey, storageRoot } = await leftBehind(path.join(root, "deleted-worktree"), ["checkout", "cart"]);
    const host = fakeHost();

    const chat = await start(host.paseo, storageKey, { messageId: "msg_1" });

    expect(chat.workspaceId).toBe(host.newId(1));
    expect(host.created).toMatchObject([
      { title: "Title checkout", source: { kind: "worktree", cwd: projectRoot, projectId: "prj_shop", action: "branch-off" } },
    ]);
    expect(host.agents.get(chat.agentId)?.workspaceId).toBe(host.newId(1));
    expect(host.sent).toEqual([{ agentId: chat.agentId, text: "Make it green", messageId: "msg_1" }]);

    // The new workspace resolves to the same folder, so nothing was copied or left behind.
    const bound = await resolveRpcStorage(host.paseo, { workspaceId: host.newId(1) }, config);
    expect(bound.storageRoot).toBe(storageRoot);
    expect((await store.listSlugs(bound.storageRoot)).sort()).toEqual(["cart", "checkout"]);
    expect(await open(host.paseo, storageKey)).toEqual({ ...chat, isOwnChat: true });
  });

  test("does not open beside another design's chat just because they share the project's folder", async () => {
    const { storageKey, storageRoot } = await leftBehind(projectRoot, ["checkout", "cart"]);
    const host = fakeHost();
    const cart = await start(host.paseo, storageKey, { slug: "cart" });
    await store.updateCanvasMetadata(storageRoot, (canvas) => ({ ...canvas, workspaceId: cart.workspaceId }));
    expect(await open(host.paseo, storageKey, "cart")).toEqual({ ...cart, isOwnChat: true });
    expect(await open(host.paseo, storageKey, "checkout")).toEqual({ workspaceId: null, agentId: null, isOwnChat: false });
  });

  test("a message sent twice starts one chat", async () => {
    const { storageKey } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    const twice = { messageId: "msg-twice" };
    const [first, second] = await Promise.all([start(host.paseo, storageKey, twice), start(host.paseo, storageKey, twice)]);
    expect(second).toEqual(first);
    expect(await start(host.paseo, storageKey, twice)).toEqual(first);
    expect(host.created).toHaveLength(1);
    expect(host.sent).toHaveLength(1);

    host.workspaces.delete(first.workspaceId);
    expect((await start(host.paseo, storageKey, twice)).workspaceId).toBe(host.newId(2));
  });

  test("two messages sent at the same moment share one workspace, even when the first one fails", async () => {
    const { storageKey } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    const [first, second] = await Promise.all([start(host.paseo, storageKey), start(host.paseo, storageKey)]);
    expect(second).toEqual(first);
    expect(host.created).toHaveLength(1);
    expect(host.sent).toHaveLength(2);

    host.workspaces.clear();
    host.state.agentError = new Error("no credits");
    const settled = [start(host.paseo, storageKey), start(host.paseo, storageKey)].map((run) =>
      run.catch((error: Error) => {
        host.state.agentError = null;
        return error;
      }),
    );
    const results = await Promise.all(settled);
    const started = results.filter((result) => !(result instanceof Error));
    expect(started).toHaveLength(1);
    expect([...host.workspaces.keys()]).toEqual([started[0]!.workspaceId]);
  });

  test("a message that never reached a busy chat is not taken for sent", async () => {
    const { storageKey } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    const chat = await start(host.paseo, storageKey);
    host.running.add(chat.agentId);
    host.state.sendError = new Error("connection lost");
    const again = { messageId: "msg-busy" };
    await expect(start(host.paseo, storageKey, again)).rejects.toThrow(/could not be delivered/);

    host.state.sendError = null;
    expect(await start(host.paseo, storageKey, again)).toEqual(chat);
    expect(host.sent.at(-1)?.messageId).toBe("msg-busy");

    host.state.sendError = new Error("connection lost");
    const orphaned = { messageId: "msg-orphaned" };
    await expect(start(host.paseo, storageKey, orphaned)).rejects.toThrow(/could not be delivered/);
    host.agents.clear();
    host.workspaces.clear();
    host.state.sendError = null;
    expect((await start(host.paseo, storageKey, orphaned)).workspaceId).toBe(host.newId(2));
  });

  test("a failed start leaves a workspace alone that someone else began working in", async () => {
    const { storageKey } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    host.state.sendError = new Error("connection lost");
    const failing = start(host.paseo, storageKey);
    while (host.agents.size === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    host.agents.set("agt_mine", { id: "agt_mine", workspaceId: host.newId(1), archivedAt: null, labels: {} });
    await expect(failing).rejects.toThrow(/could not be delivered/);
    expect(host.workspaces.has(host.newId(1))).toBe(true);
  });

  test("a second message from the same page continues the chat unless another model was picked", async () => {
    const { storageKey } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    const first = await start(host.paseo, storageKey);
    expect(await start(host.paseo, storageKey)).toEqual(first);
    const other = await start(host.paseo, storageKey, { provider: "codex/gpt" });
    expect(other.workspaceId).toBe(first.workspaceId);
    expect(other.agentId).not.toBe(first.agentId);
    expect(host.created).toHaveLength(1);
  });

  test("starts in the original directory while it is still on disk", async () => {
    const oldDir = path.join(root, "kept-worktree");
    await mkdir(oldDir);
    const { storageKey } = await leftBehind(oldDir);
    const host = fakeHost();
    await start(host.paseo, storageKey);
    expect(host.created[0]!.source).toEqual({ kind: "directory", path: oldDir });
  });

  test("ignores a recorded directory that does not match the folder's own key", async () => {
    const { storageKey, storageRoot } = await leftBehind(path.join(root, "deleted-worktree"));
    const unrelated = path.join(root, "someone-elses-repo");
    await mkdir(unrelated);
    await store.updateCanvasMetadata(storageRoot, (c) => ({ ...c, workspaceRoot: unrelated, projectId: "prj_unknown" }));
    const host = fakeHost();
    const storage = await resolveRpcStorage(host.paseo, { storageKey }, config);
    expect((await withProjectDirectory(host.paseo, storage, config)).workspaceRoot).toBeNull();
    await start(host.paseo, storageKey);
    expect(host.created[0]!.source).toEqual({ kind: "managed_directory" });
  });

  test("is without a workspace again after that one is archived too", async () => {
    const { storageKey } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    const first = await start(host.paseo, storageKey);
    host.workspaces.delete(first.workspaceId);
    expect((await open(host.paseo, storageKey)).workspaceId).toBeNull();
    expect((await start(host.paseo, storageKey)).workspaceId).toBe(host.newId(2));
  });

  test("starts nothing when the host merely failed to answer", async () => {
    const { storageKey } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    host.state.lookupError = new Error("socket timed out");
    await expect(open(host.paseo, storageKey)).rejects.toThrow(/Try again/);
    await expect(start(host.paseo, storageKey)).rejects.toThrow(/Try again/);
    host.state.lookupError = null;
    host.state.projectsError = new Error("socket timed out");
    await expect(start(host.paseo, storageKey)).rejects.toThrow(/Try again/);
    expect(host.created).toHaveLength(0);
  });

  test("leaves nothing behind when no model is available", async () => {
    const { storageKey } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    host.state.models = [];
    await expect(start(host.paseo, storageKey)).rejects.toThrow(/No available AI model/);
    expect(host.created).toHaveLength(0);
  });

  test("takes the workspace away again when its chat cannot be started, and can be tried again", async () => {
    const { storageKey } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    host.state.agentError = new Error("no credits");
    await expect(start(host.paseo, storageKey, { messageId: "msg-retry" })).rejects.toThrow("no credits");
    expect(host.workspaces.size).toBe(0);
    expect((await open(host.paseo, storageKey)).workspaceId).toBeNull();

    host.state.agentError = null;
    expect((await start(host.paseo, storageKey, { messageId: "msg-retry" })).workspaceId).toBe(host.newId(2));
    expect(host.workspaces.size).toBe(1);
  });

  test("takes the workspace away when the message was refused, but not when it arrived after all", async () => {
    const { storageKey } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    host.state.sendError = new Error("connection lost");
    await expect(start(host.paseo, storageKey)).rejects.toThrow(/could not be delivered/);
    expect(host.workspaces.size).toBe(0);

    host.state.arrived = true;
    expect((await start(host.paseo, storageKey)).workspaceId).toBe(host.newId(2));
    expect(host.workspaces.size).toBe(1);
  });

  test("late work for the old workspace does not take the design back", async () => {
    const { storageKey, storageRoot } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    const { workspaceId } = await start(host.paseo, storageKey);
    await store.initCanvas(storageRoot, { workspaceId: "wks_old", workspaceRoot: path.join(root, "deleted-worktree") });
    expect((await store.readCanvasFileStrict(storageRoot))!.workspaceId).toBe(workspaceId);
  });

  test("the new workspace finds its designs when new ones are kept inside the project", async () => {
    const { storageKey, storageRoot } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    const { workspaceId } = await start(host.paseo, storageKey);
    const storage = await resolveRpcStorage(host.paseo, { workspaceId }, { ...config, storageMode: "workspace" });
    expect(storage.storageRoot).toBe(storageRoot);
  });

  test("catches up with its code in one hidden workspace, which is gone afterwards", async () => {
    const { storageKey, storageRoot } = await leftBehind(path.join(root, "deleted-worktree"));
    const host = fakeHost();
    const used: string[] = [];
    const sync = () =>
      withSyncWorkspace(host.paseo, projectRoot, async (workspaceId) => {
        used.push(workspaceId);
        await store.recordDesignUse(storageRoot, "checkout", { workspaceId, agentId: "agt_helper", at: Date.now(), changed: true });
        expect(await open(host.paseo, storageKey)).toEqual({ workspaceId: null, agentId: null, isOwnChat: false });
      });
    await Promise.all([sync(), sync()]);
    expect(used).toEqual([host.newId(1), host.newId(1)]);
    expect(host.created).toMatchObject([{ background: true, source: { kind: "directory", path: projectRoot } }]);
    // Left behind, it would keep a project with no other workspace out of the sidebar.
    expect(host.workspaces.size).toBe(0);

    const other = path.join(root, "other-project");
    const syncOther = (ms: number, directory: string) =>
      withSyncWorkspace(host.paseo, directory, () => new Promise((resolve) => setTimeout(resolve, ms)));
    await Promise.all([syncOther(0, projectRoot), syncOther(10, other)]);
    expect(host.workspaces.size).toBe(0);
  });

  test("the hidden workspace stays while a helper works in it, and goes at the end of its turn", async () => {
    const host = fakeHost();
    const workspaceId = await withSyncWorkspace(host.paseo, projectRoot, async (id) => {
      host.agents.set("agt_helper", { id: "agt_helper", workspaceId: id, archivedAt: null, labels: {} });
      host.running.add("agt_helper");
      return id;
    });
    expect(host.workspaces.has(workspaceId)).toBe(true);
    host.running.clear();
    await noteHelperTurnEnded(host.paseo, { workspaceId, background: true });
    expect(host.workspaces.has(workspaceId)).toBe(false);
  });

  test("the end of a hidden helper's turn leaves other workspaces alone", async () => {
    const host = fakeHost({ workspaces: [{ id: "wks_mine", dir: projectRoot, projectId: "prj_shop" }] });
    await noteHelperTurnEnded(host.paseo, { workspaceId: "wks_mine", background: true });
    expect(host.workspaces.has("wks_mine")).toBe(true);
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
  expect(await open(host.paseo, storageKey)).toEqual({ workspaceId: "wks_old", agentId: "agt_here", isOwnChat: false });

  await store.rememberDesignAgent(storageRoot, "checkout", "agt_foreign");
  expect((await open(host.paseo, storageKey)).agentId).toBe("agt_here");
  expect(host.created).toHaveLength(0);
});

test("a long design history finds the most recent live workspace from one complete directory", async () => {
  const dir = path.join(root, "recent");
  await mkdir(dir);
  const { storageRoot, storageKey } = await leftBehind(dir);
  const host = fakeHost({ workspaces: ["wks_1", "wks_4"].map((id) => ({ id, dir, projectId: "prj_shop" })) });
  await store.updateCanvasMetadata(storageRoot, (canvas) => ({
    ...canvas,
    workspaces: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [
      `wks_${i}`, { at: i + 1, designs: { checkout: { firstAt: 1, lastAt: i + 1 } } },
    ])),
  }));
  const storage = await resolveRpcStorage(host.paseo, { storageKey }, config);
  let reads = 0;
  const directory = host.paseo.workspaces;
  const paseo = { ...host.paseo, workspaces: {
    list: () => { reads++; return directory.list({}); },
    ref: () => { throw new Error("Unexpected per-workspace probe"); },
  } } as unknown as PaseoApi;
  expect((await findDesignPlace(paseo, storage, "checkout")).workspaceId).toBe("wks_4");
  expect(reads).toBe(1);
  const partial = { workspaces: { list: async () => ({ entries: [], pageInfo: { hasMore: true } }) } } as unknown as PaseoApi;
  await expect(findDesignPlace(partial, storage, "checkout")).rejects.toThrow("did not answer");
});
