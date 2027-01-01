import type { PluginServerContext } from "@getpaseo/plugin/server";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { setImmediate } from "node:timers/promises";
import contribute from "../index.server.ts";
import type { AskToolLaunch } from "./ask-tool.ts";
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
  const home = await mkdtemp(join(tmpdir(), "inbox-hooks-"));
  process.env.PASEO_HOME = home;
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const inbox = startInbox(sessions);
  try {
    await run(inbox);
  } finally {
    await inbox.stop();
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
  const eventObservers = new Set<{ snapshot?: () => void; update?: (msg: unknown) => void }>();
  const context = {
    paseo: {
      hosts: { list: async () => ({ self: { serverId: "local" } }) },
      agents: {
        ref: (id: string) => sessions.find(s => s.agent.id === id)!,
        list: async () => ({ entries: sessions, pageInfo: { hasMore: false } }),
      },
      observeEvents: () => ({
        ready: Promise.resolve({}),
        subscribe: (obs: { snapshot?: () => void; update?: (msg: unknown) => void }) => {
          eventObservers.add(obs);
          return () => {
            eventObservers.delete(obs);
          };
        },
        release: async () => {
          eventObservers.clear();
        },
      }),
    },
  };
  let snapshot: Handler;
  const server: Partial<PluginServerContext> = {
    host: { id: "local", label: "local" },
    paseo: context.paseo as never,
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
    async created(request: AskToolLaunch, servers: AskToolLaunch["mcpServers"] = {}): Promise<AskToolLaunch> {
      const { provider, cwd, metadata, workspaceId } = request;
      const create = hooks.get("agent.create.before");
      const created = await create?.({ request: { config: { provider, cwd, mcpServers: servers }, metadata, workspaceId } }, context);
      return { ...request, metadata: (created as { metadata?: AskToolLaunch["metadata"] })?.metadata ?? metadata };
    },
    async open(request: AskToolLaunch) {
      const result = await hooks.get("agent.open.before")!({ request }, context);
      return (result ?? request) as AskToolLaunch;
    },
    async approvals() {
      const page = inboxSnapshotRpc.output.parse(await snapshot({ refresh: true }, context));
      return page.items.flatMap(item => item.kind === "permission" ? [item.requestId] : []);
    },
    async request(s: Session, id: string, kind = "tool") {
      const request = { id, kind, name: "read" };
      if (!s.agent.pendingPermissions.some(p => p.id === id)) s.agent.pendingPermissions.push(request);
      assert.equal(hooks.has("agent.permission.before"), false);
      for (const obs of eventObservers) {
        obs.update?.({ type: "agent_permission_request", payload: { agentId: s.agent.id, request } });
      }
      // Flush async observer -> refresh -> snapshot -> notifications.send chain.
      for (let i = 0; i < 4; i++) await setImmediate();
    },
    emitSnapshot() {
      for (const obs of eventObservers) obs.snapshot?.();
    },
    emitResolvedEvent(s: Session, requestId: string) {
      for (const obs of eventObservers) {
        obs.update?.({
          type: "agent_permission_resolved",
          payload: { agentId: s.agent.id, requestId, resolution: { behavior: "allow" } },
        });
      }
    },
    resolve: (s: Session, requestId: string) =>
      emit("agent.permission.after", s, { requestId, resolution: { behavior: "allow" } }),
    async advance(ms: number) {
      mock.timers.tick(ms);
      await setImmediate();
    },
  };
}

const capabilities = { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true };
const launch = {
  agentId: "digest", workspaceId: "reading", cwd: "/project", title: null,
  provider: "better-paseo-antigravity", purpose: "interactive", reason: "create",
  background: false, metadata: {}, labels: {}, tools: [], env: {}, mcpServers: {},
  capabilities, appendSystemPrompt: ["Existing instructions"],
} satisfies AskToolLaunch;

