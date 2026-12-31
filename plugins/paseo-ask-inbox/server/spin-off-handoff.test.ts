import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PENDING_CARDS_METADATA_KEY, type AskCardData } from "../shared/ask-card";
import { parseAskInboxConfig } from "../shared/settings";
import {
  actOnAskCard,
  finalizeOutboxStructuredCardDelivered,
  retryCardSpinOff,
} from "./card-state";
import { ServerHistoryStore } from "./history-store";
import { ServerMessageOutbox } from "./message-outbox";
import { ServerSettledCardStore } from "./settled-card-store";
import {
  buildSpinOffKey,
  buildSpinOffMessageId,
  ServerSpinOffDispatcher,
} from "./spin-off-handoff";

interface FakeAgentRow {
  id: string;
  workspaceId?: string | null;
  title?: string;
  cwd?: string;
  provider?: string;
  status: string;
  archivedAt: string | null;
  labels?: Record<string, string>;
  metadata: Record<string, unknown>;
  entries?: Array<{
    seqStart: number;
    turnId: string | null;
    timestamp: string;
    item:
      | { type: "user_message"; text: string; messageId?: string; clientMessageId?: string }
      | { type: "assistant_message"; text: string };
  }>;
}

function makeFakePaseo(options: {
  selfServerId?: string;
  localAgents: FakeAgentRow[];
  remoteHosts?: Record<
    string,
    {
      online: boolean;
      agents: FakeAgentRow[];
      failSend?: () => Error | null;
    }
  >;
  onSend?: (record: { serverId: string | null; agentId: string; text: string; messageId?: string }) => Promise<void> | void;
}) {
  const selfServerId = options.selfServerId ?? "srv-local";
  const localMap = new Map(options.localAgents.map((row) => [row.id, row]));
  const sent: Array<{ serverId: string | null; agentId: string; text: string; messageId?: string }> = [];

  const makeAgentsApi = (
    serverId: string | null,
    map: Map<string, FakeAgentRow>,
    failSend?: () => Error | null,
  ) => ({
    async list() {
      return {
        entries: [...map.values()].map((agent) => ({
          agent,
          project: { workspaceName: agent.title ?? "Workspace" },
        })),
        pageInfo: { hasMore: false, nextCursor: null },
      };
    },
    ref(id: string) {
      return {
        id,
        async refresh() {
          const agent = map.get(id);
          return agent ? { agent, project: { workspaceName: agent.title ?? "Workspace" } } : null;
        },
        async send(text: string, sendOpts?: { messageId?: string }) {
          const err = failSend?.();
          if (err) throw err;
          const record = { serverId, agentId: id, text, messageId: sendOpts?.messageId };
          await options.onSend?.(record);
          sent.push(record);
          const agent = map.get(id);
          if (agent) {
            agent.entries ??= [];
            agent.entries.push({
              seqStart: agent.entries.length + 1,
              turnId: `t-${agent.entries.length + 1}`,
              timestamp: new Date().toISOString(),
              item: {
                type: "user_message",
                text,
                ...(sendOpts?.messageId ? { clientMessageId: sendOpts.messageId } : {}),
              },
            });
          }
        },
        async setMetadata(patch: Record<string, unknown>) {
          const agent = map.get(id);
          if (!agent) return;
          for (const [k, v] of Object.entries(patch)) {
            if (v === null) delete agent.metadata[k];
            else agent.metadata[k] = v;
          }
        },
        queue: {
          async list() {
            return { held: false, items: [] };
          },
        },
        timeline: {
          async refetch() {
            const agent = map.get(id);
            return {
              error: null,
              epoch: "1",
              staleCursor: false,
              gap: false,
              agent,
              window: { maxSeq: agent?.entries?.length ?? 0 },
              entries: agent?.entries ?? [],
            };
          },
        },
      };
    },
  });

  const paseo = {
    hosts: {
      async list() {
        return {
          self: { serverId: selfServerId, label: "Local" },
          hosts: [
            { serverId: selfServerId, enabled: true, status: "online" },
            ...Object.entries(options.remoteHosts ?? {}).map(([serverId, host]) => ({
              serverId,
              enabled: true,
              status: host.online ? "online" : "offline",
            })),
          ],
        };
      },
      async client(serverId: string) {
        const remote = options.remoteHosts?.[serverId];
        if (!remote || !remote.online) {
          throw new Error(`Host ${serverId} offline`);
        }
        const remoteMap = new Map(remote.agents.map((row) => [row.id, row]));
        return {
          agents: makeAgentsApi(serverId, remoteMap, remote.failSend),
          async dispose() {},
        };
      },
    },
    workspaces: {
      ref: () => ({ refresh: async () => null }),
    },
    agents: makeAgentsApi(selfServerId, localMap),
  };

  return { paseo: paseo as never, sent, localMap };
}

