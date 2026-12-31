import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import contribute from "../index.server.ts";
import { actOnAskCardRpc, draftEventsSub, historyListRpc, inboxEventsSub, inboxSnapshotRpc, upsertDraftRpc } from "../shared/rpc.ts";
import type { HostDraftsSnapshot } from "../shared/drafts.ts";
import { HISTORY_METADATA_KEY } from "../shared/types.ts";
import type { HostInboxSnapshot } from "../shared/inbox-snapshot.ts";
import { fingerprintString } from "../shared/question-parser.ts";

const finalReply = "The full decision.\n❓ 待你回复\nPlease decide.";
const iso = () => new Date().toISOString();
const page = (entries: unknown[]) => ({ entries, pageInfo: { hasMore: false } });

function start(scheduled: boolean) {
  const agent = {
    id: "test", cwd: "/project", title: "Test", status: "running", workspaceId: "project",
    activeTurn: { turnId: "origin" } as { turnId: string } | null,
    labels: scheduled ? { "paseo.schedule-id": "job" } : {}, provider: "codex", metadata: {},
    background: false, createdAt: iso(), updatedAt: iso(), lastUserMessageAt: iso(),
    pendingPermissions: [] as { id: string; kind: string; name: string }[], archivedAt: null,
  };
  const entries: unknown[] = [];
  const read = () => structuredClone(agent);
  let idleTail: (() => void) | undefined;
  const handle = {
    refresh: async () => ({ agent: read() }),
    timeline: {
      refetch: async (query?: { limit?: number; wholeTurns?: boolean; projection?: string }) => {
        if (agent.status === "idle" && query?.wholeTurns && query.limit === 1 && query.projection === "projected") {
          idleTail?.();
        }
        return {
          agent: read(), entries: structuredClone(entries), epoch: "test",
          window: { minSeq: 0, maxSeq: entries.length, nextSeq: entries.length + 1 },
        };
      },
    },
    setMetadata: async (patch: object) => { Object.assign(agent.metadata, structuredClone(patch)); },
  };
  const eventObservers = new Set<{ snapshot?: () => void; update?: (msg: unknown) => void }>();
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "host", label: "test" } }) },
    agents: { list: async () => page([{ agent: read() }]), ref: () => handle },
    workspaces: { list: async () => page([{ id: "project", title: "test" }]) },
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
  };
  const handlers = new Map<string, Function>();
  const snapshot = async (refresh = false) =>
    inboxSnapshotRpc.output.parse(await handlers.get(inboxSnapshotRpc.name)!({ refresh }, { paseo }));
  const sent: {
    key: string;
    title: string;
    body: string;
    open: { type: string; agentId?: string; screenId?: string; params?: object };
    params: object | undefined;
    data: Record<string, unknown>;
    snapshot: HostInboxSnapshot;
  }[] = [];
  const responses: string[] = [];
  let delivered = Promise.withResolvers<void>();
  async function waitForSend(count = 1) {
    while (sent.length < count) await delivered.promise;
  }
  const load = () => contribute({
    host: { id: "host", label: "test" },
    paseo,
    handle(contract, handler) { handlers.set(contract.name, handler); },
    addHook(name, handler) {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    notifications: {
      async send(payload) {
        const current = await snapshot();
        sent.push({
          key: payload.key!,
          title: payload.title,
          body: payload.body,
          open: payload.open,
          params: payload.open?.type === "screen" ? payload.open.params : undefined,
          data: payload.data,
          snapshot: current,
        });
        delivered.resolve();
        delivered = Promise.withResolvers<void>();
        const status = responses.shift() ?? "sent";
        if (status === "offline") throw new Error("offline");
        return { status, notificationId: "test" };
      },
    },
  } as never);
  let stop = load();
  const emit = (name: string, data: object) => handlers.get(name)!({ agent: read(), ...data }, { paseo });
  return {
    agent, sent, waitForSend, snapshot, responses, paseo, entries, emit,
    async readIdleTail() {
      // Arm after turn completion so its own timeline read cannot satisfy the notification retry.
      const read = Promise.withResolvers<void>();
      idleTail = read.resolve;
      await tick(100);
      await read.promise;
      idleTail = undefined;
      await setImmediate();
    },
    stop: () => stop(),
    async restart() { await stop(); stop = load(); },
    async drafts() {
      const abort = new AbortController();
      let initial: HostDraftsSnapshot | undefined;
      await handlers.get(draftEventsSub.name)!({}, {
        paseo, signal: abort.signal,
        async push(snapshot: HostDraftsSnapshot) {
          initial = snapshot;
          abort.abort();
        },
      });
      assert.ok(initial);
      return initial.drafts;
    },
    subscribe: (signal: AbortSignal, push: (s: HostInboxSnapshot) => Promise<void>) =>
      handlers.get(inboxEventsSub.name)!({}, { paseo, signal, push }),
    subscribeDrafts: (signal: AbortSignal, push: (s: HostDraftsSnapshot) => Promise<void>) =>
      handlers.get(draftEventsSub.name)!({}, { paseo, signal, push }),
    async post() {
      const launch = await emit("agent.open.before", {
        request: { ...read(), agentId: agent.id, tools: [], purpose: "interactive", reason: "create", mcpServers: {} },
      });
      const tool = launch.tools.find((t: { name: string }) => t.name === "ask_user_async");
      const result = await tool.execute({
        questions: [{ title: "Ready?", options: [{ label: "Yes" }] }],
      }, { agent: read(), paseo });
      return result.structuredContent.cardId;
    },
    async request(name: string, id = "permission-q") {
      const request = {
        id, kind: name === "read" ? "tool" : "question", name,
        input: { questions: [{ id: "0", question: "Ready?" }] },
      };
      if (name === "request_user_input_async") entries.push({
        turnId: "origin", timestamp: iso(), seqStart: 0, seqEnd: 0, item: { type: "tool_call", name, callId: id.slice("permission-".length) },
      });
      agent.pendingPermissions.push(request);
      assert.equal(handlers.has("agent.permission.before"), false);
      for (const obs of eventObservers) {
        obs.update?.({ type: "agent_permission_request", payload: { agentId: agent.id, request } });
      }
      await setImmediate();
    },
    async end(text: string | null, kind = "completed") {
      agent.status = kind === "failed" ? "error" : "idle";
      agent.activeTurn = null;
      agent.updatedAt = iso();
      if (text) entries.push({
        turnId: "origin", timestamp: iso(), seqStart: 1, seqEnd: 1, item: { type: "assistant_message", text },
      });
      await emit("agent.turn.after", { turnId: "origin", outcome: { kind, error: { message: "failed" } } });
    },
    async check(kind: string, at = 0) {
      await waitForSend(at + 1);
      const call = sent[at]!;
      assert.ok(call, `expected ${kind} notification`);
      const item = call.snapshot.items.find(item => item.kind === kind && item.agentId === agent.id);
      assert.ok(item, `${kind} must already be in the published snapshot at send`);
      assert.deepEqual(call.params, call.data);
      assert.equal(call.data.fingerprint, item.fingerprint);
      assert.equal(call.data.serverId, item.serverId);
      assert.equal(call.data.agentId, agent.id);
      assert.equal(call.data.notice, "1");
      assert.ok(call.data.focusAt);
      assert.ok(Buffer.byteLength(JSON.stringify(call.data)) <= 1024);
      return item;
    },
  };
}

