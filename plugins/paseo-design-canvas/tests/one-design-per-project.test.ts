import { execFileSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { onCanvasEvent, recentChanges, watchDesigns } from "../server/events";
import { readSyncHealth } from "../server/github-sync";
import { registerHandlers } from "../server/handlers";
import { externalStorageKey, normalizeWorkspacePath, projectRootOf } from "../server/paths";
import * as store from "../server/store";
import { createDesignTools } from "../server/tools";
import { keepBetweenTurns } from "../server/turn-history";
import { noteTurnEnded, noteTurnStarted } from "../server/working-agents";
import { canvasPresence } from "../shared/events";
import type { CanvasEvent } from "../shared/events";
import {
  deleteDesign,
  type DesignVersion,
  getDesign,
  initCanvas,
  listDesigns,
  listDesignVersions,
  restoreDesignVersion,
  usesCanvas,
} from "../shared/rpc";
import { DEFAULT_DESIGN_CANVAS_CONFIG } from "../shared/settings";

const previousHome = process.env.PASEO_HOME;
const config = { ...DEFAULT_DESIGN_CANVAS_CONFIG, githubSyncMode: "off" as const };
let root: string;
let storageBase: string;
let projectRoot: string;
let worktrees: Record<string, string>;
let events: CanvasEvent[];
let cleanups: Array<() => void>;
/** Workspace IDs are unique on a real host, and what is known about one is remembered. */
let first: string;
let second: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dc-one-design-"));
  process.env.PASEO_HOME = path.join(root, "home");
  storageBase = path.join(root, "home", "design-canvas");
  projectRoot = path.join(root, "shop");
  await mkdir(projectRoot, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { cwd: projectRoot });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  [first, second] = [`wks_${path.basename(root)}_1`, `wks_${path.basename(root)}_2`];
  worktrees = { [first]: path.join(root, "one"), [second]: path.join(root, "two") };
  for (const [id, dir] of Object.entries(worktrees)) git("worktree", "add", "-q", "-b", id, dir);
  events = [];
  cleanups = [onCanvasEvent((event) => events.push(event))];
});

afterEach(async () => {
  for (const cleanup of cleanups) cleanup();
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(root, { recursive: true, force: true });
});