test("a fresh chat can discover its decision tool before loading the tool schema", async () => {
  await withInbox([], async inbox => {
    for (const request of [
      { ...launch, labels: { "paseo.schedule-id": "weekly", "paseo.schedule-run": "run" } },
      { ...launch, provider: "claude", appendSystemPrompt: undefined },
      { ...launch, provider: "better-paseo-antigravity-alt", capabilities: { ...capabilities, disabledTools: ["other"] } },
    ]) {
      const session = await inbox.created(request);
      const opened = await inbox.open(session);
      const tool = opened.tools.find(tool => tool.name === "ask_user_async");
      assert.ok(tool);
      assert.match(tool.description ?? "", /reframing option inside the main direction question/i);
      assert.match(tool.description ?? "", /never a separate standalone question/i);
      assert.match(tool.description ?? "", /spinOffTopic/i);
      assert.match(tool.description ?? "", /never call ask_user_async solely/i);
      const basePrompts = request.appendSystemPrompt ?? [];
      const prompts = opened.appendSystemPrompt ?? [];
      assert.deepEqual(prompts.slice(0, basePrompts.length), basePrompts);
      const addedPrompts = prompts.slice(basePrompts.length);
      assert.ok(addedPrompts.some(entry => entry.includes(tool.name)));
      const isScheduled = Boolean(request.labels["paseo.schedule-id"]);
      assert.equal(
        addedPrompts.some(entry => entry.includes("set_schedule_outcome")),
        isScheduled,
      );
      assert.equal(addedPrompts.length, isScheduled ? 2 : 1);
      const again = await inbox.open({ ...session, appendSystemPrompt: prompts });
      assert.deepEqual(again.appendSystemPrompt, prompts);
    }
  });
});

test("reload and resume keep both new and pre-upgrade prompt snapshots stable", async () => {
  await withInbox([], async inbox => {
    for (const provider of ["better-paseo-antigravity", "claude"]) {
      const legacy = { ...launch, provider, metadata: { existing: true } };
      const fresh = await inbox.created(legacy);
      assert.equal(fresh.metadata.existing, true);
      const initial = await inbox.open(fresh);
      assert.notDeepEqual(initial.appendSystemPrompt, legacy.appendSystemPrompt);
      for (const reason of ["refresh", "resume"] as const) {
        assert.deepEqual((await inbox.open({ ...fresh, reason })).appendSystemPrompt, initial.appendSystemPrompt);
        assert.deepEqual((await inbox.open({ ...legacy, reason })).appendSystemPrompt, legacy.appendSystemPrompt);
      }
    }
  });
});

test("decision guidance respects visibility, delivery policy and existing sessions", async () => {
  await withInbox([], async inbox => {
    const variants: Partial<AskToolLaunch>[] = [
      { purpose: "history" }, { background: true },
      { background: true, metadata: { "bot-identity.id": "resident" } },
      { metadata: { "bot-identity.id": "worker", "bot-identity.role": "helper" } },
      { labels: { "paseo.parent-agent-id": "review-owner" } },
      { provider: "omp" }, { provider: "omp-local" }, { provider: "codex" }, { provider: "codex-alt" },
      { reason: "import" },
      { capabilities: undefined },
      { capabilities: { ...capabilities, tools: false } },
      { capabilities: { ...capabilities, appendSystemPrompt: false } },
      { capabilities: { ...capabilities, disabledTools: ["ask_user_async"] } },
    ];
    for (const change of variants) {
      const opened = await inbox.open(await inbox.created({ ...launch, ...change }));
      assert.deepEqual(opened.appendSystemPrompt, launch.appendSystemPrompt, JSON.stringify(change));
    }
    const custom = await inbox.created(launch, { paseo: { type: "http", url: "https://example.org/mcp" } });
    assert.deepEqual((await inbox.open(custom)).appendSystemPrompt, launch.appendSystemPrompt);
    const child = await inbox.open(await inbox.created({ ...launch, labels: { "paseo.parent-agent-id": "owner" } }));
    assert.ok(child.tools.some(tool => tool.name === "ask_user_async"));
  });
});

test("dispatched approvals stay actionable while the router settles, then only a pending request alerts", async (t) => {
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
    let rechecking = false;
    child.refresh = async () => {
      const snapshot = structuredClone(child.agent);
      rechecking = true;
      await read;
      return { agent: snapshot };
    };
    await inbox.advance(16_500);
    await t.waitFor(() => assert.ok(rechecking));
    await inbox.resolve(child, "third");
    finish();
    await t.waitFor(() => assert.equal(inbox.notifications.length, 1));
    assert.deepEqual(inbox.notifications, ["ask-perm:child:needs-user"]);
    await inbox.advance(20_000);
    assert.equal(inbox.notifications.length, 1);
  });
});