async function tick(ms: number) {
  mock.timers.tick(ms);
  await setImmediate();
}

async function run(check: (h: ReturnType<typeof start>) => Promise<void>, scheduled = false) {
  const previous = process.env.PASEO_HOME;
  const home = await mkdtemp(join(tmpdir(), "notification-test-"));
  process.env.PASEO_HOME = home;
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-01-01T00:00:00Z") });
  const h = start(scheduled);
  try {
    assert.deepEqual((await h.snapshot()).items, []);
    await tick(10);
    await check(h);
  } finally {
    await h.stop();
    mock.timers.reset();
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
}

for (const kind of ["structured-question", "native-question"]) {
  test(`${kind} waits through a long tail and targets the published item once`, () => run(async h => {
    const cardId = kind === "structured-question" ? await h.post() : await h.request("request_user_input_async");
    for (const ms of [40, 15_000, 30_000]) {
      await tick(ms);
      assert.deepEqual(h.sent.map(s => s.key), []);
      assert.equal((await h.snapshot(true)).items.length, 0);
    }
    await h.end(finalReply);
    await tick(100);
    const item = await h.check(kind);
    if (cardId) assert.equal(h.sent[0].data.cardId, cardId);
    await tick(30_000);
    assert.equal(h.sent.length, 1);
    assert.equal((await h.snapshot(true)).items[0]?.fingerprint, item.fingerprint);
  }));
}

test("a queued answer leaves the inbox on acceptance even while post-send metadata is blocked", () => run(async h => {
  const cardId = await h.post();
  await h.end(finalReply);
  h.responses.push("offline");
  const item = (await h.snapshot(true)).items.find(item => item.kind === "structured-question")!;
  assert.ok(item);
  await tick(20);
  await h.waitForSend();
  assert.equal(h.sent.length, 1);
  h.agent.status = "running";
  h.agent.activeTurn = { turnId: "side-turn" };
  const handle = h.paseo.agents.ref();
  const write = handle.setMetadata;
  const queued: { id: string; text: string }[] = [];
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  Object.assign(handle, {
    queue: { list: async () => ({ items: queued }) },
    async send(text: string, { messageId }: { messageId: string }) {
      queued.push({ id: messageId, text });
    },
    async setMetadata(patch: object) {
      if (HISTORY_METADATA_KEY in patch) await barrier;
      await write(patch);
    },
  });
  const answer = { action: "answer", agentId: h.agent.id, cardId, answerText: "A. Yes" };
  const sent = h.emit(actOnAskCardRpc.name, answer);
  try {
    const receipt = await Promise.race([sent, delay(100, null)]);
    assert.deepEqual(queued.map(q => q.id), [`ask-inbox:answer:${cardId}`]);
    assert.equal(receipt?.status, "answered");
    for (const refresh of [false, true]) {
      assert.ok(!(await h.snapshot(refresh)).items.some(i => i.fingerprint === item.fingerprint));
    }
    await tick(6_000);
    assert.equal(h.sent.length, 1);
  } finally {
    release();
    await sent;
  }
  const duplicate = await h.emit(actOnAskCardRpc.name, answer);
  assert.equal(duplicate.status, "stale");
  assert.equal(queued.length, 1);
  const history = await h.emit(historyListRpc.name, {});
  assert.deepEqual(history.entries.map((e: {cardId: string}) => e.cardId), [cardId]);
}));

for (const kind of ["permission", "native-question", "text-question", "error"]) {
  test(`${kind} never races its index or waits for a blocked turn`, () => run(async h => {
    if (kind === "permission") await h.request("read");
    else if (kind === "native-question") await h.request("request_user_input");
    else if (kind === "error") {
      await h.end(null, "failed");
      await tick(2_500);
    } else await h.end(finalReply);
    await tick(100);
    await h.check(kind);
    assert.equal(h.sent.length, 1);
  }));
}

test("scheduled reports stay indexed in Inbox without sending OS push notifications", () => run(async h => {
  await h.end("Scheduled findings.");
  await tick(100);
  const snapshot = await h.snapshot(true);
  assert.equal(snapshot.items.some((item: { kind: string }) => item.kind === "report"), true);
  assert.equal(h.sent.length, 0);
}, true));

test("pending survives reload and interrupted turns, retry rechecks the exact target", () => run(async h => {
  const cardId = await h.post();
  await h.restart();
  await h.snapshot(true);
  assert.equal(h.sent.length, 0);
  h.responses.push("offline", "rate_limited");
  await h.end(null, "cancelled");
  await tick(100);
  await h.waitForSend();
  await tick(1_000);
  await tick(5_000);
  await tick(65_000);
  await h.waitForSend(2);
  await tick(65_000);
  await h.waitForSend(3);
  assert.equal(h.sent.length, 3);
  for (let i = 0; i < 3; i++) {
    await h.check("structured-question", i);
    assert.equal(h.sent[i].data.cardId, cardId);
  }
  await h.restart();
  await h.snapshot(true);
  await tick(60_000);
  assert.equal(h.sent.length, 3);
}));

test("the subscription keeps a newer snapshot while its first push is blocked", () => run(async h => {
  const abort = new AbortController();
  const received: HostInboxSnapshot[] = [];
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const sub = h.subscribe(abort.signal, async snapshot => {
    received.push(snapshot);
    if (received.length === 1) await pending;
  });
  try {
    await tick(0);
    await h.request("read");
    await h.snapshot(true);
    release();
    await tick(0);
    assert.equal(received[0]?.items.length, 0);
    assert.equal(received.at(-1)?.items[0]?.kind, "permission");
  } finally {
    release();
    abort.abort();
    await sub;
  }
}));

test("draft edits during the opening push arrive together without losing the latest edit", () => run(async h => {
  const abort = new AbortController();
  const received: HostDraftsSnapshot[] = [];
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  const sub = h.subscribeDrafts(abort.signal, async snapshot => {
    received.push(snapshot);
    if (received.length === 1) {
      started.resolve();
      await pending.promise;
    }
  });
  try {
    await started.promise;
    const fingerprint = "err:host:test:1";
    for (const followUp of ["one", "two", "three"]) {
      await h.emit(upsertDraftRpc.name, {
        fingerprint, agentId: h.agent.id, payload: { kind: "error", followUp }, updatedAt: Date.now(),
      });
    }
    pending.resolve();
    await setImmediate();
    assert.deepEqual(received.map(s => s.drafts[fingerprint]?.payload), [
      undefined, { kind: "error", followUp: "three" },
    ]);
  } finally {
    pending.resolve();
    abort.abort();
    await sub;
  }
}));

test("a terminal error survives plugin reload inside the recovery grace period", () => run(async h => {
  await h.end(null, "failed");
  await tick(500);
  await h.restart();
  await h.snapshot(true);
  assert.equal(h.sent.length, 0);
  await tick(2_000);
  await tick(100);
  await h.check("error");
  assert.equal(h.sent.length, 1);
}));

test("a missed final timeline read does not drop the new text question", () => run(async h => {
  const timeline = h.paseo.agents.ref().timeline;
  const read = timeline.refetch;
  let unavailable = true;
  timeline.refetch = async () => {
    if (unavailable) throw new Error("disconnected");
    return read();
  };
  await h.end(finalReply);
  await tick(100);
  assert.equal(h.sent.length, 0);
  unavailable = false;
  await h.snapshot(true);
  await tick(1_000);
  await h.check("text-question");
  assert.equal(h.sent.length, 1);
}));

test("the host's focused suppression is final and a resolved item is never retried", () => run(async h => {
  h.responses.push("suppressed");
  await h.request("read");
  await tick(100);
  await h.waitForSend();
  await tick(65_000);
  assert.equal(h.sent.length, 1);
  h.agent.pendingPermissions = [];
  await h.snapshot(true);
  h.responses.push("offline");
  await h.request("request_user_input");
  await tick(100);
  await h.waitForSend(2);
  h.agent.pendingPermissions = [];
  await tick(1_000);
  assert.equal(h.sent.length, 2);
}));

test("a large provider request ID stays within the SDK's tap payload limit", () => run(async h => {
  const id = "q".repeat(1400);
  await h.request("request_user_input", id);
  await tick(100);
  await h.waitForSend();
  const call = h.sent[0];
  assert.ok(call);
  assert.ok(Buffer.byteLength(JSON.stringify(call.data)) <= 1024);
  assert.ok(Buffer.byteLength(JSON.stringify({ type: "screen", screenId: "inbox", params: call.params })) <= 1024);
  assert.deepEqual(call.data, call.params);
  assert.equal(call.data.fingerprint, `hash:${fingerprintString(call.snapshot.items[0].fingerprint)}`);
  assert.ok(call.key.length <= 128);
}));

for (const kind of ["structured-question", "native-question"]) {
  test(`${kind} waits for an actually readable final reply even after the completion hook`, () => run(async h => {
    if (kind === "structured-question") await h.post();
    else await h.request("request_user_input_async");
    const timeline = h.paseo.agents.ref().timeline;
    const read = timeline.refetch;
    timeline.refetch = async () => ({ ...await read(), entries: [] });
    await h.end(finalReply);
    await tick(100);
    await tick(350);
    assert.equal(h.sent.length, 0);
    timeline.refetch = read;
    await tick(600);
    await h.check(kind);
  }));
}

test("an unrelated history read cannot hold up an indexed blocking request", (t) => run(async h => {
  const agents = h.paseo.agents;
  const ref = agents.ref;
  const other = { ...structuredClone(h.agent), id: "old", status: "idle", activeTurn: null, updatedAt: "2020-01-01" };
  other.lastUserMessageAt = other.updatedAt;
  other.createdAt = other.updatedAt;
  let readingHistory = false;
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  agents.list = async () => page([{ agent: h.agent }, { agent: other }]);
  agents.ref = id => id === other.id ? {
    ...ref(),
    timeline: {
      refetch: async () => {
        readingHistory = true;
        await slow;
        return { agent: other, entries: [] };
      },
    },
  } : ref();
  const request = h.request("read");
  try {
    // Advancing before backfill starts would leave its timeout on the wrong side of this tick.
    await t.waitFor(() => assert.ok(readingHistory));
    mock.timers.tick(400);
    await t.waitFor(() => assert.equal(h.sent.length, 1));
    await h.check("permission");
  } finally {
    release();
    await request;
  }
}));


test("answering an asynchronous question before its tail never creates a second text notice", () => run(async h => {
  await h.request("request_user_input_async");
  h.agent.pendingPermissions = [];
  await h.emit("agent.permission.after", { requestId: "permission-q", resolution: { behavior: "allow" } });
  await h.end(finalReply);
  await tick(100);
  assert.deepEqual(h.sent.map(call => call.key), []);
  assert.deepEqual((await h.snapshot(true)).items, []);
}));

async function startDiskWrite() {
  mock.timers.tick(250);
  // Let the queued write start without yielding to the filesystem.
  await Promise.resolve();
}

// Waiting for one store could mask a missing shutdown wait for the other.
for (const stage of ["pending", "in flight"]) {
  test(`an immediate plugin reload preserves history with a write ${stage}`, () => run(async h => {
    await h.request("request_user_input_async");
    h.agent.pendingPermissions = [];
    await h.emit("agent.permission.after", { requestId: "permission-q", resolution: { behavior: "allow" } });
    if (stage === "in flight") await startDiskWrite();
    await h.restart();
    const history = await h.emit(historyListRpc.name, {});
    assert.deepEqual(history.entries.map((entry: { cardId: string }) => entry.cardId), ["permission-q"]);
  }));
}

for (const stage of ["pending", "in flight", "superseded"]) {
  test(`an immediate plugin reload preserves the latest draft with a write ${stage}`, () => run(async h => {
    const fingerprint = "permission:host:test:next";
    const payload = { kind: "permission", denyReason: "Keep my edit" };
    const save = (draft: typeof payload) =>
      h.emit(upsertDraftRpc.name, { fingerprint, agentId: h.agent.id, payload: draft, updatedAt: Date.now() });
    const superseded = stage === "superseded";
    assert.equal((await save(superseded ? { ...payload, denyReason: "First edit" } : payload)).ok, true);

    if (stage !== "pending") await startDiskWrite();
    if (superseded) assert.equal((await save(payload)).ok, true);
    await h.restart();
    assert.deepEqual((await h.drafts())[fingerprint]?.payload, payload);
  }));
}

test("a previous native request cannot mask a later terminal failure", () => run(async h => {
  await h.request("request_user_input_async");
  await h.end(finalReply);
  await tick(100);
  await h.check("native-question");
  h.agent.status = "error";
  await h.emit("agent.turn.after", { turnId: "later", outcome: { kind: "failed", error: { message: "failure" } } });
  await tick(2500);
  await tick(100);
  await h.check("error", 1);
}));

test("a pre-tool message cannot be mistaken for the final body", () => run(async h => {
  h.entries.push({
    turnId: "origin", timestamp: iso(), seqStart: 1, seqEnd: 1, item: { type: "assistant_message", text: "Checking" },
  });
  await h.post();
  await h.end(null);
  await tick(100);
  assert.equal(h.sent.length, 0);
  h.entries.push({
    turnId: "origin", timestamp: iso(), seqStart: 2, seqEnd: 2, item: { type: "assistant_message", text: finalReply },
  });
  await tick(500);
  await h.check("structured-question");
}));

test("reconnect recovers a released card after a missed interruption with no final body", () => run(async h => {
  const cardId = await h.post();
  await h.restart();
  h.agent.activeTurn = null;
  h.agent.status = "idle";
  Object.assign(h.agent, { attentionReason: "finished" });
  await h.snapshot(true);
  await tick(100);
  await tick(400);
  await h.check("structured-question");
  assert.equal(h.sent[0].data.cardId, cardId);
}));

test("a standalone native card among competing requests includes its own full reply", () => run(async h => {
  await h.request("request_user_input_async");
  await h.request("read", "other");
  await h.end(finalReply);
  await tick(100);
  const item = await h.check("native-question", 1);
  assert.equal(item.precedingContext, finalReply);
}));

test("a previous turn in a lagging timeline cannot release this turn's card", () => run(async h => {
  await h.post();
  const timeline = h.paseo.agents.ref().timeline;
  const read = timeline.refetch;
  timeline.refetch = async () => ({
    ...await read(),
    entries: [{ turnId: "prior", timestamp: iso(), item: { type: "assistant_message", text: "Earlier" } }],
  });
  await h.end(finalReply);
  await tick(100);
  await tick(350);
  assert.equal(h.sent.length, 0);
  timeline.refetch = read;
  await tick(600);
  await h.check("structured-question");
}));

test("a completed turn with a delayed timeline keeps its pending text question", (t) => run(async h => {
  const timeline = h.paseo.agents.ref().timeline;
  const read = timeline.refetch;
  let emptyReads = 0;
  timeline.refetch = async () => {
    const page = await read();
    emptyReads++;
    return { ...page, entries: [] };
  };
  await h.end(finalReply);
  const initialReads = emptyReads;
  mock.timers.tick(600);
  // Finish the empty retry before restoring the timeline and advancing the clock again.
  await setImmediate();
  assert.ok(emptyReads > initialReads);
  assert.equal(h.sent.length, 0);
  timeline.refetch = read;
  mock.timers.tick(600);
  await t.waitFor(() => assert.equal(h.sent.length, 1));
  await h.check("text-question");
}, true));

test("a broken push closes the subscription so the client can reconnect", () => run(async h => {
  const abort = new AbortController();
  let pushed = false;
  const sub = h.subscribe(abort.signal, async () => {
    if (pushed) throw new Error("disconnected");
    pushed = true;
  }).then(() => "closed", (reason: Error) => reason.message);
  try {
    await h.request("read");
    await tick(100);
    assert.equal(await Promise.race([sub, delay(40, "stuck")]), "disconnected");
  } finally {
    abort.abort();
    await sub;
  }
}));

for (const kind of ["structured-question", "native-question"]) {
  test(`${kind} with a stable tool-only ending is actionable without a final message`, () => run(async h => {
    if (kind === "structured-question") await h.post();
    else await h.request("request_user_input_async");
    await h.end(null);
    await h.readIdleTail();
    assert.equal(h.sent.length, 0);
    await tick(400);
    await h.check(kind);
    await h.restart();
    await h.snapshot(true);
    await tick(500);
    assert.equal(h.sent.length, 1);
  }));
}

for (const wrapper of ["missing", "mcp"]) {
  test(`a ${wrapper} native tool projection cannot release pre-tool text`, () => run(async h => {
    const prelude = { turnId: "origin", timestamp: iso(), item: { type: "assistant_message", text: "Preparing" } };
    h.entries.push(prelude);
    await h.request("request_user_input_async");
    if (wrapper === "missing") h.entries.pop();
    else h.entries[1] = {
      turnId: "origin", timestamp: iso(),
      item: { type: "tool_call", name: "proxy", callId: "q", mcp: { tool: "request_user_input_async" } },
    };
    await h.end(null);
    await h.readIdleTail();
    assert.equal(h.sent.length, 0);
    if (wrapper === "missing") h.entries.push({
      turnId: "origin", timestamp: iso(), item: { type: "tool_call", name: "request_user_input_async", callId: "q" },
    });
    h.entries.push({ turnId: "origin", timestamp: iso(), item: { type: "assistant_message", text: finalReply } });
    await tick(400);
    await h.check("native-question");
    h.agent.pendingPermissions = [];
    assert.deepEqual((await h.snapshot(true)).items, []);
  }));
}

test("a slow permission lookup cannot expose an asynchronous question in the streaming index", () => run(async h => {
  const handle = h.paseo.agents.ref();
  const refresh = handle.refresh;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  handle.refresh = async () => { await blocked; return refresh(); };
  const request = h.request("request_user_input_async");
  try {
    await tick(120);
    assert.equal((await h.snapshot(true)).items.length, 0);
    assert.equal(h.sent.length, 0);
  } finally {
    release();
    await request;
  }
  await h.end(finalReply);
  await tick(100);
  await h.check("native-question");
}));

test("3-second smart-router takeover race stays completely silent with zero red flash and zero push", () => run(async h => {
  h.agent.status = "error";
  h.agent.activeTurn = null;
  h.agent.updatedAt = iso();
  Object.assign(h.agent, {
    lastError: "You've hit your 5-hour usage limit",
    attentionReason: "error",
    attentionTimestamp: iso(),
  });
  await h.emit("agent.turn.after", {
    turnId: "turn-limit",
    outcome: { kind: "failed", error: { message: "You've hit your 5-hour usage limit", code: "usage_limit_reached" } },
  });

  // Immediately after failed turn (even before smart-router writes claim), settle window holds silence.
  assert.deepEqual((await h.snapshot(true)).items, []);

  // Smart-router writes active recoveryClaim while probing quotas (~3s window).
  h.agent.metadata["smart-router.recoveryClaim"] = {
    claimId: "claim-1",
    turnId: "turn-limit",
    claimedAt: iso(),
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
  };
  await tick(2_600);
  assert.deepEqual((await h.snapshot(true)).items, []);
  assert.equal(h.sent.length, 0);

  // Smart-router commits autoResume and clears claim -> remains silent with zero alerts and zero workspace rate-limit flag.
  h.agent.metadata["smart-router.autoResume"] = { jobId: "ar-1", status: "waiting" };
  delete h.agent.metadata["smart-router.recoveryClaim"];
  await tick(2_500);
  const autoResumeSnap = await h.snapshot(true);
  assert.deepEqual(autoResumeSnap.items, []);
  assert.deepEqual(autoResumeSnap.rateLimitedAgentIds ?? [], []);
  assert.equal(h.sent.length, 0);
}));

test("unhandled rate-limit stop stays hidden from inbox, reports rateLimitedAgentIds, survives reload mid-grace, and sends direct-agent quota push", () => run(async h => {
  h.agent.status = "error";
  h.agent.activeTurn = null;
  h.agent.updatedAt = iso();
  Object.assign(h.agent, { lastError: "Please wait", attentionReason: "error", attentionTimestamp: iso() });
  await h.emit("agent.turn.after", {
    turnId: "turn-code-limit",
    outcome: { kind: "failed", error: { message: "Please wait", code: "usage_limit_reached" } },
  });
  await tick(500);
  // Reload mid-grace: persisted failureKind preserves structured usage_limit_reached classification.
  await h.restart();
  assert.deepEqual((await h.snapshot(true)).items, []);
  await tick(2_100);
  await tick(100);
  const snap = await h.snapshot(true);
  assert.deepEqual(snap.items, [], "rate_limit stop must never enter visible Inbox items");
  assert.deepEqual(snap.rateLimitedAgentIds, [h.agent.id]);
  await h.waitForSend();
  assert.equal(h.sent.length, 1);
  assert.ok(h.sent[0]?.body.startsWith("额度受限待切换 · "), `unexpected body: ${h.sent[0]?.body}`);
  assert.ok(!h.sent[0]?.body.includes("执行出错"));
  assert.deepEqual(h.sent[0]?.open, { type: "agent", agentId: h.agent.id });
  assert.deepEqual(h.sent[0]?.data, {
    openTarget: "agent",
    serverId: "host",
    agentId: h.agent.id,
  });

  // Reloading after delivery must not resend the rate-limit notification.
  await h.restart();
  await h.snapshot(true);
  await tick(10_000);
  assert.equal(h.sent.length, 1);
}));

test("rate-limit push retry aborts if smart-router takes over or agent resumes before retry fires", () => run(async h => {
  h.agent.status = "error";
  h.agent.activeTurn = null;
  h.agent.updatedAt = iso();
  Object.assign(h.agent, {
    lastError: "You've hit your 5-hour usage limit",
    attentionReason: "error",
    attentionTimestamp: iso(),
  });
  h.responses.push("rate_limited");
  await h.emit("agent.turn.after", {
    turnId: "turn-retry-abort",
    outcome: { kind: "failed", error: { message: "You've hit your 5-hour usage limit", code: "usage_limit_reached" } },
  });
  await tick(2_600);
  await tick(100);
  await h.waitForSend();
  assert.equal(h.sent.length, 1);

  // Smart-router takes over before the 6s notification retry fires.
  h.agent.metadata["smart-router.autoResume"] = { jobId: "ar-late", status: "waiting" };
  await tick(6_500);
  assert.equal(h.sent.length, 1, "retry must abort once recovery metadata is active");
  const snap = await h.snapshot(true);
  assert.deepEqual(snap.items, []);
  assert.deepEqual(snap.rateLimitedAgentIds ?? [], []);
}));

test("timed-out recoveryClaim stays suppressed past 21s probe window and releases cleanly at 35s without entering Inbox", () => run(async h => {
  h.agent.status = "error";
  h.agent.activeTurn = null;
  h.agent.updatedAt = iso();
  Object.assign(h.agent, {
    lastError: "You've hit your weekly usage limit",
    attentionReason: "error",
    attentionTimestamp: iso(),
  });
  h.agent.metadata["smart-router.recoveryClaim"] = {
    claimId: "stuck-claim",
    turnId: "turn-stuck",
    claimedAt: iso(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  await h.emit("agent.turn.after", {
    turnId: "turn-stuck",
    outcome: { kind: "failed", error: { message: "You've hit your weekly usage limit", code: "rate_limit_exceeded" } },
  });
  // Still suppressed through 21s+ long CLI/SDK probe window (well past prior 20s premature release).
  for (let i = 0; i < 11; i += 1) {
    await tick(2_100);
  }
  assert.equal(h.sent.length, 0);
  assert.deepEqual((await h.snapshot(true)).items, []);

  // Cross 35s MAX_FAILURE_CLAIM_WAIT_MS: claim releases, gentle push fires, Inbox stays empty, workspace badge signal surfaces.
  for (let i = 0; i < 7; i += 1) {
    await tick(2_100);
  }
  await tick(100);
  const snap = await h.snapshot(true);
  assert.deepEqual(snap.items, []);
  assert.deepEqual(snap.rateLimitedAgentIds, [h.agent.id]);
  await h.waitForSend();
  assert.equal(h.sent.length, 1);
  assert.ok(h.sent[0]?.body.startsWith("额度受限待切换 · "));
  assert.deepEqual(h.sent[0]?.open, { type: "agent", agentId: h.agent.id });
}));

test("direct smart-router escalation (notifiedDirectly) avoids duplicate push, keeps Inbox empty, and exposes rateLimitedAgentIds", () => run(async h => {
  h.agent.status = "error";
  h.agent.activeTurn = null;
  h.agent.updatedAt = iso();
  await h.emit("agent.turn.after", {
    turnId: "turn-direct",
    outcome: { kind: "failed", error: { message: "You've hit your weekly limit", code: "rate_limit_exceeded" } },
  });
  h.agent.metadata["ask-inbox.lastError"] = {
    turnId: "turn-direct",
    message: "配额等待超过阈值，交回 Bot 处理失败：offline",
    occurredAt: iso(),
    failureKind: "rate_limit",
    notifiedDirectly: true,
  };
  await tick(2_600);
  await tick(100);
  assert.equal(h.sent.length, 0);
  const snap = await h.snapshot(true);
  assert.deepEqual(snap.items, [], "direct smart-router rate_limit escalation must stay out of Inbox");
  assert.deepEqual(snap.rateLimitedAgentIds, [h.agent.id]);
}));

test("real faults (ENOSPC / process crash) stay danger errors with original fault push copy", () => run(async h => {
  h.agent.status = "error";
  h.agent.activeTurn = null;
  h.agent.updatedAt = iso();
  Object.assign(h.agent, {
    lastError: "ENOSPC: no space left on device",
    attentionReason: "error",
    attentionTimestamp: iso(),
  });
  await h.emit("agent.turn.after", {
    turnId: "turn-disk",
    outcome: { kind: "failed", error: { message: "ENOSPC: no space left on device" } },
  });
  await tick(2_600);
  await tick(100);
  const item = await h.check("error");
  assert.equal(item.kind === "error" && item.failureKind, "error");
  assert.ok(h.sent[0]?.body.startsWith("执行出错 · "));
}));
