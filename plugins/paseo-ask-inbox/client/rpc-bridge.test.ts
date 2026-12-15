import assert from "node:assert/strict";
import { mock, test } from "bun:test";
import type { PluginClientContext, PluginHostSummary } from "@getpaseo/plugin/client";
import type { HostInboxSnapshot } from "../shared/inbox-snapshot";
import {
  actOnAskCardRpc,
  handoffErroredAgentRpc,
  inboxEventsSub,
  inboxSnapshotRpc,
  listSchedulesMetaRpc,
  restorePendingCardsRpc,
} from "../shared/rpc";
import {
  HISTORY_METADATA_KEY,
  READ_AT_METADATA_KEY,
  type ErrorInboxItem,
  type InboxHistoryEntry,
  type NativeQuestionInboxItem,
  type PermissionInboxItem,
  type ReportInboxItem,
  type StructuredQuestionInboxItem,
  type TextQuestionInboxItem,
} from "../shared/types";

const mockPaseoClients = new Map<string, unknown>();

mock.module("react-native", () => ({
  Platform: { OS: "web" },
}));

mock.module("@getpaseo/plugin/client", () => ({
  getPaseoClient: (serverId: string) => {
    const client = mockPaseoClients.get(serverId);
    if (!client) throw new Error(`Host ${serverId} offline`);
    return client;
  },
  useHosts: () => [],
  useRpc: () => async () => {
    throw new Error("no local rpc");
  },
}));

const {
  deriveCrossHostInboxView,
  getAllHostInboxSlots,
  getDismissedAgentsMap,
  getSettledAtMap,
  isHostSubscriptionActive,
  receiveHostSnapshot,
  resetCrossHostStoreForTests,
  syncKnownHostSummaries,
} = await import("./cross-host-store");
const {
  getDraftPayload,
  resetDraftStoreForTests,
  upsertLocalDraft,
} = await import("./draft-store");
const {
  acknowledgeErrorItem,
  deriveInboxHistoryLoading,
  dismissNativeQuestion,
  dismissStructuredQuestion,
  dismissTextQuestion,
  fetchHostHistoryEntries,
  handoffErroredAgentToBotAction,
  markHistoryReportUnread,
  markReportAsRead,
  respondPermissionApproval,
  restoreDismissedHistoryQuestion,
  retryErroredAgent,
  sendInboxAnswer,
  sendReportAnnotations,
  submitInlineAskCardAnswer,
} = await import("./inbox-data");
const {
  actOnCardOnHost,
  clearScheduleMetaCache,
  connectInboxHostRpc,
  ensureHostSubscription,
  fetchHostScheduleMap,
  focusAgentOnHost,
  handoffErroredAgentOnHost,
  refreshHostInboxOnServer,
  resetRpcBridgeForTests,
} = await import("./rpc-bridge");

function createFakeHostClient(options: {
  serverId?: string;
  hangConnect?: boolean;
  connectDelayMs?: number;
  snapshotDelayMs?: number;
  schedules?: Array<{ id: string; name: string; archiveOnFinish: boolean }>;
  actCardStatus?: "answered" | "dismissed" | "stale" | "reopened";
  onRpc?: (name: string, input: unknown) => void;
  focusResult?: boolean;
}): PluginClientContext {
  const serverId = options.serverId ?? "srv_unknown";
  const snapshot: HostInboxSnapshot = {
    serverId,
    hostLabel: serverId,
    generatedAtMs: Date.now(),
    revision: 1,
    items: [],
    primaryReturnTarget: null,
  };

  const client = {
    paseo: {
      hosts: {
        list: () => {
          if (options.hangConnect) {
            return new Promise<never>(() => {});
          }
          if (options.connectDelayMs && options.connectDelayMs > 0) {
            return new Promise((resolve) => {
              setTimeout(() => resolve({ self: { serverId } }), options.connectDelayMs);
            });
          }
          return Promise.resolve({ self: { serverId } });
        },
      },
    },
    subscribe: () => ({
      ready: new Promise<void>(() => {}),
      release: async () => {},
    }),
    rpc: async (contract: unknown, input: unknown) => {
      const name = (contract as { name?: string })?.name ?? "unknown";
      options.onRpc?.(name, input);
      if (contract === inboxSnapshotRpc) {
        if (options.snapshotDelayMs) {
          await new Promise((resolve) => setTimeout(resolve, options.snapshotDelayMs));
        }
        return snapshot;
      }
      if (contract === listSchedulesMetaRpc) {
        return { schedules: options.schedules ?? [] };
      }
      if (contract === actOnAskCardRpc) {
        return { status: options.actCardStatus ?? "answered" };
      }
      if (contract === handoffErroredAgentRpc) {
        return { ok: true, botName: "Alpha", botAgentId: "bot-alpha" };
      }
      if (contract === restorePendingCardsRpc) {
        return { failed: 0 };
      }
      return {};
    },
    composers: () =>
      options.focusResult === false
        ? []
        : [
            {
              focus: async () => {},
            },
          ],
  };

  return client as unknown as PluginClientContext;
}