test("manual approvals, guard opt-outs and native questions notify immediately", async (t) => {
  const manual = session("manual");
  const unknown = session("unknown");
  unknown.refresh = async () => { throw new Error("offline"); };
  const label = session("label", "owner");
  label.agent.labels["smart-router.keep-mode"] = "true";
  const metadata = session("metadata", "owner");
  metadata.agent.metadata["smart-router.keepMode"] = true;
  const child = session("child", "owner");
  await withInbox([manual, unknown, label, metadata, child], async inbox => {
    const immediateSessions = [manual, unknown, label, metadata];
    for (let i = 0; i < immediateSessions.length; i += 1) {
      await inbox.request(immediateSessions[i]!, "p");
      await t.waitFor(() => assert.equal(inbox.notifications.length, i + 1));
    }
    await inbox.request(child, "q", "question");
    await t.waitFor(() => assert.equal(inbox.notifications.length, 5));
    assert.deepEqual(inbox.notifications, [
      "ask-perm:manual:p", "ask-perm:unknown:p", "ask-perm:label:p",
      "ask-perm:metadata:p", "ask-native:child:q",
    ]);
  });
});

test("startup snapshot hydrates pre-existing approvals without reload spam, reconnect notifies missed approvals, and cross-channel resolution deduplicates", async (t) => {
  const preExisting = session("pre-existing");
  preExisting.agent.pendingPermissions.push({ id: "perm-boot", kind: "tool", name: "Bash" });
  await withInbox([preExisting], async inbox => {
    // Initial boot snapshot hydrates pending state without re-pushing old unread items.
    inbox.emitSnapshot();
    await t.waitFor(async () => assert.deepEqual(await inbox.approvals(), ["perm-boot"]));
    assert.deepEqual(inbox.notifications, []);

    // Reconnect snapshot after disconnect notifies newly surfaced permissions missed while offline.
    preExisting.agent.pendingPermissions.push({ id: "perm-missed", kind: "tool", name: "Bash" });
    inbox.emitSnapshot();
    await t.waitFor(() => assert.deepEqual(inbox.notifications, ["ask-perm:pre-existing:perm-missed"]));

    // Both agent_permission_resolved and agent.permission.after arrive -> handled cleanly once.
    preExisting.agent.pendingPermissions = [];
    inbox.emitResolvedEvent(preExisting, "perm-boot");
    await inbox.resolve(preExisting, "perm-boot");
    inbox.emitResolvedEvent(preExisting, "perm-missed");
    await inbox.resolve(preExisting, "perm-missed");
    await t.waitFor(async () => assert.deepEqual(await inbox.approvals(), []));
  });
});

test("scheduled and delegated alerts survive read failures unless resolved, closed or archived", async (t) => {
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
    await t.waitFor(() => assert.equal(inbox.notifications.length, 4));
    assert.deepEqual(inbox.notifications.sort(), [
      "ask-perm:delegated:same", "ask-perm:late-parent:same",
      "ask-perm:run:same", "ask-perm:scheduled:same",
    ]);
  });
});

test("resolution during the first read and plugin shutdown during a recheck prevent stale pushes", async (t) => {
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
    let rechecking = false;
    child.refresh = async () => {
      rechecking = true;
      await recheck;
      return refresh();
    };
    await inbox.advance(15_000);
    await t.waitFor(() => assert.ok(rechecking));
    const stopped = inbox.stop();
    finish();
    await stopped;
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

test("out-of-order resolution-before-request pairs without dropping history, and mid-scan requests survive reconciliation", async (t) => {
  const s = session("race-agent");
  await withInbox([s], async inbox => {
    // 1. Resolution arrives BEFORE agent_permission_request -> must not drop history or leave stale notification.
    inbox.emitResolvedEvent(s, "perm-ooo");
    await inbox.resolve(s, "perm-ooo");
    await inbox.request(s, "perm-ooo");
    assert.deepEqual(inbox.notifications, []);

    // 2. New request surfacing while an older snapshot reconcile scan is in flight must not be pruned.
    inbox.emitSnapshot();
    await inbox.request(s, "perm-mid-scan");
    await t.waitFor(() => assert.deepEqual(inbox.notifications, ["ask-perm:race-agent:perm-mid-scan"]));
  });
});
