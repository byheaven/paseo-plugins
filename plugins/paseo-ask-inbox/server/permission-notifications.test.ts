import type { PluginServerContext } from "@getpaseo/plugin/server";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { setImmediate } from "node:timers/promises";
import contribute from "../index.server.ts";
import { inboxSnapshotRpc } from "../shared/rpc.ts";

function session(id: string, parentAgentId: string | null = null) {
  const agent = {
    id, parentAgentId, provider: "codex", workspaceId: null, status: "running",
    cwd: "/work", title: id, background: false, archivedAt: null,
    labels: {} as Record<string, string>,
    metadata: {} as Record<string, unknown>,
    pendingPermissions: [] as { id: string; kind: string; name: string }[],
  };
  return { agent, refresh: async (): Promise<unknown> => ({ agent }) };
}

type Session = ReturnType<typeof session>;

async function withInbox(
  sessions: Session[],
  run: (inbox: ReturnType<typeof startInbox>) => Promise<void>,
) {
  const previous = process.env.PASEO_HOME;
  const home = await mkdtemp(join(tmpdir(), "inbox-permissions-"));
  process.env.PASEO_HOME = home;
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const inbox = startInbox(sessions);
  try {
    await run(inbox);
  } finally {
    inbox.stop();
    mock.timers.reset();
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
}

function startInbox(sessions: Session[]) {
  type Handler = (event: unknown, context: unknown) => Promise<unknown>;
  const notifications: string[] = [];
  const hooks = new Map<string, Handler>();
  const context = {
    paseo: {
      hosts: { list: async () => ({ self: { serverId: "local" } }) },
      agents: {
        ref: (id: string) => sessions.find(s => s.agent.id === id)!,
        list: async () => ({ entries: sessions, pageInfo: { hasMore: false } }),
      },
    },
  };
  let snapshot: Handler;
  const server: Partial<PluginServerContext> = {
    handle(contract, handler) {
      if (contract.name === inboxSnapshotRpc.name) snapshot = handler as Handler;
    },
    addHook(name, handler) {
      hooks.set(name, handler as Handler);
      return () => hooks.delete(name);
    },
    notifications: {
      async send({ key }) {
        assert.ok(key);
        notifications.push(key);
        return { status: "sent", notificationId: key };
      },
    },
  };
  const stop = contribute(server as PluginServerContext);
  // Paseo sends the parent and metadata in the hook. Schedule labels require a live read.
  const emit = (name: string, { agent: { labels, pendingPermissions, ...agent } }: Session, data = {}) =>
    hooks.get(name)!({ agent, ...data }, context);
  return {
    notifications, stop, emit,
    async approvals() {
      const page = inboxSnapshotRpc.output.parse(await snapshot({ refresh: true }, context));
      return page.items.flatMap(item => item.kind === "permission" ? [item.requestId] : []);
    },
    request(s: Session, id: string, kind = "tool") {
      const request = { id, kind, name: "read" };
      if (!s.agent.pendingPermissions.some(p => p.id === id)) s.agent.pendingPermissions.push(request);
      return emit("agent.permission.before", s, { request });
    },
    resolve: (s: Session, requestId: string) =>
      emit("agent.permission.after", s, { requestId, resolution: { behavior: "allow" } }),
    async advance(ms: number) {
      mock.timers.tick(ms);
      await setImmediate();
    },
  };
}

test("dispatched approvals stay actionable while the router settles, then only a pending request alerts", async () => {
  const child = session("child", "owner");
  await withInbox([child], async inbox => {
    const ids = ["first", "second", "third", "needs-user"];
    await Promise.all(ids.map(id => inbox.request(child, id)));
    assert.deepEqual((await inbox.approvals()).sort(), ids.sort());
    await inbox.advance(3_500);
    assert.deepEqual(inbox.notifications, []);

    // An after hook can beat a stale snapshot, or be missed while the plugin reloads.
    await inbox.resolve(child, "first");
    child.agent.pendingPermissions = child.agent.pendingPermissions.filter(p => p.id !== "second");
    await inbox.request(child, "needs-user");
    let finish!: () => void;
    const read = new Promise<void>(resolve => { finish = resolve; });
    child.refresh = async () => {
      const snapshot = structuredClone(child.agent);
      await read;
      return { agent: snapshot };
    };
    await inbox.advance(16_500);
    await inbox.resolve(child, "third");
    finish();
    await inbox.advance(0);
    assert.deepEqual(inbox.notifications, ["ask-perm:child:needs-user"]);
    await inbox.advance(20_000);
    assert.equal(inbox.notifications.length, 1);
  });
});

test("manual approvals, guard opt-outs and native questions notify immediately", async () => {
  const manual = session("manual");
  const unknown = session("unknown");
  unknown.refresh = async () => { throw new Error("offline"); };
  const label = session("label", "owner");
  label.agent.labels["smart-router.keep-mode"] = "true";
  const metadata = session("metadata", "owner");
  metadata.agent.metadata["smart-router.keepMode"] = true;
  metadata.refresh = async () => ({ agent: { ...metadata.agent, metadata: {} } });
  const child = session("child", "owner");
  await withInbox([manual, unknown, label, metadata, child], async inbox => {
    for (const s of [manual, unknown, label, metadata]) await inbox.request(s, "p");
    await inbox.request(child, "q", "question");
    assert.deepEqual(inbox.notifications, [
      "ask-perm:manual:p", "ask-perm:unknown:p", "ask-perm:label:p",
      "ask-perm:metadata:p", "ask-native:child:q",
    ]);
  });
});

test("scheduled and delegated alerts survive read failures unless resolved, closed or archived", async () => {
  const scheduled = session("scheduled");
  scheduled.agent.labels["paseo.schedule-id"] = "job";
  const run = session("run");
  run.agent.labels["paseo.schedule-run"] = "1";
  const delegated = session("delegated");
  delegated.agent.metadata["personal-assistants.delegation-task-id"] = "task";
  const lateParent = session("late-parent");
  lateParent.refresh = async () => ({
    agent: { ...lateParent.agent, parentAgentId: "owner", pendingPermissions: [] },
  });
  const closed = session("closed", "owner");
  const archived = session("archived", "owner");
  const resolved = session("resolved", "owner");
  const sessions = [scheduled, run, delegated, lateParent, closed, archived, resolved];
  await withInbox(sessions, async inbox => {
    for (const s of sessions) await inbox.request(s, "same");
    assert.deepEqual(inbox.notifications, []);
    for (const s of sessions) s.refresh = async () => { throw new Error("offline"); };
    run.refresh = async () => null;
    delegated.refresh = async () => ({ agent: { id: "delegated" } });
    lateParent.refresh = async () => ({ agent: lateParent.agent });
    await inbox.resolve(resolved, "same");
    await inbox.emit("agent.close.after", closed);
    await inbox.emit("agent.archive.after", archived);
    await inbox.advance(20_000);
    assert.deepEqual(inbox.notifications.sort(), [
      "ask-perm:delegated:same", "ask-perm:late-parent:same",
      "ask-perm:run:same", "ask-perm:scheduled:same",
    ]);
  });
});

test("resolution during the first read and plugin shutdown during a recheck prevent stale pushes", async () => {
  const child = session("child", "owner");
  await withInbox([child], async inbox => {
    let finish!: () => void;
    const read = new Promise<void>(resolve => { finish = resolve; });
    const refresh = child.refresh;
    child.refresh = async () => { await read; return refresh(); };
    const first = inbox.request(child, "first");
    await inbox.resolve(child, "first");
    finish();
    await first;
    await inbox.advance(20_000);
    assert.deepEqual(inbox.notifications, []);
    await inbox.request(child, "second");
    await inbox.advance(5_000);
    await inbox.request(child, "third");
    const recheck = new Promise<void>(resolve => { finish = resolve; });
    child.refresh = async () => { await recheck; return refresh(); };
    await inbox.advance(15_000);
    inbox.stop();
    finish();
    await inbox.advance(20_000);
    assert.deepEqual(inbox.notifications, []);
  });
});

test("a live resolution can beat the after hook even for immediate alerts", async () => {
  const manual = session("manual");
  manual.refresh = async () => ({ agent: { ...manual.agent, pendingPermissions: [] } });
  await withInbox([manual], async inbox => {
    await inbox.request(manual, "gone");
    await inbox.request(manual, "answered", "question");
    assert.deepEqual(inbox.notifications, []);
  });
});