function project() {
  const titles = new Map<string, string>();
  const toolCalls = new Map<string, Array<{ type: "tool_call"; name: string; detail: Record<string, unknown> }>>();
  let at = Date.now();
  const nextAt = () => (at = Math.max(at, Date.now()) + 1_000);
  const describeWorkspace = (id: string) => ({
    id,
    name: path.basename(worktrees[id]!),
    workspaceDirectory: worktrees[id],
    projectId: "prj_shop",
    projectDisplayName: "Shop",
    projectRootPath: projectRoot,
    projectKind: "git",
    archivingAt: null,
  });
  const paseo = {
    projects: { list: async () => ({ projects: [{ projectId: "prj_shop", projectRootPath: projectRoot, projectKind: "git" }] }) },
    workspaces: {
      list: async () => ({ entries: Object.keys(worktrees).map(describeWorkspace), pageInfo: { hasMore: false } }),
      ref: (id: string) => ({ id, directory: worktrees[id], refresh: async () => describeWorkspace(id) }),
    },
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      ref: (id: string) => ({
        refresh: async () => (titles.has(id) ? { agent: { title: titles.get(id) } } : null),
        timeline: { refetch: async () => ({ entries: (toolCalls.get(id) ?? []).map((item) => ({ turnId: "turn_1", item })) }) },
      }),
    },
  };
  const options = { getConfig: () => config, getReadyConfig: async () => config };
  const tools = createDesignTools(options);
  const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
  registerHandlers(
    { handle: (rpc: { name: string }, handler: never) => void handlers.set(rpc.name, handler) } as never,
    options,
  );
  return {
    titles,
    toolCalls,
    async writePage(page: string, text: string) {
      await writeFile(page, `<!doctype html><p>${text}</p>`);
      const savedAt = nextAt();
      await utimes(page, savedAt / 1_000, savedAt / 1_000);
      return savedAt;
    },
    watch: async (workspaceIds: string[]) => {
      const rows: string[][] = [];
      const updates = new EventEmitter();
      const controller = new AbortController();
      const stop = await handlers.get(canvasPresence.name)!({ workspaceIds }, {
        paseo, signal: controller.signal,
        push: async ({ active }: { active: string[] }) => {
          rows.push(active);
          updates.emit("presence");
        },
      });
      cleanups.push(() => { controller.abort(); stop(); });
      return {
        rows,
        async waitForActiveCount(count: number) {
          const signal = AbortSignal.timeout(2_000);
          while (rows.at(-1)?.length !== count) await once(updates, "presence", { signal });
          return rows.at(-1);
        },
      };
    },
    /** Starts an agent's turn in a workspace and returns what ends it. */
    turn: async (workspaceId: string, id = `agt_${workspaceId}`) => {
      const agent = { id, workspaceId, cwd: worktrees[workspaceId]!, title: `Chat ${id}`, background: false };
      noteTurnStarted(agent, nextAt());
      await keepBetweenTurns(paseo as never, agent, "turn_1", async () => config);
      return async (configReady?: Promise<void>) => {
        noteTurnEnded(agent, nextAt());
        await keepBetweenTurns(paseo as never, agent, "turn_1", async () => {
          await configReady;
          return config;
        });
      };
    },
    tool: async (workspaceId: string, name: string, input: unknown) => {
      const tool = tools.find((item) => item.name === name)!;
      const agent = { id: `agt_${workspaceId}`, workspaceId, cwd: worktrees[workspaceId], provider: "codex", title: "Chat" };
      const context = { agent, paseo, signal: new AbortController().signal } as unknown as AgentToolContext;
      return (await tool.execute(tool.input.parse(input), context)) as { text: string; isError?: boolean };
    },
    call: async <T>(rpc: { name: string }, input: unknown) => (await handlers.get(rpc.name)!(input, { paseo })) as T,
  };
}

const checkout = { slug: "checkout", title: "Checkout", kind: "prototype", artboards: [{ id: "main", title: "Main", width: 800 }] };
const changedIn = () => events.flatMap((event) => (event.type === "changed" ? [event.change.workspaceId] : []));
async function foldersWith(slug: string): Promise<string[]> {
  const folders = (await readdir(storageBase)).map((key) => path.join(storageBase, key));
  const has = await Promise.all(folders.map(async (folder) => (await readdir(folder)).includes(slug)));
  return folders.filter((_, index) => has[index]);
}