test("Host C hanging connect() never blocks Host A/Host B snapshot refresh, schedules, card actions, focus, or history", async () => {
  mockPaseoClients.clear();
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  clearScheduleMetaCache();

  const hostARpcCalls: string[] = [];
  const hostBRpcCalls: string[] = [];

  // Mount Host C first with a permanently hanging hosts.list() promise.
  const disconnectHostC = connectInboxHostRpc(
    createFakeHostClient({ serverId: "srv_host_c", hangConnect: true }),
    { connectTimeoutMs: 60_000 },
  );
  // Mount Host A and Host B with fast connects (15ms delay so waitForHostRpcBundle exercises the connect wait path).
  const disconnectHostA = connectInboxHostRpc(
    createFakeHostClient({
      serverId: "srv_host_a",
      connectDelayMs: 15,
      schedules: [{ id: "sched-host-a", name: "Nova 每日开工", archiveOnFinish: false }],
      onRpc: (name) => hostARpcCalls.push(name),
    }),
  );
  const disconnectHostB = connectInboxHostRpc(
    createFakeHostClient({
      serverId: "srv_host_b",
      connectDelayMs: 20,
      schedules: [{ id: "sched-host-b", name: "每日简报", archiveOnFinish: false }],
      onRpc: (name) => hostBRpcCalls.push(name),
    }),
  );

  try {
    const started = Date.now();
    const [hostASnap, hostBSnap, hostASched, hostBSched, cardRes, handoffRes, focused] = await Promise.all([
      refreshHostInboxOnServer("srv_host_a", true, 2_000),
      refreshHostInboxOnServer("srv_host_b", true, 2_000),
      fetchHostScheduleMap("srv_host_a", true),
      fetchHostScheduleMap("srv_host_b", true),
      actOnCardOnHost("srv_host_a", { agentId: "a1", cardId: "c1", action: "answer", answerText: "A" }),
      handoffErroredAgentOnHost("srv_host_a", {
        agentId: "a2",
        errorMessage: "boom",
        turnId: "t1",
      }),
      focusAgentOnHost("srv_host_a", "a1"),
    ]);
    const elapsedMs = Date.now() - started;

    assert.ok(
      elapsedMs < 1_000,
      `expected fast resolution without waiting on Host C, took ${elapsedMs}ms`,
    );
    assert.equal(hostASnap?.serverId, "srv_host_a");
    assert.equal(hostBSnap?.serverId, "srv_host_b");
    assert.equal(hostASched.get("sched-host-a")?.name, "Nova 每日开工");
    assert.equal(hostBSched.get("sched-host-b")?.name, "每日简报");
    assert.equal(cardRes.status, "answered");
    assert.equal(handoffRes.botName, "Alpha");
    assert.equal(focused, true);
    assert.ok(hostARpcCalls.includes("ask-inbox.snapshot"));
    assert.ok(hostBRpcCalls.includes("ask-inbox.snapshot"));

    // History fetch for Host A uses fetchHostScheduleMap internally and must also resolve immediately while Host C hangs.
    const nowIso = new Date().toISOString();
    const fakeM4PaseoClient = {
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "hist-agent-1",
                title: "Daily Start",
                workspaceId: "wks-1",
                cwd: "/Users/demo/notes",
                provider: "better-paseo-antigravity",
                labels: { "paseo.schedule-id": "sched-host-a" },
                metadata: {
                  [HISTORY_METADATA_KEY]: {
                    kind: "report",
                    action: "read",
                    handledAt: nowIso,
                    title: "Nova 每日开工",
                    projectKey: "workflow",
                    projectLabel: "Workspace",
                    summary: "今日待办",
                    isBot: false,
                    scheduleId: "sched-host-a",
                  },
                },
              },
              project: { projectName: "notes", workspaceName: "Nova" },
            },
            {
              agent: {
                id: "hist-agent-delegated",
                title: "报错交办任务",
                workspaceId: "wks-2",
                cwd: "/Users/demo/notes",
                provider: "codex",
                labels: {},
                metadata: {
                  [HISTORY_METADATA_KEY]: {
                    kind: "error",
                    action: "delegated",
                    handledAt: nowIso,
                    title: "报错交办任务",
                    projectKey: "workflow",
                    projectLabel: "Workspace",
                    summary: "rate limit",
                    responsePreview: "已交由 Bot 切模",
                    isBot: false,
                    scheduleId: null,
                  },
                },
              },
              project: { projectName: "notes", workspaceName: "Nova" },
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      },
    };
    const historyStart = Date.now();
    const historyEntries = await fetchHostHistoryEntries(
      { serverId: "srv_host_a", label: "Host A", status: "online" },
      { client: fakeM4PaseoClient as never },
    );
    assert.ok(Date.now() - historyStart < 1_000, "history fetch must not block on Host C connect");
    assert.equal(historyEntries.length, 2);
    assert.ok(historyEntries.some((entry) => entry.action === "delegated"));
    assert.equal(historyEntries[0]?.title, "Nova 每日开工");

    // History loading indicator also unblocks as soon as one online host resolves.
    assert.equal(
      deriveInboxHistoryLoading({
        enabled: true,
        entryCount: 0,
        queryStates: [{ isPending: false }, { isPending: true }],
      }),
      false,
    );
    assert.equal(
      deriveInboxHistoryLoading({
        enabled: true,
        entryCount: 0,
        queryStates: [{ isPending: true }, { isPending: true }],
      }),
      true,
    );

    // Refreshing the hanging Host C host itself must stay strictly inside its timeout budget.
    const hostCStart = Date.now();
    await assert.rejects(
      () => refreshHostInboxOnServer("srv_host_c", true, 90),
      /HOST_SNAPSHOT_TIMEOUT/,
    );
    const hostCElapsed = Date.now() - hostCStart;
    assert.ok(
      hostCElapsed >= 70 && hostCElapsed < 500,
      `Host C refresh timeout must honor budget cleanly (actual: ${hostCElapsed}ms)`,
    );
  } finally {
    disconnectHostA();
    disconnectHostB();
    disconnectHostC();
  }
});

