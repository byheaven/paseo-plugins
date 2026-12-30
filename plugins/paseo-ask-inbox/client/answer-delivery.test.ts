import assert from "node:assert/strict";
import { mock, test } from "bun:test";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client-core";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { NativeQuestionInboxItem, TextQuestionInboxItem } from "../shared/types";
import { firstHumanReply } from "../shared/human-reply";
import { ASK_INBOX_SEND_REJECTED, actOnAskCardRpc, setDecisionFeedbackRpc, setQuestionFeedbackRpc, historyAppendRpc, inboxEventsSub, inboxSnapshotRpc, sendTextQuestionRpc } from "../shared/rpc";
import { markHostPerQuestionFeedbackSupported, resetDecisionFeedbackStoreForTests } from "./decision-feedback-store";
import { HISTORY_METADATA_KEY } from "../shared/types";

const clients = new Map<string, unknown>();
mock.module("react-native", () => ({ Platform: { OS: "web" } }));
mock.module("@getpaseo/plugin/client", () => ({
  getPaseoClient: (serverId: string) => clients.get(serverId),
  useHosts: () => [],
  useRpc: () => { throw new Error("Unexpected fallback"); },
}));
const { dismissInlineAskCard, submitInlineAskCardAnswer, sendInboxAnswer, probeLiveItemSettlementDetails } = await import("./inbox-data");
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
  return { fingerprint, text, native, release,
    answer: (reopenedAt?: string) =>
      submitInlineAskCardAnswer({ serverId, agentId, cardData: { ...cardData, reopenedAt }, draft }),
    dismiss: (reopenedAt?: string) =>
      dismissInlineAskCard({ serverId, agentId, cardData: { ...cardData, reopenedAt } }) };
}

test("a card stays editable on definite failure and an uncertain receipt never triggers a second answer", async () => {
  let calls = 0;
  const h = setup("ambiguous", async (contract) => {
    if (contract !== actOnAskCardRpc) return {};
    calls++;
    throw new Error(calls === 1 ? "sendAgentMessage rejected" : "socket disconnected");
  });
  try {
    await assert.rejects(h.answer(), /rejected/);
    await assert.rejects(h.answer(), /确认/);
    await assert.rejects(h.answer(), /确认/);
    assert.equal(calls, 2);
    assert.deepEqual(getDraftPayload(h.fingerprint, "question")?.answers, draft);
    assert.equal(getSettledAtMap().has(h.fingerprint), false);
  } finally { h.release(); }
});

