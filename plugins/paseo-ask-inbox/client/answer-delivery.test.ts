import assert from "node:assert/strict";
import { mock, test } from "bun:test";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { NativeQuestionInboxItem, TextQuestionInboxItem } from "../shared/types";
import { actOnAskCardRpc, historyAppendRpc, inboxEventsSub, inboxSnapshotRpc } from "../shared/rpc";

const clients = new Map<string, unknown>();
mock.module("react-native", () => ({ Platform: { OS: "web" } }));
mock.module("@getpaseo/plugin/client", () => ({
  getPaseoClient: (serverId: string) => clients.get(serverId),
  useHosts: () => [],
  useRpc: () => { throw new Error("Unexpected fallback"); },
}));
const { submitInlineAskCardAnswer, sendInboxAnswer } = await import("./inbox-data");
const { getDraftPayload, upsertLocalDraft } = await import("./draft-store");
const { connectInboxHostRpc } = await import("./rpc-bridge");
const { getSettledAtMap, syncKnownHostSummaries } =
  await import("./cross-host-store");

const questions = [{
  id: "q", number: 1, title: "Choose", multiSelect: false, allowCustom: true,
  options: [{ letter: "A", label: "Go", recommended: true }],
}];
const draft = { q: { letters: ["A"], customText: "", useCustom: false } };
function setup(serverId: string, rpc: (contract: unknown) => Promise<unknown>, handle?: unknown) {
  const agentId = "agent";
  const base = {
    serverId, agentId, hostLabel: "Office", workspaceId: "w1", agentTitle: "Agent",
    workspaceTitle: "Workspace", provider: "codex", projectKey: "sample", projectLabel: "Sample",
    projectOrder: 1, isBot: false, scheduleId: null, askedAt: 5000, questions,
    precedingContext: "", replyPromptSummary: "",
  };
  const text: TextQuestionInboxItem = {
    ...base, kind: "text-question", replySource: "standalone", replyText: "Choose?",
    fingerprint: `text:${serverId}:agent:5000:q`,
  };
  const native: NativeQuestionInboxItem = {
    ...base, kind: "native-question", requestId: "req", rawInput: {}, requestName: "ask",
    fingerprint: `native:${serverId}:agent:req`,
  };
  const cardData = { cardId: "card", createdAt: new Date(5000).toISOString(), questions, status: "pending" as const };
  const fingerprint = `card:${serverId}:agent:card`;
  for (const fp of [fingerprint, text.fingerprint, native.fingerprint]) {
    upsertLocalDraft({ fingerprint: fp, agentId, serverId, skipRemoteSync: true,
      payload: { kind: "question", answers: draft, activeIndex: 0, holdBeforeSend: false } });
  }
  clients.set(serverId, { agents: { ref: () => handle } });
  syncKnownHostSummaries([{ serverId, label: "Office", status: "online" }]);
  const release = connectInboxHostRpc({
    paseo: { hosts: { list: async () => ({ self: { serverId } }) } },
    subscribe: (contract: unknown, _input: unknown, push: (data: unknown) => void) => {
      if (contract === inboxEventsSub) {
        push({ serverId, revision: 1, generatedAtMs: Date.now(), items: [], primaryReturnTarget: null });
      }
      return { ready: Promise.resolve(), release: async () => {} };
    },
    rpc,
  } as unknown as PluginClientContext);
  return { fingerprint, text, native, answer: () => submitInlineAskCardAnswer({ serverId, agentId, cardData, draft }), release };
}

test("a card stays editable on definite failure and an uncertain receipt never triggers a second answer", async () => {
  let calls = 0;
  const h = setup("ambiguous", async (contract) => {
    if (contract !== actOnAskCardRpc) return {};
    calls++;
    throw new Error(calls === 1 ? "sendAgentMessage rejected" : "socket disconnected");
  });
  try {
    await assert.rejects(h.answer, /rejected/);
    await assert.rejects(h.answer, /确认/);
    await assert.rejects(h.answer, /确认/);
    assert.equal(calls, 2);
    assert.deepEqual(getDraftPayload(h.fingerprint, "question")?.answers, draft);
    assert.equal(getSettledAtMap().has(h.fingerprint), false);
  } finally { h.release(); }
});

test("simultaneous taps produce a single request, settle on acceptance and leave refresh to the active stream", async () => {
  let finish!: () => void;
  const receipt = new Promise<void>(resolve => { finish = resolve; });
  let answers = 0, snapshots = 0;
  const h = setup("delayed", async (contract) => {
    if (contract === inboxSnapshotRpc) snapshots++;
    if (contract !== actOnAskCardRpc) return {};
    answers++;
    await receipt;
    return { status: "answered" };
  });
  try {
    const sent = h.answer();
    const other = h.answer().catch(() => null);
    await Bun.sleep(10);
    assert.ok(getDraftPayload(h.fingerprint, "question"));
    assert.equal(getSettledAtMap().has(h.fingerprint), false);
    finish();
    assert.equal((await sent).status, "sent");
    await other;
    await Bun.sleep(1);
    assert.equal(answers, 1);
    assert.equal(snapshots, 0);
    assert.equal(getDraftPayload(h.fingerprint, "question"), null);
    assert.equal(getSettledAtMap().has(h.fingerprint), true);
  } finally { finish(); h.release(); }
});

test("text answers wait for the exact send but advance before a stalled history write", async () => {
  let saved!: () => void;
  const stuck = new Promise<void>(resolve => { saved = resolve; });
  const messages: string[] = [];
  let writes = 0;
  const h = setup("text", async (contract) => {
    if (contract === historyAppendRpc) { writes++; await stuck; }
    return { ok: true };
  }, {
    timeline: { refetch: async () => ({
      agent: { id: "agent", status: "idle" },
      entries: [{ timestamp: new Date(5000).toISOString(), item: { type: "assistant_message", text: "Choose?" } }],
    }) },
    send: async (_text: string, options: { messageId: string }) => { messages.push(options?.messageId); },
    setMetadata: async () => { writes++; await stuck; },
  });
  try {
    const sent = sendInboxAnswer(h.text, draft);
    assert.equal(await Promise.race([sent.then(r => r.status), Bun.sleep(150).then(() => "blocked")]), "sent");
    assert.equal(messages.length, 1);
    assert.ok(messages[0]);
    assert.equal(writes, 2);
  } finally { saved(); h.release(); }
});

test("native SDK write alone is not a receipt, a different permission resolving cannot advance the card", async () => {
  const current = { id: "agent", status: "idle", pendingPermissions: [{ id: "req" }, { id: "other" }] };
  let listener: ((update: { kind: "upsert"; agent: typeof current }) => void) | undefined;
  let writes = 0;
  const h = setup("native", async () => ({ ok: true }), {
    refresh: async () => ({ agent: current }),
    subscribe: (fn: typeof listener) => { listener = fn; return () => { listener = undefined; }; },
    respondToPermission: async () => { writes++; },
    setMetadata: async () => {},
  });
  try {
    const sent = sendInboxAnswer(h.native, draft);
    await Bun.sleep(10);
    current.pendingPermissions.pop();
    listener?.({ kind: "upsert", agent: current });
    assert.equal(writes, 1);
    assert.ok(getDraftPayload(h.native.fingerprint, "question"));
    assert.equal(getSettledAtMap().has(h.native.fingerprint), false);
    current.pendingPermissions = [];
    listener?.({ kind: "upsert", agent: current });
    assert.equal((await sent).status, "sent");
    assert.equal(listener, undefined);
    assert.equal(getDraftPayload(h.native.fingerprint, "question"), null);
  } finally { h.release(); }
});