test("offline and connecting host mutation guards block every mutating action without cross-host misrouting or draft loss", async () => {
  mockPaseoClients.clear();
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  resetDraftStoreForTests();

  let hostACalls = 0;
  const disconnectHostA = connectInboxHostRpc(
    createFakeHostClient({
      serverId: "srv_host_a",
      onRpc: (name) => {
        if (name !== restorePendingCardsRpc.name) hostACalls += 1;
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 10));

  const hosts: PluginHostSummary[] = [
    { serverId: "srv_host_a", label: "Host A", status: "online" },
    { serverId: "srv_host_c", label: "Host C", status: "offline" },
    { serverId: "srv_host_b", label: "Host B", status: "connecting" },
  ];
  syncKnownHostSummaries(hosts);

  const now = Date.now();
  const structuredItem: StructuredQuestionInboxItem = {
    fingerprint: "card:srv_host_c:a1:c1",
    kind: "structured-question",
    serverId: "srv_host_c",
    hostLabel: "Host C",
    agentId: "a1",
    workspaceId: "w1",
    agentTitle: "Host C Card",
    workspaceTitle: "Alpha",
    provider: "claude",
    projectKey: "alpha",
    projectLabel: "Alpha",
    projectOrder: 10,
    isBot: false,
    scheduleId: null,
    askedAt: now,
    questions: [
      {
        id: "q-1",
        number: 1,
        title: "Choose",
        options: [{ letter: "A", label: "Option A", recommended: true }],
        multiSelect: false,
        allowCustom: true,
      },
    ],
    precedingContext: "",
    replyPromptSummary: "",
    cardId: "c1",
    createdAtIso: new Date(now).toISOString(),
    cardData: {
      cardId: "c1",
      createdAt: new Date(now).toISOString(),
      status: "pending",
      questions: [
        {
          id: "q-1",
          number: 1,
          title: "Choose",
          options: [{ letter: "A", label: "Option A", recommended: true }],
          multiSelect: false,
          allowCustom: true,
        },
      ],
    },
  };
  const textItem: TextQuestionInboxItem = {
    fingerprint: "text:srv_host_c:a2:100:h",
    kind: "text-question",
    serverId: "srv_host_c",
    hostLabel: "Host C",
    agentId: "a2",
    workspaceId: "w1",
    agentTitle: "Host C Text",
    workspaceTitle: "Alpha",
    provider: "claude",
    projectKey: "alpha",
    projectLabel: "Alpha",
    projectOrder: 10,
    isBot: false,
    scheduleId: null,
    askedAt: now,
    questions: structuredItem.questions,
    precedingContext: "",
    replyPromptSummary: "",
    replyText: "Choose?",
  };
  const nativeItem: NativeQuestionInboxItem = {
    fingerprint: "native:srv_host_b:a3:req-1",
    kind: "native-question",
    serverId: "srv_host_b",
    hostLabel: "Host B",
    agentId: "a3",
    workspaceId: "w1",
    agentTitle: "Host B Native",
    workspaceTitle: "Workflow",
    provider: "codex",
    projectKey: "workflow",
    projectLabel: "Workspace",
    projectOrder: 40,
    isBot: false,
    scheduleId: null,
    askedAt: now,
    questions: structuredItem.questions,
    precedingContext: "",
    replyPromptSummary: "",
    requestId: "req-1",
    requestName: "ask",
    rawInput: {},
  };
  const permItem: PermissionInboxItem = {
    fingerprint: "perm:srv_host_c:a4:req-2",
    kind: "permission",
    serverId: "srv_host_c",
    hostLabel: "Host C",
    agentId: "a4",
    workspaceId: "w1",
    agentTitle: "Host C Perm",
    workspaceTitle: "Alpha",
    provider: "claude",
    projectKey: "alpha",
    projectLabel: "Alpha",
    projectOrder: 10,
    isBot: false,
    scheduleId: null,
    askedAt: now,
    requestId: "req-2",
    requestKind: "tool",
    requestName: "bash",
    requestTitle: "Run bash",
    description: "Run command",
    inputPreview: "ls",
    rawInput: {},
  };
  const reportItem: ReportInboxItem = {
    fingerprint: "report:srv_host_c:a5:100:r",
    kind: "report",
    serverId: "srv_host_c",
    hostLabel: "Host C",
    agentId: "a5",
    workspaceId: "w1",
    agentTitle: "Host C Report",
    workspaceTitle: "Output",
    provider: "better-paseo-antigravity",
    projectKey: "output",
    projectLabel: "Reading",
    projectOrder: 30,
    isBot: false,
    scheduleId: "sched-1",
    askedAt: now,
    replyText: "Summary",
    summary: "Summary",
    blocks: [{ id: "b-1", kind: "paragraph", markdown: "Summary", quoteText: "Summary" }],
    lastReplyAtIso: new Date(now).toISOString(),
  };
  const errorItem: ErrorInboxItem = {
    fingerprint: "err:srv_host_c:a6:2026:e",
    kind: "error",
    serverId: "srv_host_c",
    hostLabel: "Host C",
    agentId: "a6",
    workspaceId: "w1",
    agentTitle: "Host C Error",
    workspaceTitle: "Alpha",
    provider: "claude",
    projectKey: "alpha",
    projectLabel: "Alpha",
    projectOrder: 10,
    isBot: false,
    scheduleId: null,
    askedAt: now,
    errorMessage: "Crash",
    occurredAtIso: new Date(now).toISOString(),
    turnId: "t1",
  };
  const historyEntry: InboxHistoryEntry = {
    id: "srv_host_c:a5:100",
    serverId: "srv_host_c",
    hostLabel: "Host C",
    agentId: "a5",
    workspaceId: "w1",
    provider: "claude",
    kind: "report",
    action: "read",
    handledAtMs: now,
    replyAtIso: new Date(now).toISOString(),
    title: "Host C Report",
    projectKey: "output",
    projectLabel: "Reading",
    summary: "Summary",
    responsePreview: "",
    askedPromptText: "",
    isBot: false,
    scheduleId: "sched-1",
    archived: false,
  };

  // Persist a local draft for the offline Host C card to verify failed offline submits keep the draft intact.
  upsertLocalDraft({
    fingerprint: structuredItem.fingerprint,
    serverId: "srv_host_c",
    agentId: "a1",
    payload: {
      kind: "question",
      answers: { "q-1": { letters: ["A"], customText: "离线草稿不能丢", useCustom: false } },
      activeIndex: 0,
      holdBeforeSend: false,
    },
    immediate: true,
    skipRemoteSync: true,
  });

  try {
    const answerDraft = {
      "q-1": { letters: ["A"], customText: "", useCustom: false },
    };
    await assert.rejects(() => sendInboxAnswer(structuredItem, answerDraft), /Host C 当前离线/);
    await assert.rejects(() => sendInboxAnswer(textItem, answerDraft), /Host C 当前离线/);
    await assert.rejects(() => sendInboxAnswer(nativeItem, answerDraft), /Host B 正在连接中/);
    await assert.rejects(() => dismissStructuredQuestion(structuredItem), /Host C 当前离线/);
    await assert.rejects(() => dismissTextQuestion(textItem), /Host C 当前离线/);
    await assert.rejects(() => dismissNativeQuestion(nativeItem), /Host B 正在连接中/);
    await assert.rejects(() => respondPermissionApproval(permItem, "allow"), /Host C 当前离线/);
    await assert.rejects(() => markReportAsRead(reportItem), /Host C 当前离线/);
    await assert.rejects(() => sendReportAnnotations(reportItem, {}, "note"), /Host C 当前离线/);
    await assert.rejects(() => retryErroredAgent(errorItem), /Host C 当前离线/);
    await assert.rejects(() => handoffErroredAgentToBotAction(errorItem), /Host C 当前离线/);
    await assert.rejects(() => acknowledgeErrorItem(errorItem), /Host C 当前离线/);
    await assert.rejects(() => markHistoryReportUnread(historyEntry), /Host C 当前离线/);
    await assert.rejects(() => restoreDismissedHistoryQuestion(historyEntry), /Host C 当前离线/);

    assert.equal(await focusAgentOnHost("srv_host_c", "a1"), false);
    assert.equal(await focusAgentOnHost("srv_host_b", "a3"), false);
    assert.equal(hostACalls, 0, "offline Host C/Host B actions must never misroute to online Host A host");
    assert.equal(
      getDraftPayload(structuredItem.fingerprint, "question")?.answers["q-1"]?.customText,
      "离线草稿不能丢",
      "draft must be preserved when offline guard blocks submission",
    );
  } finally {
    disconnectHostA();
  }
});

test("mutating an already-settled cached item on an online host returns stale, clears draft, and settles local cache", async () => {
  mockPaseoClients.clear();
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  resetDraftStoreForTests();

  const now = Date.now();
  const hosts: PluginHostSummary[] = [{ serverId: "srv_host_a", label: "Host A", status: "online" }];
  syncKnownHostSummaries(hosts);

  const staleCard: StructuredQuestionInboxItem = {
    fingerprint: "card:srv_host_a:a-stale:c-stale",
    kind: "structured-question",
    serverId: "srv_host_a",
    hostLabel: "Host A",
    agentId: "a-stale",
    workspaceId: "w1",
    agentTitle: "Already answered card",
    workspaceTitle: "Alpha",
    provider: "claude",
    projectKey: "alpha",
    projectLabel: "Alpha",
    projectOrder: 10,
    isBot: false,
    scheduleId: null,
    askedAt: now - 5_000,
    questions: [
      {
        id: "q-1",
        number: 1,
        title: "Choose",
        options: [{ letter: "A", label: "Option A", recommended: true }],
        multiSelect: false,
        allowCustom: true,
      },
    ],
    precedingContext: "",
    replyPromptSummary: "",
    cardId: "c-stale",
    createdAtIso: new Date(now - 5_000).toISOString(),
    cardData: {
      cardId: "c-stale",
      createdAt: new Date(now - 5_000).toISOString(),
      status: "pending",
      questions: [
        {
          id: "q-1",
          number: 1,
          title: "Choose",
          options: [{ letter: "A", label: "Option A", recommended: true }],
          multiSelect: false,
          allowCustom: true,
        },
      ],
    },
  };

  const alreadyReadReport: ReportInboxItem = {
    fingerprint: `report:srv_host_a:rep-stale:${now - 5_000}:r`,
    kind: "report",
    serverId: "srv_host_a",
    hostLabel: "Host A",
    agentId: "rep-stale",
    workspaceId: "w1",
    agentTitle: "Already read report",
    workspaceTitle: "Output",
    provider: "better-paseo-antigravity",
    projectKey: "output",
    projectLabel: "Reading",
    projectOrder: 30,
    isBot: false,
    scheduleId: "sched-1",
    askedAt: now - 5_000,
    replyText: "Daily",
    summary: "Daily",
    blocks: [{ id: "b-1", kind: "paragraph", markdown: "Daily", quoteText: "Daily" }],
    lastReplyAtIso: new Date(now - 5_000).toISOString(),
  };

  receiveHostSnapshot(
    {
      serverId: "srv_host_a",
      hostLabel: "Host A",
      generatedAtMs: now - 2_000,
      revision: 1,
      items: [staleCard, alreadyReadReport],
      primaryReturnTarget: null,
    },
    "subscription",
    now - 2_000,
  );

  upsertLocalDraft({
    fingerprint: staleCard.fingerprint,
    serverId: "srv_host_a",
    agentId: "a-stale",
    payload: {
      kind: "question",
      answers: { "q-1": { letters: ["A"], customText: "old draft", useCustom: false } },
      activeIndex: 0,
      holdBeforeSend: false,
    },
    immediate: true,
    skipRemoteSync: true,
  });

  const disconnectHostA = connectInboxHostRpc(
    createFakeHostClient({
      serverId: "srv_host_a",
      actCardStatus: "stale",
    }),
  );
  mockPaseoClients.set("srv_host_a", {
    agents: {
      ref: () => ({
        refresh: async () => ({
          agent: {
            id: "rep-stale",
            archivedAt: null,
            metadata: { [READ_AT_METADATA_KEY]: new Date(now).toISOString() },
          },
        }),
        setMetadata: async () => {
          throw new Error("should not rewrite metadata on already-read report");
        },
      }),
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 10));

  try {
    const cardRes = await submitInlineAskCardAnswer({
      serverId: "srv_host_a",
      agentId: "a-stale",
      cardData: staleCard.cardData,
      draft: { "q-1": { letters: ["A"], customText: "", useCustom: false } },
    });
    assert.equal(cardRes.status, "stale");
    assert.equal(getDraftPayload(staleCard.fingerprint, "question"), null);

    const reportRes = await markReportAsRead(alreadyReadReport);
    assert.equal(reportRes.status, "stale");

    const view = deriveCrossHostInboxView({
      hosts,
      slots: getAllHostInboxSlots(),
      settledAt: getSettledAtMap(),
      dismissedAgents: getDismissedAgentsMap(),
      nowMs: Date.now(),
    });
    assert.equal(view.items.length, 0);
  } finally {
    disconnectHostA();
    mockPaseoClients.clear();
  }
});

test("per-host connect timeout clears stalled connect attempt so host can recover cleanly on retry", async () => {
  mockPaseoClients.clear();
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();

  let attemptCount = 0;
  const recoveringClient = {
    paseo: {
      hosts: {
        list: () => {
          attemptCount += 1;
          if (attemptCount === 1) {
            return new Promise<never>(() => {});
          }
          return Promise.resolve({ self: { serverId: "srv_host_c" } });
        },
      },
    },
    subscribe: () => ({
      ready: new Promise<void>(() => {}),
      release: async () => {},
    }),
    rpc: async (contract: unknown) => {
      if (contract === inboxSnapshotRpc) {
        return {
          serverId: "srv_host_c",
          hostLabel: "Host C",
          generatedAtMs: Date.now(),
          revision: 2,
          items: [],
          primaryReturnTarget: null,
        };
      }
      if (contract === restorePendingCardsRpc) return { failed: 0 };
      return {};
    },
    composers: () => [],
  } as unknown as PluginClientContext;

  const disconnect = connectInboxHostRpc(recoveringClient, { connectTimeoutMs: 40 });
  try {
    // Wait for initial hung connect() attempt to expire its own bounded timeout.
    await new Promise((resolve) => setTimeout(resolve, 65));
    // Now retry refresh -> second hosts.list() attempt succeeds and resolves snapshot cleanly.
    const snap = await refreshHostInboxOnServer("srv_host_c", true, 500);
    assert.equal(snap?.serverId, "srv_host_c");
    assert.ok(attemptCount >= 2);
  } finally {
    disconnect();
  }
});

test("connectInboxHostRpc automatically resubscribes after stream close and delivers newly created ask cards", async () => {
  mockPaseoClients.clear();
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();

  const hosts: PluginHostSummary[] = [{ serverId: "srv_host_a", label: "Host A", status: "online" }];
  syncKnownHostSummaries(hosts);

  let subscribeCalls = 0;
  let lastInboxEvent: ((snap: unknown) => void) | null = null;
  let lastInboxClosed: ((info: { error?: unknown }) => void) | null = null;

  const reconnectingClient = {
    paseo: {
      hosts: {
        list: async () => ({ self: { serverId: "srv_host_a" } }),
      },
    },
    subscribe: (
      contract: unknown,
      _input: unknown,
      onEvent: (event: unknown) => void,
      opts?: { onClosed?: (info: { error?: unknown }) => void },
    ) => {
      if (contract === inboxEventsSub) {
        subscribeCalls += 1;
        lastInboxEvent = onEvent;
        lastInboxClosed = opts?.onClosed ?? null;
      }
      return {
        ready: Promise.resolve(),
        release: async () => {},
      };
    },
    rpc: async (contract: unknown) => {
      if (contract === restorePendingCardsRpc) return { failed: 0 };
      return {};
    },
    composers: () => [],
  } as unknown as PluginClientContext;

  const disconnect = connectInboxHostRpc(reconnectingClient);
  try {
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(subscribeCalls, 1);

    lastInboxEvent?.({
      serverId: "srv_host_a",
      hostLabel: "Host A",
      generatedAtMs: Date.now(),
      revision: 1,
      items: [],
      primaryReturnTarget: null,
    });

    lastInboxClosed?.({ error: new Error("WebSocket closed") });
    assert.equal(isHostSubscriptionActive("srv_host_a"), false);

    ensureHostSubscription("srv_host_a");
    assert.equal(subscribeCalls, 2);

    const createdAtIso = new Date().toISOString();
    const newCard: StructuredQuestionInboxItem = {
      fingerprint: "card:srv_host_a:a-new:card-after-reconnect",
      kind: "structured-question",
      serverId: "srv_host_a",
      hostLabel: "Host A",
      agentId: "a-new",
      workspaceId: "wks-new",
      agentTitle: "Reconnect Task",
      workspaceTitle: "Reconnect Task",
      provider: "better-paseo-antigravity",
      projectKey: "workflow",
      projectLabel: "Workspace",
      projectOrder: 40,
      isBot: false,
      scheduleId: null,
      askedAt: Date.now(),
      questions: [
        {
          id: "q-1",
          number: 1,
          title: "Pick a route",
          options: [{ letter: "A", label: "Route A", recommended: true }],
          multiSelect: false,
          allowCustom: true,
        },
      ],
      precedingContext: "",
      replyPromptSummary: "Pick a route",
      cardId: "card-after-reconnect",
      createdAtIso,
      cardData: {
        cardId: "card-after-reconnect",
        createdAt: createdAtIso,
        summary: "Pick a route",
        questions: [
          {
            id: "q-1",
            number: 1,
            title: "Pick a route",
            options: [{ letter: "A", label: "Route A", recommended: true }],
            multiSelect: false,
            allowCustom: true,
          },
        ],
        status: "pending",
      },
    };
    lastInboxEvent?.({
      serverId: "srv_host_a",
      hostLabel: "Host A",
      generatedAtMs: Date.now(),
      revision: 2,
      items: [newCard],
      primaryReturnTarget: null,
    });

    assert.equal(isHostSubscriptionActive("srv_host_a"), true);
    const view = deriveCrossHostInboxView({
      hosts,
      slots: getAllHostInboxSlots(),
      settledAt: getSettledAtMap(),
      dismissedAgents: getDismissedAgentsMap(),
      nowMs: Date.now(),
    });
    assert.equal(view.items.length, 1);
    assert.equal(view.items[0]?.fingerprint, newCard.fingerprint);
  } finally {
    disconnect();
  }
});