test("a card opened again accepts an answer although the fate of the earlier one is unknown", async () => {
  let calls = 0;
  const h = setup("reopened", async (contract) => {
    if (contract !== actOnAskCardRpc) return {};
    if (++calls === 1) throw new Error("socket disconnected");
    return { status: "answered" };
  });
  try {
    await assert.rejects(h.answer(), /确认/);
    assert.equal((await h.answer(new Date(9000).toISOString())).status, "sent");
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
    const reply = await firstHumanReply({
      refetch: async () => ({
        epoch: "epoch", error: null, gap: false, staleCursor: false,
        startCursor: null, endCursor: null, hasOlder: false, hasNewer: false,
        entries: [
          { seqStart: 1, timestamp: new Date(5000).toISOString(), item: { type: "assistant_message", text: h.text.replyText } },
          { seqStart: 2, timestamp: new Date(5100).toISOString(),
            item: { type: "user_message", messageId: messages[0], text: "A" } },
        ],
      }),
    }, { createdAt: new Date(5000).toISOString(), anchorText: h.text.replyText });
    assert.equal(reply?.text, "A", "other views must reconcile this as a plain reply");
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


test("a verified refusal shows the host reason, keeps the draft, and releases the same opening for retry", async () => {
  for (const reason of ["ACP session does not expose model configuration", "Provider timeout before enqueue"]) {
    let calls = 0;
    const h = setup("denied", async (contract) => {
      if (contract !== actOnAskCardRpc) return {};
      if (++calls === 1) throw new Error(`RPC failed: ${ASK_INBOX_SEND_REJECTED} ${reason}`);
      return { status: "answered" };
    });
    try {
      await assert.rejects(h.answer(), { message: reason });
      assert.deepEqual(getDraftPayload(h.fingerprint, "question")?.answers, draft);
      assert.equal((await h.answer()).status, "sent");
      assert.equal(getDraftPayload(h.fingerprint, "question"), null);
      assert.equal(calls, 2);
    } finally { h.release(); }
  }
});

test("typed connection loss with no transport wording still blocks duplicate answers", async () => {
  let calls = 0;
  const h = setup("typed-loss", async (contract) => {
    if (contract !== actOnAskCardRpc) return {};
    calls++;
    throw new DaemonConnectionError("No response", "DAEMON_REQUEST_TIMEOUT");
  });
  try {
    await assert.rejects(h.answer(), /尚未确认/);
    await assert.rejects(h.answer(), /尚未确认/);
    assert.equal(calls, 1);
    assert.deepEqual(getDraftPayload(h.fingerprint, "question")?.answers, draft);
  } finally { h.release(); }
});

test("native resolution reaches a quiet SDK handle even if the first read still has the request", async () => {
  let pending = true, writes = 0, reads = 0, subscriptions = 0;
  const h = setup("quiet", async () => ({ ok: true }), {
    refresh: async () => {
      reads++;
      return { agent: { id: "agent", status: "idle", pendingPermissions: pending ? [{ id: "req" }] : [] } };
    },
    subscribe: () => { subscriptions++; return () => { subscriptions--; }; },
    respondToPermission: async () => { writes++; },
    setMetadata: async () => {},
  });
  try {
    const sent = sendInboxAnswer(h.native, draft);
    await Bun.sleep(20);
    assert.equal(getSettledAtMap().has(h.native.fingerprint), false);
    pending = false;
    assert.equal(await Promise.race([sent.then(r => r.status), Bun.sleep(480).then(() => "blocked")]), "sent");
    assert.equal(subscriptions, 0);
    assert.equal(writes, 1);
    assert.ok(reads >= 3);
  } finally { h.release(); }
});

test("AI-7: probeLiveItemSettlementDetails persists preserved skip_next_time feedback even when server already wrote HISTORY_METADATA_KEY", async () => {
  const feedbackCalls: unknown[] = [];
  const askedAt = 5000;
  const askedAtIso = new Date(askedAt).toISOString();
  const h = setup(
    "text-fb",
    async (contract, input) => {
      if (contract === setDecisionFeedbackRpc) {
        feedbackCalls.push(input);
        return { ok: true, feedback: "skip_next_time", version: 1 };
      }
      return { ok: true };
    },
    {
      refresh: async () => ({
        agent: {
          id: "agent",
          status: "idle",
          metadata: {
            [HISTORY_METADATA_KEY]: {
              kind: "text-question",
              replyAtIso: askedAtIso,
              action: "answered",
              handledAtMs: askedAt + 1000,
            },
          },
        },
      }),
      timeline: {
        refetch: async () => ({
          entries: [
            {
              timestamp: askedAtIso,
              item: { type: "assistant_message", text: "1. Choose?\nA. Go\nB. Wait\n\n❓ 待你回复" },
            },
            {
              timestamp: new Date(askedAt + 1000).toISOString(),
              item: { type: "user_message", text: "A" },
            },
          ],
          gap: false,
          hasOlder: false,
        }),
      },
      setMetadata: async () => {},
    },
  );
  // Seed text-question item with parseable question and draft carrying skip_next_time feedback.
  const textItem: TextQuestionInboxItem = {
    ...h.text,
    replyText: "1. Choose?\nA. Go\nB. Wait\n\n❓ 待你回复",
  };
  upsertLocalDraft({
    fingerprint: textItem.fingerprint,
    agentId: textItem.agentId,
    serverId: textItem.serverId,
    skipRemoteSync: true,
    payload: {
      kind: "question",
      answers: draft,
      activeIndex: 0,
      holdBeforeSend: false,
      decisionFeedback: "skip_next_time",
    },
  });
  try {
    const res = await probeLiveItemSettlementDetails(textItem);
    assert.equal(res.outcome, "replied");
    await Bun.sleep(20);
    assert.equal(feedbackCalls.length, 1);
  } finally {
    h.release();
  }
});

test("per-question draft feedback uses setQuestionFeedbackRpc on capable hosts and never downgrades to card-level RPC on legacy hosts (C1)", async () => {
  resetDecisionFeedbackStoreForTests();
  const legacyCalls: unknown[] = [];
  const questionCalls: unknown[] = [];
  const askedAt = 6000;
  const askedAtIso = new Date(askedAt).toISOString();
  const h = setup(
    "text-qfb",
    async (contract, input) => {
      if (contract === setDecisionFeedbackRpc) {
        legacyCalls.push(input);
        return { ok: true, key: "legacy", feedback: "skip_next_time", version: 1, updatedAtMs: 1 };
      }
      if (contract === setQuestionFeedbackRpc) {
        questionCalls.push(input);
        return {
          ok: true,
          results: [
            {
              ok: true,
              key: "qfb:v1:entry:agent:entry:q-1",
              questionId: "q-1",
              feedback: "skip_next_time",
              version: 1,
              updatedAtMs: 1,
            },
          ],
        };
      }
      return { ok: true };
    },
    {
      refresh: async () => ({
        agent: {
          id: "agent",
          status: "idle",
          metadata: {
            [HISTORY_METADATA_KEY]: {
              kind: "text-question",
              replyAtIso: askedAtIso,
              action: "answered",
              handledAtMs: askedAt + 1000,
            },
          },
        },
      }),
      timeline: {
        refetch: async () => ({
          entries: [
            {
              timestamp: askedAtIso,
              item: { type: "assistant_message", text: "1. Choose?\nA. Go\nB. Wait\n\n❓ 待你回复" },
            },
            {
              timestamp: new Date(askedAt + 1000).toISOString(),
              item: { type: "user_message", text: "A" },
            },
          ],
          gap: false,
          hasOlder: false,
        }),
      },
      setMetadata: async () => {},
    },
  );
  const textItem: TextQuestionInboxItem = {
    ...h.text,
    askedAt,
    replyText: "1. Choose?\nA. Go\nB. Wait\n\n❓ 待你回复",
    questions: [
      {
        id: "q-1",
        number: 1,
        title: "Choose?",
        options: [
          { letter: "A", label: "Go", recommended: true },
          { letter: "B", label: "Wait", recommended: false },
        ],
        multiSelect: false,
        allowCustom: true,
      },
    ],
  };
  try {
    // Legacy host without per-question support MUST NOT call legacy scalar RPC
    upsertLocalDraft({
      fingerprint: textItem.fingerprint,
      agentId: textItem.agentId,
      serverId: textItem.serverId,
      skipRemoteSync: true,
      payload: {
        kind: "question",
        answers: draft,
        activeIndex: 0,
        holdBeforeSend: false,
        questionFeedback: { "q-1": { feedback: "skip_next_time", updatedAt: 100 } },
      },
    });
    const resLegacy = await probeLiveItemSettlementDetails(textItem);
    assert.equal(resLegacy.outcome, "replied");
    await Bun.sleep(20);
    assert.equal(legacyCalls.length, 0);
    assert.equal(questionCalls.length, 0);

    // Capable host uses setQuestionFeedbackRpc with question metadata
    markHostPerQuestionFeedbackSupported(textItem.serverId, true);
    upsertLocalDraft({
      fingerprint: textItem.fingerprint,
      agentId: textItem.agentId,
      serverId: textItem.serverId,
      skipRemoteSync: true,
      payload: {
        kind: "question",
        answers: draft,
        activeIndex: 0,
        holdBeforeSend: false,
        questionFeedback: { "q-1": { feedback: "skip_next_time", updatedAt: 200 } },
      },
    });
    const resCapable = await probeLiveItemSettlementDetails(textItem);
    assert.equal(resCapable.outcome, "replied");
    await Bun.sleep(20);
    assert.equal(legacyCalls.length, 0);
    assert.equal(questionCalls.length, 1);
  } finally {
    resetDecisionFeedbackStoreForTests();
    h.release();
  }
});

test("dismiss clears an unknown-receipt lock, blocks while an answer is sending, isolates hosts, and hides raw receipt codes", async () => {
  let releaseSend!: () => void;
  const sending = new Promise<void>((resolve) => {
    releaseSend = resolve;
  });
  let mode: "hold-then-drop" | "dismiss-fail-unknown" | "dismiss-ok" = "hold-then-drop";
  const hostA = setup("dismiss-host-a", async (contract, input) => {
    if (contract !== actOnAskCardRpc) return {};
    const action = (input as { action?: string })?.action;
    if (action === "answer") {
      await sending;
      throw new Error("socket disconnected");
    }
    if (mode === "dismiss-fail-unknown") {
      throw new Error("ASK_INBOX_RECEIPT_UNKNOWN 回复回执尚未确认，请勿重复发送");
    }
    return { status: "dismissed" };
  });
  const hostB = setup("dismiss-host-b", async (contract) => {
    if (contract !== actOnAskCardRpc) return {};
    return { status: "dismissed" };
  });
  syncKnownHostSummaries([
    { serverId: "dismiss-host-a", label: "Office A", status: "online" },
    { serverId: "dismiss-host-b", label: "Office B", status: "online" },
  ]);
  try {
    const inFlight = hostA.answer();
    await Bun.sleep(10);
    // Concurrent dismiss on the same host/card while sending must reject without settling the card.
    await assert.rejects(hostA.dismiss(), /正在发送/);
    assert.equal(getSettledAtMap().has(hostA.fingerprint), false);

    // Same agentId/cardId on a different host remains unaffected.
    assert.equal(await hostB.dismiss(), "dismissed");

    // Once the send fails ambiguously, a failed dismiss surfaces friendly copy (no raw code) and keeps lock.
    releaseSend();
    await assert.rejects(inFlight, /尚未确认/);
    mode = "dismiss-fail-unknown";
    await assert.rejects(hostA.dismiss(), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /ASK_INBOX_RECEIPT_UNKNOWN/);
      assert.match(error.message, /核对/);
      return true;
    });
    assert.equal(getSettledAtMap().has(hostA.fingerprint), false);

    // Once host verification succeeds, dismiss settles cleanly and removes the client unknown lock.
    mode = "dismiss-ok";
    assert.equal(await hostA.dismiss(), "dismissed");
    assert.equal(getSettledAtMap().has(hostA.fingerprint), true);
  } finally {
    releaseSend();
    hostA.release();
    hostB.release();
  }
});

test("a late definite refusal after soft timeout unlocks retry while a late ambiguous error stays locked", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const fastTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    realSetTimeout(fn, ms === 15_000 ? 15 : ms, ...args)) as typeof setTimeout;

  globalThis.setTimeout = fastTimeout;
  try {
    let refusedCalls = 0;
    const lateRefusal = setup("late-refusal", async (contract) => {
      if (contract !== actOnAskCardRpc) return {};
      refusedCalls += 1;
      if (refusedCalls === 1) {
        await Bun.sleep(45);
        throw new Error(`${ASK_INBOX_SEND_REJECTED} Plugin smart-router agent.open.before failed: blocked`);
      }
      return { status: "answered" };
    });
    try {
      await assert.rejects(lateRefusal.answer(), /尚未确认/);
      await Bun.sleep(60);
      // Late definite refusal cleared the unknown latch so an explicit retry succeeds.
      assert.equal((await lateRefusal.answer()).status, "sent");
      assert.equal(refusedCalls, 2);
    } finally {
      lateRefusal.release();
    }

    let ambiguousCalls = 0;
    const lateAmbiguous = setup("late-ambiguous", async (contract) => {
      if (contract !== actOnAskCardRpc) return {};
      ambiguousCalls += 1;
      await Bun.sleep(45);
      throw new Error("socket disconnected");
    });
    try {
      await assert.rejects(lateAmbiguous.answer(), /尚未确认/);
      await Bun.sleep(60);
      // Late ambiguous error keeps the unknown latch blocking duplicate sends.
      await assert.rejects(lateAmbiguous.answer(), /尚未确认/);
      assert.equal(ambiguousCalls, 1);
    } finally {
      lateAmbiguous.release();
    }
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("async-outbox-capable host uses sendTextQuestionRpc and never falls back to legacy handle.send on unknown errors (C3)", async () => {
  let legacyDirectSends = 0;
  let rpcCalls = 0;
  const serverId = "async-cap-host";
  const agentId = "agent-c3";
  const text: TextQuestionInboxItem = {
    serverId,
    agentId,
    hostLabel: "Office",
    workspaceId: "w1",
    agentTitle: "Agent",
    workspaceTitle: "Workspace",
    provider: "antigravity",
    projectKey: "sample",
    projectLabel: "Sample",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt: 5000,
    questions,
    precedingContext: "",
    replyPromptSummary: "",
    kind: "text-question",
    replySource: "standalone",
    replyText: "Choose?\n\n❓ 待你回复",
    fingerprint: `text:${serverId}:${agentId}:5000:q`,
  };

  clients.set(serverId, {
    agents: {
      ref: () => ({
        async send() {
          legacyDirectSends += 1;
        },
        timeline: { async refetch() { return { error: null, epoch: "1", entries: [] }; } },
      }),
    },
  });
  syncKnownHostSummaries([{ serverId, label: "Office", status: "online" }]);
  const release = connectInboxHostRpc({
    paseo: { hosts: { list: async () => ({ self: { serverId } }) } },
    subscribe: (contract: unknown, _input: unknown, push: (data: unknown) => void) => {
      if (contract === inboxEventsSub) {
        push({
          serverId,
          hostLabel: "Office",
          revision: 1,
          generatedAtMs: Date.now(),
          supportsAsyncOutbox: true,
          items: [],
          primaryReturnTarget: null,
        });
      }
      return { ready: Promise.resolve(), release: async () => {} };
    },
    rpc: async (contract: unknown) => {
      if (contract === sendTextQuestionRpc) {
        rpcCalls += 1;
        if (rpcCalls === 1) {
          // Contains "unknown" (which legacy isUnsupportedRpcError regex matches) — MUST NOT fallback!
          throw new Error("agent_request_outcome_unknown");
        }
        return { status: "sent", deliveryStatus: "queued", deliveryRevision: 2 };
      }
      return {};
    },
  } as unknown as PluginClientContext);

  try {
    await assert.rejects(sendInboxAnswer(text, draft), /尚未确认/);
    assert.equal(rpcCalls, 1);
    assert.equal(legacyDirectSends, 0, "Must never bypass outbox into legacy handle.send on unknown error");
  } finally {
    release();
  }
});