const sampleTopic = {
  title: "统一重试退避策略",
  question: "是否把所有插件的跨机重试退避收敛成同一套配置契约？",
  context: "当前 ask-inbox 与 smart-router 各自维护退避常量，在跨机离线恢复时行为不一致。",
};

test("buildSpinOffMessageId stays compact (<= 80 chars) for max-length IDs and distinguishes reopenings", () => {
  const longAgent = "a".repeat(128);
  const longCard = "c".repeat(96);
  const open1 = "2027-01-01T00:00:00.000Z";
  const open2 = "2027-01-01T01:00:00.000Z";
  const id1 = buildSpinOffMessageId(longAgent, longCard, open1);
  const id2 = buildSpinOffMessageId(longAgent, longCard, open2);
  assert.equal(id1, buildSpinOffMessageId(longAgent, longCard, open1));
  assert.notEqual(id1, id2);
  assert.ok(id1.length <= 80, `Expected <= 80 chars, got ${id1.length}`);
});

test("resident Bot main session queues spin-off to self instead of misrouting to another Bot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spinoff-bot-main-"));
  try {
    const flowMain: FakeAgentRow = {
      id: "flow-main",
      title: "Flow",
      cwd: "/repo/workflow",
      status: "idle",
      archivedAt: null,
      metadata: { "bot-identity.id": "flow", "bot-identity.primary": true, "ask-inbox.bot-id": "flow" },
    };
    const otherBot: FakeAgentRow = {
      id: "other-bot",
      title: "OtherManager",
      cwd: "/repo/other",
      status: "idle",
      archivedAt: null,
      metadata: { "personal-assistants.bot-id": "primary" },
    };
    const fake = makeFakePaseo({ localAgents: [flowMain, otherBot] });
    const dispatcher = new ServerSpinOffDispatcher({
      filePath: join(dir, "spin-off.json"),
    });
    const res = await dispatcher.enqueueAndWait(
      {
        agentId: "flow-main",
        cardId: "card-1",
        openedAt: "2027-01-01T00:00:00.000Z",
        spinOffTopic: sampleTopic,
        answerSummary: "A. 采用方案 A",
      },
      fake.paseo,
    );
    assert.equal(res.status, "sent");
    assert.equal(res.botAgentId, "flow-main");
    assert.equal(fake.sent.length, 1);
    assert.equal(fake.sent[0]!.agentId, "flow-main");
    assert.match(fake.sent[0]!.text, /Goal: open \(Grill first\)/);
    assert.match(fake.sent[0]!.text, /统一重试退避策略/);
    assert.match(fake.sent[0]!.text, /A\. 采用方案 A/);
    await dispatcher.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resident Bot side topic routes strictly to its own main session and falls back to self (never unrelated primary Bot) when main is archived", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spinoff-bot-topic-"));
  try {
    const sideTopic: FakeAgentRow = {
      id: "amio-topic-1",
      title: "AMIO · 侧题",
      cwd: "/repo/amio",
      status: "idle",
      archivedAt: null,
      metadata: {
        "bot-identity.id": "amio",
        "bot-identity.role": "resident",
        "ask-inbox.bot-id": "amio",
        "ask-inbox.bot-thread": "topic",
      },
    };
    const amioMainLive: FakeAgentRow = {
      id: "amio-main",
      title: "AMIO",
      cwd: "/repo/amio",
      status: "idle",
      archivedAt: null,
      metadata: {
        "bot-identity.id": "amio",
        "bot-identity.role": "resident",
        "ask-inbox.bot-id": "amio",
      },
    };
    const unrelatedPrimary: FakeAgentRow = {
      id: "pa-primary",
      title: "UnrelatedPrimary",
      cwd: "/repo/other",
      status: "idle",
      archivedAt: null,
      metadata: { "personal-assistants.bot-id": "primary" },
    };

    // Case 1: Own main session is live -> must route to amio-main, never pa-primary.
    const liveFake = makeFakePaseo({ localAgents: [sideTopic, amioMainLive, unrelatedPrimary] });
    const d1 = new ServerSpinOffDispatcher({ filePath: join(dir, "d1.json") });
    const res1 = await d1.enqueueAndWait(
      {
        agentId: "amio-topic-1",
        cardId: "card-live",
        openedAt: "2027-01-01T00:00:00.000Z",
        spinOffTopic: sampleTopic,
      },
      liveFake.paseo,
    );
    assert.equal(res1.status, "sent");
    assert.equal(res1.botAgentId, "amio-main");
    await d1.dispose();

    // Case 2: Own main session is archived while a sibling side topic of the same Bot AND an unrelated primary Bot are live
    // -> must fall back strictly to self (amio-topic-1), NEVER sibling side topic or unrelated primary Bot.
    const siblingSideTopic: FakeAgentRow = {
      ...sideTopic,
      id: "amio-topic-2",
      title: "AMIO · 另一侧题",
    };
    const archivedFake = makeFakePaseo({
      localAgents: [
        sideTopic,
        siblingSideTopic,
        { ...amioMainLive, archivedAt: "2027-01-01T00:00:00.000Z" },
        unrelatedPrimary,
      ],
    });
    const d2 = new ServerSpinOffDispatcher({ filePath: join(dir, "d2.json") });
    const res2 = await d2.enqueueAndWait(
      {
        agentId: "amio-topic-1",
        cardId: "card-archived-main",
        openedAt: "2027-01-01T00:00:00.000Z",
        spinOffTopic: sampleTopic,
      },
      archivedFake.paseo,
    );
    assert.equal(res2.status, "sent");
    assert.equal(res2.botAgentId, "amio-topic-1");
    assert.equal(
      archivedFake.sent.some((m) => m.agentId === "amio-topic-2" || m.agentId === "pa-primary"),
      false,
      "Neither sibling side topics nor unrelated primary Bots may receive a side topic's spin-off",
    );
    await d2.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("frozen target persists before send so post-send crash recovery never switches Bots and duplicates elsewhere", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spinoff-freeze-"));
  const filePath = join(dir, "spin-off.json");
  try {
    const task: FakeAgentRow = {
      id: "task-1",
      title: "Feature Task",
      cwd: "/repo/alpha",
      status: "idle",
      archivedAt: null,
      labels: {},
      metadata: {},
    };
    const botA: FakeAgentRow = {
      id: "bot-a",
      title: "AlphaBot",
      cwd: "/repo/alpha",
      status: "idle",
      archivedAt: null,
      metadata: { "personal-assistants.bot-id": "alpha" },
    };
    const botB: FakeAgentRow = {
      id: "bot-b",
      title: "BetaBot",
      cwd: "/repo/alpha",
      status: "idle",
      archivedAt: null,
      metadata: { "personal-assistants.bot-id": "beta" },
    };

    // First attempt: send fails ambiguously AFTER target freeze persisted bot-a.
    let failFirst = true;
    const fake1 = makeFakePaseo({
      localAgents: [task, botA],
      onSend: async () => {
        if (failFirst) {
          failFirst = false;
          throw new Error("socket closed after enqueue");
        }
      },
    });
    const d1 = new ServerSpinOffDispatcher({
      filePath,
      getConfig: () =>
        parseAskInboxConfig({
          projectRules: [{ key: "alpha", label: "Alpha", order: 1, pathFragments: ["/alpha"], botMatch: "AlphaBot" }],
        }),
    });
    const failed = await d1.enqueueAndWait(
      {
        agentId: "task-1",
        cardId: "card-freeze",
        openedAt: "2027-01-01T00:00:00.000Z",
        spinOffTopic: sampleTopic,
      },
      fake1.paseo,
    );
    assert.equal(failed.status, "failed");
    const key = buildSpinOffKey("task-1", "card-freeze", "2027-01-01T00:00:00.000Z");
    assert.equal(d1.getEntryForTests(key)?.frozenTarget?.botAgentId, "bot-a");
    await d1.dispose();

    // Restart with project rules now pointing at bot-b: retry MUST still target frozen bot-a with same messageId.
    const fake2 = makeFakePaseo({ localAgents: [task, botA, botB] });
    const d2 = new ServerSpinOffDispatcher({
      filePath,
      getConfig: () =>
        parseAskInboxConfig({
          projectRules: [{ key: "alpha", label: "Alpha", order: 1, pathFragments: ["/alpha"], botMatch: "BetaBot" }],
        }),
    });
    const retried = await d2.retry(
      {
        agentId: "task-1",
        cardId: "card-freeze",
        openedAt: "2027-01-01T00:00:00.000Z",
        spinOffTopic: sampleTopic,
      },
      fake2.paseo,
    );
    assert.equal(retried.status, "sent");
    assert.equal(retried.botAgentId, "bot-a");
    assert.equal(fake2.sent.length, 1);
    assert.equal(fake2.sent[0]!.agentId, "bot-a");
    assert.equal(
      fake2.sent[0]!.messageId,
      buildSpinOffMessageId("task-1", "card-freeze", "2027-01-01T00:00:00.000Z"),
    );
    await d2.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("outbox structured card settles primary without stalling FIFO, isolates Manager failure, supports retry, and rejects unchecked retry or mismatched concurrent submits", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spinoff-outbox-"));
  try {
    const openedAt = "2027-01-01T00:00:00.000Z";
    const card: AskCardData = {
      cardId: "card-outbox",
      createdAt: openedAt,
      status: "pending",
      questions: [
        {
          id: "q-1",
          number: 1,
          title: "选哪个方案？",
          options: [{ letter: "A", label: "方案 A", recommended: true }],
          multiSelect: false,
          allowCustom: true,
        },
      ],
      spinOffTopic: sampleTopic,
    };
    const task: FakeAgentRow = {
      id: "task-outbox",
      title: "Outbox Task",
      cwd: "/repo/workflow",
      provider: "antigravity",
      status: "idle",
      archivedAt: null,
      labels: {},
      metadata: { [PENDING_CARDS_METADATA_KEY]: [card] },
      entries: [],
    };
    const remoteBot: FakeAgentRow = {
      id: "remote-flow",
      title: "Flow",
      cwd: "/repo/workflow",
      status: "idle",
      archivedAt: null,
      metadata: { "personal-assistants.bot-id": "primary" },
    };

    const remoteHostState = { online: false, agents: [remoteBot] };
    const fake = makeFakePaseo({
      localAgents: [task],
      remoteHosts: { "srv-remote": remoteHostState },
    });
    const historyStore = new ServerHistoryStore({
      filePath: join(dir, "history.json"),
      serverId: "srv-local",
      hostLabel: "Local",
    });
    const settledCards = new ServerSettledCardStore({
      directory: join(dir, "settled"),
      readHistory: (id) => historyStore.listForAgent(id),
    });

    const spinOffUpdated = Promise.withResolvers<string>();
    const spinOffDispatcher = new ServerSpinOffDispatcher({
      filePath: join(dir, "spin-off.json"),
      onDispatchUpdated: async ({ agentId, cardId, openedAt: open, dispatch }) => {
        await settledCards.applySpinOffDispatch(agentId, cardId, open, dispatch);
        await historyStore.applySpinOffDispatch(agentId, cardId, open, dispatch);
        if (dispatch.status === "failed") spinOffUpdated.resolve(dispatch.error ?? "failed");
      },
    });
    const outbox = new ServerMessageOutbox({
      filePath: join(dir, "outbox.json"),
      handlers: {
        onDelivered: async (entry, paseo) => {
          if (entry.kind === "structured-card") {
            await finalizeOutboxStructuredCardDelivered(entry, paseo, callbacks);
          }
        },
        onFailed: async () => {},
        onUncertain: async () => {},
      },
    });
    const callbacks = {
      settledCards,
      outbox,
      spinOffDispatcher,
      onHistoryRecorded: (record: Parameters<ServerHistoryStore["append"]>[0]) =>
        historyStore.append(record),
    };

    // Submit with dispatchSpinOff: true while remote Manager host is offline.
    const ack = await actOnAskCard(
      {
        action: "answer",
        agentId: "task-outbox",
        cardId: "card-outbox",
        answerText: "A. 方案 A",
        openedAt,
        asyncDelivery: true,
        dispatchSpinOff: true,
      },
      fake.paseo,
      callbacks,
    );
    assert.equal(ack.status, "answered");
    assert.equal(ack.spinOffStatus, "pending");

    // Concurrent same-answer submit with DIFFERENT dispatchSpinOff flag while active must be rejected.
    await assert.rejects(
      actOnAskCard(
        {
          action: "answer",
          agentId: "task-outbox",
          cardId: "card-outbox",
          answerText: "A. 方案 A",
          openedAt,
          asyncDelivery: true,
          dispatchSpinOff: false,
        },
        fake.paseo,
        callbacks,
      ),
      /ASK_INBOX_SEND_REJECTED/,
    );

    // Wait for background spin-off attempt to record failure; primary card must stay answered!
    const failedErr = await spinOffUpdated.promise;
    assert.ok(failedErr.length > 0);
    const settledAfterFail = await settledCards.getCard("task-outbox", "card-outbox");
    assert.equal(settledAfterFail?.status, "answered");
    assert.equal(settledAfterFail?.spinOffDispatch?.status, "failed");
    assert.equal(task.metadata[PENDING_CARDS_METADATA_KEY], undefined);

    // Bring remote Manager host online and retry via retryCardSpinOff.
    remoteHostState.online = true;
    const retryRes = await retryCardSpinOff(
      { agentId: "task-outbox", cardId: "card-outbox", openedAt },
      fake.paseo,
      callbacks,
    );
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.status, "sent");
    assert.equal(retryRes.botName, "Flow");
    const settledAfterRetry = await settledCards.getCard("task-outbox", "card-outbox");
    assert.equal(settledAfterRetry?.spinOffDispatch?.status, "sent");
    assert.equal(settledAfterRetry?.spinOffDispatch?.botAgentId, "remote-flow");
    const histAfterRetry = await historyStore.listForAgent("task-outbox");
    assert.equal(histAfterRetry[0]?.spinOffDispatch?.status, "sent");

    // Unchecked answered card must reject retryCardSpinOff.
    const uncheckedCard: AskCardData = {
      ...card,
      cardId: "card-unchecked",
      status: "answered",
      answeredAt: "2027-01-01T00:05:00.000Z",
      answeredText: "A",
    };
    await settledCards.record("task-outbox", [uncheckedCard]);
    const refuseUnchecked = await retryCardSpinOff(
      { agentId: "task-outbox", cardId: "card-unchecked", openedAt },
      fake.paseo,
      callbacks,
    );
    assert.equal(refuseUnchecked.ok, false);
    assert.match(refuseUnchecked.error ?? "", /未勾选/);

    await outbox.dispose();
    await spinOffDispatcher.dispose();
    await settledCards.dispose();
    await historyStore.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("archived or dismissed card never dispatches spin-off during outbox projection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spinoff-archived-"));
  try {
    const openedAt = "2027-01-01T00:00:00.000Z";
    const archivedTask: FakeAgentRow = {
      id: "task-archived",
      title: "Archived Task",
      cwd: "/repo/workflow",
      status: "closed",
      archivedAt: "2027-01-01T00:01:00.000Z",
      metadata: {},
    };
    const primaryBot: FakeAgentRow = {
      id: "flow",
      title: "Flow",
      cwd: "/repo/workflow",
      status: "idle",
      archivedAt: null,
      metadata: { "personal-assistants.bot-id": "primary" },
    };
    const fake = makeFakePaseo({ localAgents: [archivedTask, primaryBot] });
    const historyStore = new ServerHistoryStore({ filePath: join(dir, "h.json") });
    const settledCards = new ServerSettledCardStore({
      directory: join(dir, "s"),
      readHistory: (id) => historyStore.listForAgent(id),
    });
    const spinOffDispatcher = new ServerSpinOffDispatcher({ filePath: join(dir, "sp.json") });

    await settledCards.record("task-archived", [
      {
        cardId: "card-arc",
        createdAt: openedAt,
        status: "dismissed",
        answeredAt: "2027-01-01T00:00:30.000Z",
        questions: [
          {
            id: "q-1",
            number: 1,
            title: "Continue?",
            options: [],
            multiSelect: false,
            allowCustom: true,
          },
        ],
        spinOffTopic: sampleTopic,
      },
    ]);

    await finalizeOutboxStructuredCardDelivered(
      {
        kind: "structured-card",
        id: "outbox-1",
        revision: 1,
        agentId: "task-archived",
        workspaceId: null,
        messageId: "ask-inbox:answer:card-arc",
        outgoingText: "Yes",
        deliveryState: "delivered",
        projectionState: "pending",
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
        cardId: "card-arc",
        openedAt,
        answerText: "Yes",
        dispatchSpinOff: true,
        spinOffTopic: sampleTopic,
        settledAt: "2027-01-01T00:00:40.000Z",
      },
      fake.paseo,
      { settledCards, spinOffDispatcher },
    );

    assert.equal(fake.sent.length, 0, "Dismissed/archived card must never send a spin-off");
    assert.equal(
      spinOffDispatcher.getEntryForTests(buildSpinOffKey("task-archived", "card-arc", openedAt)),
      undefined,
    );

    await spinOffDispatcher.dispose();
    await settledCards.dispose();
    await historyStore.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sync actOnAskCard returns immediately without blocking on remote Manager scan and recover waits for waitReady before reading projectRules", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spinoff-sync-ready-"));
  try {
    const openedAt = "2027-01-01T00:00:00.000Z";
    const card: AskCardData = {
      cardId: "card-sync",
      createdAt: openedAt,
      status: "pending",
      questions: [
        {
          id: "q-1",
          number: 1,
          title: "Proceed?",
          options: [{ letter: "A", label: "Yes", recommended: true }],
          multiSelect: false,
          allowCustom: true,
        },
      ],
      spinOffTopic: sampleTopic,
    };
    const task: FakeAgentRow = {
      id: "task-sync",
      title: "Sync Task",
      cwd: "/repo/alpha",
      status: "idle",
      archivedAt: null,
      labels: {},
      metadata: { [PENDING_CARDS_METADATA_KEY]: [card] },
      entries: [],
    };
    const alphaBot: FakeAgentRow = {
      id: "alpha-bot",
      title: "AlphaManager",
      cwd: "/repo/alpha",
      status: "idle",
      archivedAt: null,
      metadata: { "personal-assistants.bot-id": "alpha" },
    };
    const fallbackPrimary: FakeAgentRow = {
      id: "pa-primary",
      title: "Primary",
      cwd: "/repo/other",
      status: "idle",
      archivedAt: null,
      metadata: { "personal-assistants.bot-id": "primary" },
    };

    const settingsGate = Promise.withResolvers<void>();
    const spinOffSettled = Promise.withResolvers<string>();
    let loadedRules: ReturnType<typeof parseAskInboxConfig> = parseAskInboxConfig({});
    const fake = makeFakePaseo({ localAgents: [task, alphaBot, fallbackPrimary] });
    const historyStore = new ServerHistoryStore({ filePath: join(dir, "h.json") });
    const settledCards = new ServerSettledCardStore({
      directory: join(dir, "s"),
      readHistory: (id) => historyStore.listForAgent(id),
    });
    const spinOffDispatcher = new ServerSpinOffDispatcher({
      filePath: join(dir, "sp.json"),
      getConfig: () => loadedRules,
      waitReady: () => settingsGate.promise,
      onDispatchUpdated: async ({ agentId, cardId, openedAt: open, dispatch }) => {
        await settledCards.applySpinOffDispatch(agentId, cardId, open, dispatch);
        if (dispatch.status === "sent") spinOffSettled.resolve(dispatch.botAgentId ?? "");
      },
    });

    // Sync actOnAskCard (no asyncDelivery) MUST return immediately even while settingsGate / remote routing is pending!
    const res = await actOnAskCard(
      {
        action: "answer",
        agentId: "task-sync",
        cardId: "card-sync",
        answerText: "A. Yes",
        openedAt,
        dispatchSpinOff: true,
      },
      fake.paseo,
      { settledCards, spinOffDispatcher, useAsyncOutbox: false },
    );
    assert.equal(res.status, "answered");
    assert.equal(res.spinOffStatus, "pending");
    assert.equal(fake.sent.filter((m) => m.agentId !== "task-sync").length, 0);

    // Load projectRules and release settingsGate -> background spin-off must route to AlphaManager, not fallbackPrimary.
    loadedRules = parseAskInboxConfig({
      projectRules: [{ key: "alpha", label: "Alpha", order: 1, pathFragments: ["/alpha"], botMatch: "AlphaManager" }],
    });
    settingsGate.resolve();
    const routedBotId = await spinOffSettled.promise;
    assert.equal(routedBotId, "alpha-bot");

    await spinOffDispatcher.dispose();
    await settledCards.dispose();
    await historyStore.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