describe("a design belongs to the project, not to the task that made it", () => {
  test("an open composer learns of first use, including in a shared project, without polling agents", async () => {
    const { watch, call, tool } = project();
    const { waitForActiveCount } = await watch([first, second]);
    const waitFor = async (active: string[]) => {
      expect((await waitForActiveCount(active.length))?.toSorted()).toEqual(active.toSorted());
    };
    await waitFor([]);
    await call(initCanvas, { workspaceId: first });
    await waitFor([first]);
    expect((await tool(second, "design_create", checkout)).isError ?? false).toBe(false);
    await waitFor([first, second]);
    const reopened = await watch([second]);
    await reopened.waitForActiveCount(1);
    expect(reopened.rows).toEqual([[second]]);
  });

  test("a second task sees, changes and cannot duplicate it", async () => {
    const { tool, call } = project();
    expect((await tool(first, "design_create", checkout)).isError ?? false).toBe(false);
    expect(await call(usesCanvas, { workspaceId: second })).toMatchObject({ initialized: false });

    expect((await tool(second, "design_list", {})).text).toContain("checkout");
    const again = await tool(second, "design_create", checkout);
    expect(again.isError).toBe(true);
    expect(again.text).toContain("already exists in this project");

    const folders = await foldersWith("checkout");
    expect(folders).toHaveLength(1);
    await writeFile(path.join(folders[0]!, "checkout", "main.html"), "<!doctype html><p>changed</p>");
    for (const workspaceId of [first, second]) {
      const { designs } = await call<{ designs: Array<{ slug: string }> }>(listDesigns, { workspaceId });
      expect(designs.map(({ slug }) => slug)).toEqual(["checkout"]);
      const view = await call<{ artboards: Array<{ html: string }> }>(getDesign, { workspaceId, slug: "checkout" });
      expect(view.artboards[0]!.html).toContain("changed");
    }
  });

  test("a design names who made it, which another agent's later visit does not change", async () => {
    const { tool, call } = project();
    await tool(first, "design_create", checkout);
    await tool(first, "design_create", { ...checkout, slug: "ordered", madeWith: "claude" });
    await call(getDesign, { workspaceId: second, slug: "ordered" });
    const { designs } = await call<{ designs: Array<{ slug: string; madeWith?: string }> }>(listDesigns, { workspaceId: second });
    expect(Object.fromEntries(designs.map(({ slug, madeWith }) => [slug, madeWith]))).toEqual({ checkout: "codex", ordered: "claude" });
  });

  test("a worktree Paseo recorded as a project of its own still belongs to the repository", async () => {
    const [worktree, repository] = await Promise.all([worktrees[second]!, projectRoot].map(normalizeWorkspacePath));
    expect(await projectRootOf(worktree!, worktree)).toBe(repository!);
    expect(await projectRootOf(path.join(worktree!, "app"), path.join(worktree!, "app"))).toBe(path.join(repository!, "app"));
  });

  test("two tasks creating the same name at once end up with one design", async () => {
    const { tool } = project();
    const results = await Promise.all([first, second].map((id) => tool(id, "design_create", checkout)));
    expect(results.filter(({ isError }) => isError)).toHaveLength(1);
    expect(await foldersWith("checkout")).toHaveLength(1);
  });

  test("a file change opens only beside the task whose agent is working on it", async () => {
    const { tool } = project();
    // Written by hand, as agents do: what the plugin itself writes is not taken for an agent's work.
    const folder = path.join(storageBase, externalStorageKey(await normalizeWorkspacePath(projectRoot)));
    await store.initCanvas(folder, { workspaceId: null, workspaceRoot: projectRoot, projectId: "prj_shop", projectRootPath: projectRoot });
    const page = path.join(folder, "atlas", "main.html");
    await mkdir(path.dirname(page));
    await writeFile(page, "<!doctype html><p>first</p>");
    const artboards = [{ id: "main", title: "Main", file: "main.html", width: 800 }];
    await writeFile(path.join(folder, "atlas", "design.json"), JSON.stringify({ version: 1, title: "Atlas", kind: "prototype", artboards }));
    for (const workspaceId of [first, second]) {
      expect((await tool(workspaceId, "design_read", { slug: "atlas" })).text).toContain("Atlas");
    }
    const signal = AbortSignal.timeout(15_000);
    const home = new EventEmitter();
    const stopEvents = onCanvasEvent((event) => {
      if (event.type === "home") home.emit("updated");
    });
    const stopWatcher = watchDesigns(config);
    try {
      // A real storage-root event confirms the async watcher connection before the first edit.
      let ready = false;
      const stopMembership = store.onCanvasMembershipChange(() => { ready = true; });
      try {
        while (!ready) {
          await writeFile(path.join(storageBase, "watch-ready"), "");
          await setImmediate(undefined, { signal });
        }
      } finally {
        stopMembership();
      }
      const write = async (text: string) => {
        events.length = 0;
        // Let the real watcher settle each edit. Advancing a fake clock can leave consecutive
        // writes close enough for Bun on Linux to coalesce their file notifications.
        await Promise.all([
          once(home, "updated", { signal }),
          appendFile(page, `<p>${text}</p>`),
        ]);
      };

      await write("nobody is working, both used it just now");
      expect(changedIn()).toEqual([]);
      expect(events).toContainEqual({ type: "home" });

      noteTurnStarted({ id: "agt_second", workspaceId: second, cwd: worktrees[second]! });
      await write("the second task edits");
      noteTurnEnded({ id: "agt_second" }, 0);
      expect(changedIn()).toEqual([second]);

      // A task that never used the design tools before is still the one that is writing.
      const third = `${second}_new`;
      noteTurnStarted({ id: "agt_third", workspaceId: third, cwd: projectRoot });
      await write("a new task edits");
      noteTurnEnded({ id: "agt_third" }, 0);
      expect(changedIn()).toEqual([third]);
      const recent = await recentChanges(config);
      expect(recent.map((change) => change.workspaceId)).toEqual([second, third]);
      expect(await recentChanges(config, Date.now() + 4 * 86_400_000)).toEqual([]);
    } finally {
      stopWatcher();
      stopEvents();
    }
  }, 15_000);

  test("archive failure stays visible after local trash and clears after a successful archive", async () => {
    const { tool, call } = project();
    execFileSync("git", ["remote", "add", "origin", "https://github.com/example/shop.git"], { cwd: projectRoot });
    const catalog = path.join(storageBase, "home-catalog.json");
    const input = { workspaceId: first, slug: "checkout" };
    await tool(first, "design_create", checkout);
    await mkdir(catalog);
    await call(deleteDesign, input);
    expect((await readSyncHealth("example/shop")).archiveSyncLastError).toBe("archive_sync_failed");
    expect(await foldersWith("checkout")).toEqual([]);
    await rm(catalog, { recursive: true });
    await tool(first, "design_create", checkout);
    await call(deleteDesign, input);
    expect((await readSyncHealth("example/shop")).archiveSyncLastError).toBeNull();
  });

  test("copies left from before are one design: the newest shows, the other is history, deleting removes both", async () => {
    const { tool, call } = project();
    await tool(first, "design_create", checkout);
    const current = (await foldersWith("checkout"))[0]!;
    const manifest = JSON.parse(await readFile(path.join(current, "checkout", "design.json"), "utf8")) as object;
    const older = path.join(storageBase, "two-0123456789");
    await store.initCanvas(older, { workspaceId: second, workspaceRoot: worktrees[second], projectId: "prj_shop", projectRootPath: projectRoot });
    await mkdir(path.join(older, "checkout"));
    await writeFile(path.join(older, "checkout", "main.html"), "<!doctype html><p>before</p>");
    await writeFile(path.join(older, "checkout", "design.json"), JSON.stringify(manifest));
    const past = new Date(Date.now() - 60_000);
    for (const file of ["main.html", "design.json"]) await utimes(path.join(older, "checkout", file), past, past);

    const input = { workspaceId: second, slug: "checkout" };
    const html = async () => (await call<{ artboards: Array<{ html: string }> }>(getDesign, input)).artboards[0]!.html;
    expect(await html()).toContain("Placeholder");

    const { versions } = await call<{ versions: DesignVersion[] }>(listDesignVersions, input);
    expect(versions).toHaveLength(1);
    await call(restoreDesignVersion, { ...input, versionId: versions[0]!.id });
    expect(await html()).toContain("before");
    // Going back is itself undoable.
    const after = await call<{ versions: DesignVersion[] }>(listDesignVersions, input);
    await call(restoreDesignVersion, { ...input, versionId: after.versions[0]!.id });
    expect(await html()).toContain("Placeholder");

    await call(deleteDesign, input);
    expect(await foldersWith("checkout")).toEqual([]);
  });

  test("designs a repository keeps itself stay visible after another task starts the project's folder", async () => {
    const { tool, call } = project();
    const inRepository = path.join(worktrees[first]!, "design");
    await store.initCanvas(inRepository, { workspaceId: first });
    await mkdir(path.join(inRepository, "own"));
    await writeFile(path.join(inRepository, "own", "main.html"), "<!doctype html><p>own</p>");
    const artboards = [{ id: "main", title: "Main", file: "main.html", width: 800 }];
    await writeFile(path.join(inRepository, "own", "design.json"), JSON.stringify({ version: 1, title: "Own", kind: "prototype", artboards }));

    expect((await tool(second, "design_create", checkout)).isError ?? false).toBe(false);
    const { designs } = await call<{ designs: Array<{ slug: string }> }>(listDesigns, { workspaceId: first });
    expect(designs.map(({ slug }) => slug)).toContain("own");
  });

  test("each round of agent work can be undone, however many files it wrote and whoever else is working", async () => {
    const { tool, turn, call, writePage } = project();
    await tool(first, "design_create", checkout);
    const page = path.join((await foldersWith("checkout"))[0]!, "checkout", "main.html");
    const input = { workspaceId: second, slug: "checkout" };
    const write = (text: string) => writePage(page, text);
    const older = async () => (await call<{ versions: DesignVersion[] }>(listDesignVersions, input)).versions;

    await write("round 0");
    await (await turn(first))();
    expect(await older()).toEqual([]);

    const endFirst = await turn(first);
    const savedAt = await write("round 1, half done");
    await store.recordDesignUse(path.dirname(path.dirname(page)), "checkout", { workspaceId: first, at: savedAt, changed: true });
    const endHelper = await turn(second, "agt_helper");
    await write("round 1");
    await endHelper();
    await endFirst();
    expect(await older()).toHaveLength(1);

    // The first task only looks at the design now, so the second one's round counts on its own.
    const endOther = await turn(first);
    await tool(first, "design_read", { slug: "checkout" });
    const endSecond = await turn(second);
    await write("round 2");
    await endSecond();
    await endOther();
    const versions = await older();
    expect(versions).toHaveLength(2);
    await call(restoreDesignVersion, { ...input, versionId: versions[1]!.id });
    expect(await readFile(page, "utf8")).toContain("round 0");
  });

  test("a version says which chat made it, and only when that chat shows it wrote the design", async () => {
    const { tool, turn, call, titles, toolCalls, writePage } = project();
    await tool(first, "design_create", checkout);
    const page = path.join((await foldersWith("checkout"))[0]!, "checkout", "main.html");
    const [writer, reader] = [`agt_${first}`, `agt_${second}`];
    const edited = (filePath: string) => ({ type: "tool_call" as const, name: "Edit", detail: { type: "edit", filePath } });
    const round = async (text: string) => {
      const ends = [await turn(second), await turn(first)];
      await writePage(page, text);
      for (const end of ends) await end();
    };
    toolCalls.set(reader, [
      { type: "tool_call", name: "Read", detail: { type: "read", filePath: page } },
      { type: "tool_call", name: "Bash", detail: { type: "shell", command: "ls", output: page } },
      edited("/elsewhere/checkout.html"),
    ]);

    toolCalls.set(writer, [edited(page)]);
    await round("by the writer");
    toolCalls.set(writer, []);
    await round("by nobody known");
    toolCalls.set(writer, [{ type: "tool_call", name: "Bash", detail: { type: "shell", command: `cd ${path.dirname(page)} && sed -i s/a/b/ main.html` } }]);
    await round("by a command");

    const listed = () => call<{ current: DesignVersion; versions: DesignVersion[] }>(listDesignVersions, { workspaceId: first, slug: "checkout" });
    const chat = (title: string) => ({ kind: "chat", title });
    const { current, versions } = await listed();
    expect(current.madeBy).toEqual(chat(`Chat ${writer}`) as never);
    expect(versions.slice(0, 2).map(({ madeBy }) => madeBy)).toEqual([undefined, chat(`Chat ${writer}`) as never]);
    titles.set(writer, "Renamed since");
    expect((await listed()).current.madeBy).toEqual(chat("Renamed since") as never);
  });

  test("a turn that starts writing before the end of the last one was handled does not leave a half-done version", async () => {
    const { tool, turn, call, writePage } = project();
    await tool(first, "design_create", checkout);
    const page = path.join((await foldersWith("checkout"))[0]!, "checkout", "main.html");
    await writePage(page, "round 0");
    const end = await turn(first);
    const nextWrite = Promise.withResolvers<void>();
    const ending = end(nextWrite.promise);
    const finishNext = await turn(second);
    await writePage(page, "half done");
    nextWrite.resolve();
    await ending;
    await writePage(page, "round 1");
    await finishNext();
    const input = { workspaceId: first, slug: "checkout" };
    const { versions } = await call<{ versions: DesignVersion[] }>(listDesignVersions, input);
    expect(versions).toHaveLength(1);
    await call(restoreDesignVersion, { ...input, versionId: versions.at(-1)!.id });
    expect(await readFile(page, "utf8")).toContain("round 0");
  });
});
