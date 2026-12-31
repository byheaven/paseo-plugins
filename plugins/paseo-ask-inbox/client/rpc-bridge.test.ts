import assert from "node:assert/strict";
import { afterEach, jest, mock, test } from "bun:test";
import type { PluginClientContext, PluginHostSummary } from "@getpaseo/plugin/client";
import { subscribePluginRpc, type PluginSubscriptionObserver } from "@getpaseo/plugin/client/host";
import type { HistoryLedgerRecord } from "../shared/history";
import type { HostInboxSnapshot } from "../shared/inbox-snapshot";
import {
  actOnAskCardRpc,
  draftEventsSub,
  handoffErroredAgentRpc,
  historyAppendRpc,
  historyListRpc,
  inboxEventsSub,
  inboxSnapshotRpc,
  listSchedulesMetaRpc,
  overviewEventsSub,
  restorePendingCardsRpc,
  settleReportRpc,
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
  exportDeviceInboxCache,
  getAllHostInboxSlots,
  getDismissedAgentsMap,
  getPendingReportReadOps,
  getSettledAtMap,
  hydrateDeviceInboxCache,
  isHostSubscriptionActive,
  receiveHostSnapshot,
  recordPendingReportRead,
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
  probeLiveItemSettlement,
  reloadAgentForNativeQuestion,
  respondPermissionApproval,
  restoreDismissedHistoryQuestion,
  retryErroredAgent,
  scanHostInboxFallbackSnapshot,
  sendInboxAnswer,
  settleReportIfReplied,
  submitInlineAskCardAnswer,
  syncPendingReportReads,
  watchLiveItemConversation,
  watchReportConversation,
} = await import("./inbox-data");
const {
  actOnCardOnHost,
  clearScheduleMetaCache,
  connectInboxHostRpc,
  ensureHostSubscription,
  fetchHostScheduleMap,
  focusAgentOnHost,
  handoffErroredAgentOnHost,
  hasHostRpcBundle,
  recoverOverviewCapturesOnPrimary,
  refreshHostInboxOnServer,
  resetRpcBridgeForTests,
} = await import("./rpc-bridge");
const { computeCrossHostOverviewState, resetOverviewStoreForTests } = await import("./overview-store");

afterEach(() => jest.useRealTimers());

function createFakeHostClient(options: {
  serverId?: string;
  identity?: Promise<{ self: { serverId: string } }>;
  beforeSnapshot?: () => Promise<void>;
  schedules?: Array<{ id: string; name: string; archiveOnFinish: boolean }>;
  actCardStatus?: "answered" | "dismissed" | "stale" | "reopened";
  onRpc?: (name: string, input: unknown) => void;
  focusResult?: boolean;
  ledger?: readonly unknown[];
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
        list: () => options.identity ?? Promise.resolve({ self: { serverId } }),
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
        if (options.beforeSnapshot) await options.beforeSnapshot();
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
      if (contract === historyListRpc) return { serverId, entries: options.ledger ?? [] };
      if (contract === historyAppendRpc) {
        return { ok: true };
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

test("a stalled self lookup never delays another host’s snapshots, schedules, card actions, focus or history", async () => {
  jest.useFakeTimers();
  mockPaseoClients.clear();
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  clearScheduleMetaCache();

  const hostARpcCalls: string[] = [];
  const hostBRpcCalls: string[] = [];
  const hostAIdentity = Promise.withResolvers<{ self: { serverId: string } }>();
  const hostBIdentity = Promise.withResolvers<{ self: { serverId: string } }>();

  const disconnectHostC = connectInboxHostRpc(
    createFakeHostClient({ serverId: "srv_host_c", identity: new Promise(() => {}) }),
  );
  const disconnectHostA = connectInboxHostRpc(
    createFakeHostClient({
      serverId: "srv_host_a",
      identity: hostAIdentity.promise,
      schedules: [{ id: "sched-host-a", name: "Nova 每日开工", archiveOnFinish: false }],
      onRpc: (name) => hostARpcCalls.push(name),
    }),
  );
  const disconnectHostB = connectInboxHostRpc(
    createFakeHostClient({
      serverId: "srv_host_b",
      identity: hostBIdentity.promise,
      schedules: [{ id: "sched-host-b", name: "每日简报", archiveOnFinish: false }],
      onRpc: (name) => hostBRpcCalls.push(name),
    }),
  );

  try {
    const readsAndActions = Promise.all([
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
    hostAIdentity.resolve({ self: { serverId: "srv_host_a" } });
    hostBIdentity.resolve({ self: { serverId: "srv_host_b" } });
    const [hostASnap, hostBSnap, hostASched, hostBSched, cardRes, handoffRes, focused] = await readsAndActions;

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
    const historyEntries = await fetchHostHistoryEntries(
      { serverId: "srv_host_a", label: "Host A", status: "online" },
      { client: fakeM4PaseoClient as never },
    );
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
    let timedOut = false;
    const timeout = assert.rejects(refreshHostInboxOnServer("srv_host_c", true, 90), /HOST_SNAPSHOT_TIMEOUT/)
      .then(() => { timedOut = true; });
    await jest.advanceTimersByTimeAsync(89);
    assert.equal(timedOut, false);
    await jest.advanceTimersByTimeAsync(1);
    await timeout;
  } finally {
    disconnectHostA();
    disconnectHostB();
    disconnectHostC();
  }
});

test("concurrent passive inbox reads share one snapshot but never a forced read or a timeout", async () => {
  jest.useFakeTimers();
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  const serverId = "office";
  const reads: PromiseWithResolvers<void>[] = [];
  const disconnect = connectInboxHostRpc(createFakeHostClient({
    serverId,
    beforeSnapshot: () => {
      const receipt = Promise.withResolvers<void>();
      reads.push(receipt);
      return receipt.promise;
    },
  }));
  try {
    const short = refreshHostInboxOnServer(serverId, false, 10);
    const long = refreshHostInboxOnServer(serverId, false, 500);
    const shortTimeout = assert.rejects(short, /HOST_SNAPSHOT_TIMEOUT/);
    await jest.advanceTimersByTimeAsync(10);
    await shortTimeout;
    const late = refreshHostInboxOnServer(serverId, false, 500);
    reads[0]!.resolve();
    assert.equal((await long)?.serverId, serverId);
    assert.equal(await late, await long);
    assert.equal(getAllHostInboxSlots().get(serverId)?.phase, "ready");
    assert.equal(reads.length, 1);
    const abandoned = assert.rejects(refreshHostInboxOnServer(serverId, false, 10), /HOST_SNAPSHOT_TIMEOUT/);
    await jest.advanceTimersByTimeAsync(10);
    await abandoned;
    const snapshots = Promise.all([
      refreshHostInboxOnServer(serverId, false, 500),
      refreshHostInboxOnServer(serverId, true, 500),
    ]);
    await jest.advanceTimersByTimeAsync(0);
    assert.equal(reads.length, 4);
    for (const receipt of reads.slice(2)) receipt.resolve();
    const [retry, forced] = await snapshots;
    assert.equal(retry?.serverId, serverId);
    assert.equal(forced?.serverId, serverId);
  } finally {
    for (const receipt of reads) receipt.resolve();
    disconnect();
  }
});

test("offline and connecting host mutation guards block every mutating action without cross-host misrouting or draft loss", async () => {
  mockPaseoClients.clear();
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  resetDraftStoreForTests();

  let hostACalls = 0;
  const registered = Promise.withResolvers<string>();
  const disconnectHostA = connectInboxHostRpc(
    createFakeHostClient({
      serverId: "srv_host_a",
      onRpc: (name) => {
        if (name !== restorePendingCardsRpc.name) hostACalls += 1;
      },
    }), { onRegistered: registered.resolve },
  );
  await registered.promise;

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
    replySource: "standalone",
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
    replyText: "❓ 待你回复\nChoose?",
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
    const draftOnly = (error: unknown) =>
      error instanceof Error && error.message.includes("草稿") && !error.message.includes("连接中");
    await assert.rejects(() => sendInboxAnswer(structuredItem, answerDraft), draftOnly);
    await assert.rejects(() => sendInboxAnswer(textItem, answerDraft), draftOnly);
    await assert.rejects(() => sendInboxAnswer(nativeItem, answerDraft), draftOnly);
    await assert.rejects(() => dismissStructuredQuestion(structuredItem), draftOnly);
    await assert.rejects(() => dismissTextQuestion(textItem), draftOnly);
    await assert.rejects(() => dismissNativeQuestion(nativeItem), draftOnly);
    await assert.rejects(() => respondPermissionApproval(permItem, "allow"), draftOnly);
    assert.equal((await markReportAsRead(reportItem)).status, "queued");
    await assert.rejects(() => retryErroredAgent(errorItem), draftOnly);
    await assert.rejects(() => handoffErroredAgentToBotAction(errorItem), draftOnly);
    await assert.rejects(() => acknowledgeErrorItem(errorItem), draftOnly);
    await assert.rejects(() => markHistoryReportUnread(historyEntry), draftOnly);
    await assert.rejects(() => restoreDismissedHistoryQuestion(historyEntry), draftOnly);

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

  const registered = Promise.withResolvers<string>();
  const disconnectHostA = connectInboxHostRpc(
    createFakeHostClient({
      serverId: "srv_host_a",
      actCardStatus: "stale",
    }),
    { onRegistered: registered.resolve },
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

  await registered.promise;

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

function pendingInstallation(serverId: string) {
  const identity = Promise.withResolvers<{ self: { serverId: string } }>();
  const streams = new Map<string, PluginSubscriptionObserver>();
  const registered: string[] = [];
  let lookups = 0;
  const calls: string[] = [];
  const client = createFakeHostClient({ serverId, onRpc: name => calls.push(name) });
  const disconnect = connectInboxHostRpc({
    ...client,
    paseo: { hosts: { list: () => { lookups++; return identity.promise; } } },
    subscribe: (contract, input, onEvent, options) =>
      subscribePluginRpc(contract, (method, _input, observer) => {
        streams.set(method, observer);
        const release = () => { streams.delete(method); };
        return Object.assign(release, { ready: Promise.resolve(), release: async () => release() });
      }, input, onEvent, options),
  } as PluginClientContext, { onRegistered: (id) => registered.push(id) });

  return {
    identity,
    calls,
    registered,
    disconnect,
    lookups: () => lookups,
    streams,
    inbox: (id = serverId) => streams.get(inboxEventsSub.name)!.event({
      serverId: id, hostLabel: id, generatedAtMs: Date.now(), revision: 1, items: [],
      primaryReturnTarget: null,
    }),
    drafts: (id = serverId) => streams.get(draftEventsSub.name)!.event({
      serverId: id, generatedAtMs: Date.now(), revision: 1, drafts: {}, deletedAt: {},
    }),
    overview: (id = serverId) => streams.get(overviewEventsSub.name)!.event({
      serverId: id, hostLabel: id, fetchedAtMs: Date.now(), enabled: true, writeMode: "primary",
      revision: "1", projects: [], recentCaptures: [],
    }),
  };
}

test("100 workspace activity records and ordinary updates need no per-workspace RPCs", async () => {
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  const hosts = ["east", "west"].map(serverId => ({ serverId, label: serverId, status: "online" as const }));
  syncKnownHostSummaries(hosts);
  const installations = hosts.map(({ serverId }) => pendingInstallation(serverId));
  try {
    for (const revision of [1, 2]) {
      installations.forEach(({ streams }, i) => {
        const serverId = hosts[i]!.serverId;
        streams.get(inboxEventsSub.name)!.event({
          serverId, hostLabel: serverId, generatedAtMs: Date.now(), revision, items: [],
          primaryReturnTarget: null,
          workspaceActivityAtMs: Object.fromEntries(Array.from({ length: 100 }, (_, n) =>
            [n === 99 ? serverId : `w-${n}`, n + revision + i])),
        });
      });
      const { workspaceActivityByHost } = deriveCrossHostInboxView({
        hosts, slots: getAllHostInboxSlots(), settledAt: getSettledAtMap(), dismissedAgents: getDismissedAgentsMap(),
      });
      installations.forEach(({ calls, streams }, i) => {
        const serverId = hosts[i]!.serverId;
        const activity = workspaceActivityByHost.get(serverId)!.byWorkspace;
        assert.equal(Object.keys(activity).length, 100);
        assert.equal(activity["w-0"], revision + i);
        assert.equal(activity[serverId], 99 + revision + i);
        assert.equal(streams.size, 7);
        assert.deepEqual(calls, [restorePendingCardsRpc.name]);
      });
    }
  } finally {
    for (const host of installations) host.disconnect();
  }
});

test("terminal data streams stay closed while offline and resume without replacing a live inbox", async () => {
  jest.useFakeTimers();
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  resetOverviewStoreForTests();
  const host = pendingInstallation("target");
  const target = { serverId: "target", label: "Target" };
  try {
    syncKnownHostSummaries([{ ...target, status: "online" }]);
    host.inbox();
    host.overview();
    const liveInbox = host.streams.get(inboxEventsSub.name);
    host.streams.get(draftEventsSub.name)!.closed(new Error("session ended"));
    syncKnownHostSummaries([{ ...target, status: "offline" }]);
    host.streams.get(overviewEventsSub.name)!.closed(new Error("Host not found"));
    await jest.advanceTimersByTimeAsync(1_100);
    assert.equal(host.streams.has(draftEventsSub.name), false);
    assert.equal(host.streams.has(overviewEventsSub.name), false);
    assert.equal(computeCrossHostOverviewState().recoveryReady, false);
    syncKnownHostSummaries([{ ...target, status: "online" }]);
    ensureHostSubscription("target");
    host.drafts();
    host.overview();
    assert.equal(computeCrossHostOverviewState().recoveryReady, true);
    assert.equal(host.streams.get(inboxEventsSub.name), liveInbox);
    assert.equal(host.lookups(), 1);
  } finally {
    host.disconnect();
    resetOverviewStoreForTests();
  }
});

test("an unidentifiable legacy installation cannot block the eligible primary or delay metadata forever", async () => {
  jest.useFakeTimers();
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  resetOverviewStoreForTests();
  const primary = pendingInstallation("primary");
  try {
    primary.inbox();
    primary.overview();
    for (const reason of ["rejected", "timeout"]) {
      const legacy = pendingInstallation("legacy");
      try {
        assert.equal(computeCrossHostOverviewState().recoveryReady, false);
        if (reason === "rejected") {
          legacy.identity.reject(new Error("directory unavailable"));
          await Promise.resolve();
        }
        for (const stream of [...legacy.streams.values()]) stream.closed(new Error("not registered"));
        await jest.advanceTimersByTimeAsync(reason === "timeout" ? 1_600 : 0);
        assert.equal(computeCrossHostOverviewState().recoveryReady, true);
        assert.equal((await fetchHostScheduleMap("legacy")).size, 0);
        assert.equal(legacy.lookups(), 1);
        if (reason === "timeout") {
          legacy.identity.resolve({ self: { serverId: "legacy" } });
          await Promise.resolve();
          assert.equal(hasHostRpcBundle("legacy"), true);
        }
      } finally {
        legacy.disconnect();
      }
    }
  } finally {
    primary.disconnect();
    resetOverviewStoreForTests();
  }
});

test("an unresolved installation pauses retries but retains its primary fence until a late event", async () => {
  jest.useFakeTimers();
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  resetOverviewStoreForTests();
  const primary = pendingInstallation("primary");
  const late = pendingInstallation("late");
  try {
    primary.inbox();
    primary.overview();
    late.overview();
    late.identity.reject(new Error("directory unavailable"));
    await Promise.resolve();
    late.streams.get(draftEventsSub.name)!.closed();
    await jest.advanceTimersByTimeAsync(1_100);
    assert.equal(late.streams.has(draftEventsSub.name), false);
    assert.equal(computeCrossHostOverviewState().recoveryReady, false);
    late.inbox();
    late.drafts();
    assert.equal(computeCrossHostOverviewState().multiPrimaryConflict, true);
    assert.equal(late.lookups(), 1);
  } finally {
    late.disconnect();
    primary.disconnect();
    resetOverviewStoreForTests();
  }
});

test("a synchronous unsupported subscription cannot strand an installation during activation", async () => {
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  resetOverviewStoreForTests();
  const primary = pendingInstallation("primary");
  try {
    primary.inbox();
    primary.overview();
    const legacy = createFakeHostClient({ serverId: "legacy" });
    legacy.subscribe = () => { throw new Error("unsupported subscription"); };
    const disconnect = connectInboxHostRpc(legacy);
    try {
      await Promise.resolve();
      assert.equal(hasHostRpcBundle("legacy"), true);
      assert.equal(computeCrossHostOverviewState().recoveryReady, true);
    } finally {
      disconnect();
    }
  } finally {
    primary.disconnect();
    resetOverviewStoreForTests();
  }
});

test("an online target can register after concurrent reads start without waking a legacy peer", async () => {
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  syncKnownHostSummaries([{ serverId: "target", label: "Target", status: "online" }]);
  const read = refreshHostInboxOnServer("target", true, 500);
  const focus = focusAgentOnHost("target", "agent", 500);
  const host = pendingInstallation("target");
  const bridge = (globalThis as Record<symbol, { connect: Set<() => Promise<void>> }>)[
    Symbol.for("paseo-ask-inbox.rpc-bridge.v6")
  ];
  let probes = 0;
  const legacyConnect = async () => { probes++; };
  bridge.connect.add(legacyConnect);
  try {
    ensureHostSubscription("other");
    const secondRead = refreshHostInboxOnServer("target", false, 500);
    await Promise.resolve();
    host.drafts();
    const [first, second, focused] = await Promise.all([read, secondRead, focus]);
    assert.equal(probes, 0);
    assert.equal(first?.serverId, "target");
    assert.equal(second?.serverId, "target");
    assert.equal(focused, true);
    assert.equal(host.lookups(), 1);
  } finally {
    bridge.connect.delete(legacyConnect);
    host.disconnect();
  }
});

test("an existing fallback host stays readable without waiting on another installation", async () => {
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  const other = pendingInstallation("other");
  try {
    receiveHostSnapshot({
      serverId: "legacy", hostLabel: "Legacy", generatedAtMs: Date.now(), revision: 1,
      items: [], primaryReturnTarget: null,
    }, "fallback");
    assert.equal(await refreshHostInboxOnServer("legacy", true, 50), null);
    assert.equal(getAllHostInboxSlots().get("legacy")?.source, "fallback");
  } finally {
    other.disconnect();
  }
});

test("late data from an offline installation cannot make cached cards live again", async () => {
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  const host = pendingInstallation("target");
  try {
    host.inbox();
    const read = refreshHostInboxOnServer("target", true, 500);
    await Promise.resolve();
    syncKnownHostSummaries([{ serverId: "target", label: "Target", status: "offline" }]);
    assert.equal(await read, null);
    assert.equal(getAllHostInboxSlots().get("target")?.snapshotFreshness, "cached");
  } finally {
    host.disconnect();
  }
});

test("placeholder events never claim an installation and concrete events bind it only once", async () => {
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  for (const placeholder of ["local", " ", " local "]) {
    const host = pendingInstallation("real");
    try {
      host.inbox(placeholder);
      host.drafts(placeholder);
      host.identity.resolve({ self: { serverId: placeholder } });
      await Promise.resolve();
      assert.equal(hasHostRpcBundle(placeholder), false);
      assert.equal(getAllHostInboxSlots().has(placeholder), false);
      host.inbox();
      host.drafts();
      host.inbox("other");
      assert.equal(isHostSubscriptionActive("real"), true);
      assert.equal(hasHostRpcBundle("other"), false);
      assert.deepEqual(host.registered, ["real"]);
    } finally {
      host.disconnect();
    }
  }
});

test("a late self lookup and unrelated overview cannot change an installation’s target or primary", async () => {
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  resetOverviewStoreForTests();
  const host = pendingInstallation("real");
  try {
    host.overview("other");
    assert.equal(computeCrossHostOverviewState().primaryHostId, null);
    host.inbox();
    host.identity.resolve({ self: { serverId: "other" } });
    await Promise.resolve();
    assert.equal(hasHostRpcBundle("other"), false);
    host.overview();
    const overview = computeCrossHostOverviewState();
    assert.equal(overview.primaryHostId, "real");
    assert.equal(overview.recoveryReady, true);
    syncKnownHostSummaries([{ serverId: "real", status: "offline", label: "Real" }]);
    assert.equal(await recoverOverviewCapturesOnPrimary("real"), false);
    assert.deepEqual(host.registered, ["real"]);
  } finally {
    host.disconnect();
    resetOverviewStoreForTests();
  }
});

test("a queued card cannot go through a removed or newly offline installation", async () => {
  for (const lost of ["removed", "offline"]) {
    resetCrossHostStoreForTests();
    resetRpcBridgeForTests();
    const host = pendingInstallation("target");
    const action = { agentId: "agent", cardId: "card", action: "answer", answerText: "A" } as const;
    try {
      const submit = actOnCardOnHost("target", action, 500);
      host.inbox();
      if (lost === "removed") host.disconnect();
      else syncKnownHostSummaries([{ serverId: "target", label: "Target", status: "offline" }]);
      await assert.rejects(submit);
      if (lost === "removed") assert.equal(hasHostRpcBundle("target"), false);
      else assert.equal(await refreshHostInboxOnServer("target", true, 500), null);
    } finally {
      if (lost !== "removed") host.disconnect();
    }
  }
});

test("connectInboxHostRpc automatically resubscribes after stream close and delivers newly created ask cards", async () => {
  jest.useFakeTimers();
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

  const registered = Promise.withResolvers<string>();
  const disconnect = connectInboxHostRpc(reconnectingClient, { onRegistered: registered.resolve });
  try {
    await registered.promise;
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

    await jest.advanceTimersByTimeAsync(999);
    assert.equal(subscribeCalls, 1);
    await jest.advanceTimersByTimeAsync(1);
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

function makeReport(agentId: string, repliedAtMs: number): ReportInboxItem {
  return {
    fingerprint: `report:srv_host_a:${agentId}:${repliedAtMs}:r`,
    kind: "report",
    serverId: "srv_host_a",
    hostLabel: "Host A",
    agentId,
    workspaceId: "w1",
    agentTitle: "Daily report",
    workspaceTitle: "Output",
    provider: "claude",
    projectKey: "output",
    projectLabel: "Reading",
    projectOrder: 30,
    isBot: false,
    scheduleId: "sched-1",
    askedAt: repliedAtMs,
    replyText: "Daily",
    summary: "Daily",
    blocks: [{ id: "b-1", kind: "paragraph", markdown: "Daily", quoteText: "Daily" }],
    lastReplyAtIso: new Date(repliedAtMs).toISOString(),
  };
}

interface FakeConversation {
  readonly metadata: Record<string, unknown>;
  archivedAt: string | null;
  error: string | null;
  readonly entries: Array<{ seqStart: number; timestamp: string; item: Record<string, unknown> }>;
}

/** One online host holding a report, its conversation, and the history it was asked to record. */
function openReportHost(report: ReportInboxItem) {
  mockPaseoClients.clear();
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  resetDraftStoreForTests();

  const hosts: PluginHostSummary[] = [{ serverId: "srv_host_a", label: "Host A", status: "online" }];
  syncKnownHostSummaries(hosts);
  receiveHostSnapshot(
    {
      serverId: "srv_host_a",
      hostLabel: "Host A",
      generatedAtMs: Date.now(),
      revision: 1,
      items: [report],
      primaryReturnTarget: null,
    },
    "subscription",
  );

  const conversation: FakeConversation = { metadata: {}, archivedAt: null, error: null, entries: [] };
  const say = (afterMs: number, item: Record<string, unknown>) => {
    conversation.entries.push({
      seqStart: conversation.entries.length + 1,
      timestamp: new Date(report.askedAt + afterMs).toISOString(),
      item,
    });
  };
  say(-60_000, { type: "user_message", text: "写一份日报", clientMessageId: "msg_prompt" });
  say(0, { type: "assistant_message", text: report.replyText });

  mockPaseoClients.set("srv_host_a", {
    agents: {
      ref: () => ({
        refresh: async () => ({
          agent: {
            id: report.agentId,
            archivedAt: conversation.archivedAt,
            metadata: { ...conversation.metadata },
          },
        }),
        setMetadata: async (patch: Record<string, unknown>) => {
          Object.assign(conversation.metadata, patch);
        },
        timeline: {
          refetch: async () => ({
            error: conversation.error,
            epoch: "1",
            staleCursor: false,
            gap: false,
            hasOlder: false,
            hasNewer: false,
            startCursor: null,
            endCursor: null,
            entries: conversation.entries,
          }),
        },
      }),
    },
  });

  const ledger: HistoryLedgerRecord[] = [];
  const disconnect = connectInboxHostRpc(
    createFakeHostClient({
      serverId: "srv_host_a",
      onRpc: (name, input) => {
        if (name === historyAppendRpc.name) ledger.push((input as { record: HistoryLedgerRecord }).record);
      },
    }),
  );
  const pendingFingerprints = () =>
    deriveCrossHostInboxView({
      hosts,
      slots: getAllHostInboxSlots(),
      settledAt: getSettledAtMap(),
      dismissedAgents: getDismissedAgentsMap(),
      nowMs: Date.now(),
    }).items.map((item) => item.fingerprint);

  return { conversation, say, ledger, disconnect, pendingFingerprints };
}

test("a message the user sent in the report's conversation settles that report once, with what they wrote", async () => {
  const report = makeReport("rep-replied", Date.now() - 60_000);
  const host = openReportHost(report);
  try {
    host.say(20_000, { type: "user_message", text: "> Daily\n\n展开讲讲", clientMessageId: "ask-inbox-note-1" });
    host.say(21_000, { type: "assistant_message", text: "补充如下" });

    assert.equal(await settleReportIfReplied(report), "replied");
    assert.equal(host.conversation.metadata[READ_AT_METADATA_KEY], report.lastReplyAtIso);
    assert.deepEqual(host.pendingFingerprints(), []);
    assert.equal(host.ledger.length, 1);
    assert.equal(host.ledger[0]?.action, "annotated");
    assert.equal(host.ledger[0]?.responseText, "> Daily\n\n展开讲讲");
    assert.equal(host.ledger[0]?.handledAtMs, report.askedAt + 20_000);

    // A second device showing the same report reaches the same verdict without recording it twice.
    assert.equal(await settleReportIfReplied(report), "replied");
    assert.equal(host.ledger.length, 1);
  } finally {
    host.disconnect();
    mockPaseoClients.clear();
  }
});

test("a report stays open when the conversation moved on without the user", async () => {
  const report = makeReport("rep-machine", Date.now() - 60_000);
  const host = openReportHost(report);
  try {
    host.say(1_000, { type: "tool_call", agentMessage: { event: "message" } });
    host.say(2_000, { type: "user_message", text: "继续", clientMessageId: "smart-router:auto-resume:1" });
    host.say(3_000, { type: "user_message", text: "/compact", clientMessageId: "paseo-idle-compact:acp:1" });
    host.say(4_000, {
      type: "user_message",
      text: '<paseo-message kind="agent-notification" message-id="n1">done</paseo-message>',
    });

    assert.equal(await settleReportIfReplied(report), "open");
    assert.deepEqual(host.conversation.metadata, {});
    assert.deepEqual(host.pendingFingerprints(), [report.fingerprint]);
    assert.equal(host.ledger.length, 0);

    host.conversation.error = "timeline unavailable";
    await assert.rejects(() => settleReportIfReplied(report), /timeline unavailable/);
    assert.deepEqual(host.pendingFingerprints(), [report.fingerprint]);
  } finally {
    host.disconnect();
    mockPaseoClients.clear();
  }
});

test("a report read or archived elsewhere is closed without rewriting its record", async () => {
  const report = makeReport("rep-closed", Date.now() - 60_000);
  const host = openReportHost(report);
  try {
    const newerRead = new Date(report.askedAt + 30_000).toISOString();
    host.conversation.metadata[READ_AT_METADATA_KEY] = newerRead;
    assert.equal(await settleReportIfReplied(report), "closed");
    assert.equal(host.conversation.metadata[READ_AT_METADATA_KEY], newerRead);

    delete host.conversation.metadata[READ_AT_METADATA_KEY];
    host.conversation.archivedAt = new Date().toISOString();
    assert.equal(await settleReportIfReplied(report), "closed");
    assert.equal(host.ledger.length, 0);
  } finally {
    host.disconnect();
    mockPaseoClients.clear();
  }
});

test("replaying offline report reads refreshes each affected host once after its last receipt", async () => {
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  const reads: string[] = [];
  const refreshes: string[] = [];
  let pending = 0;
  let peak = 0;
  const delayed = Promise.withResolvers<void>();
  const eastRefreshed = Promise.withResolvers<void>();
  const hosts = ["east", "west"].map(serverId => ({ serverId, label: serverId, status: "online" as const }));
  syncKnownHostSummaries(hosts);
  const connections = hosts.map(({ serverId }) => {
    for (let n = 0; n < 50; n++) {
      const report = makeReport(`agent-${n}`, Date.now());
      recordPendingReportRead({ ...report, serverId, fingerprint: `${serverId}/${n}` });
    }
    const client = createFakeHostClient({ serverId });
    const registered = Promise.withResolvers<string>();
    const disconnect = connectInboxHostRpc({
      ...client,
      async rpc(contract, input) {
        if (contract === settleReportRpc) {
          const key = `${serverId}/${(input as { agentId: string }).agentId}`;
          peak = Math.max(peak, ++pending);
          await Promise.resolve();
          if (key === "west/agent-3") await delayed.promise;
          pending--;
          if (key === "east/agent-1") throw new Error("could not save read");
          reads.push(key);
          return { status: "read" };
        }
        if (contract === inboxSnapshotRpc) {
          refreshes.push(serverId);
          if (serverId === "east") eastRefreshed.resolve();
        }
        return client.rpc(contract, input);
      },
    } as PluginClientContext, { onRegistered: registered.resolve });
    return { disconnect, registered: registered.promise };
  });
  try {
    await Promise.all(connections.map(({ registered }) => registered));
    const sync = syncPendingReportReads();
    await eastRefreshed.promise;
    assert.deepEqual(refreshes, ["east"]);
    delayed.resolve();
    await sync;
    assert.deepEqual(refreshes, ["east", "west"]);
    assert.equal(new Set(reads).size, 99);
    assert.equal(peak, 8);
    assert.deepEqual(getPendingReportReadOps().map(op => op.fingerprint), ["east/1"]);
  } finally {
    delayed.resolve();
    for (const { disconnect } of connections) disconnect();
  }
});

test("marking a report read while its host is away survives a restart and lands once the host returns", async () => {
  const report = makeReport("rep-offline", Date.now() - 60_000);
  const host = openReportHost(report);
  host.disconnect();
  const away: PluginHostSummary[] = [{ serverId: "srv_host_a", label: "Host A", status: "offline" }];
  syncKnownHostSummaries(away);
  const visible = (hosts: PluginHostSummary[], nowMs: number) =>
    deriveCrossHostInboxView({
      hosts,
      slots: getAllHostInboxSlots(),
      settledAt: getSettledAtMap(),
      dismissedAgents: getDismissedAgentsMap(),
      nowMs,
    }).items.map((item) => item.fingerprint);

  assert.deepEqual(visible(away, Date.now()), [report.fingerprint]);
  const readAtMs = Date.now();
  assert.equal((await markReportAsRead(report)).status, "queued");
  assert.deepEqual(visible(away, Date.now()), []);
  assert.deepEqual(host.conversation.metadata, {});

  const savedCache = JSON.parse(JSON.stringify(exportDeviceInboxCache()));
  const later = readAtMs + 3 * 60 * 60 * 1000;
  resetCrossHostStoreForTests({ now: () => later });
  hydrateDeviceInboxCache(savedCache);
  const back: PluginHostSummary[] = [{ serverId: "srv_host_a", label: "Host A", status: "online" }];
  syncKnownHostSummaries(back);
  receiveHostSnapshot(
    {
      serverId: "srv_host_a",
      hostLabel: "Host A",
      generatedAtMs: later,
      revision: 2,
      items: [report],
      primaryReturnTarget: null,
    },
    "subscription",
  );
  assert.deepEqual(visible(back, later), [], "the host still lists it, but the user already read it");

  try {
    await syncPendingReportReads();
    assert.equal(host.conversation.metadata[READ_AT_METADATA_KEY], report.lastReplyAtIso);
    const recorded = host.conversation.metadata[HISTORY_METADATA_KEY] as { handledAt: string };
    assert.ok(Math.abs(Date.parse(recorded.handledAt) - readAtMs) < 5_000, "history keeps when it was read");

    delete host.conversation.metadata[READ_AT_METADATA_KEY];
    await syncPendingReportReads();
    assert.equal(host.conversation.metadata[READ_AT_METADATA_KEY], undefined, "synced exactly once");
  } finally {
    mockPaseoClients.clear();
  }
});

test("watchReportConversation triggers on live human-reply or closure signals and ignores idle assistant noise", () => {
  mockPaseoClients.clear();
  const report = makeReport("rep-watch", Date.now() - 60_000);
  let timelineHandler: ((event: Record<string, unknown>) => void) | null = null;
  let agentHandler: ((update: Record<string, unknown>) => void) | null = null;
  let unsubscribedTimeline = false;
  let unsubscribedAgent = false;

  mockPaseoClients.set("srv_host_a", {
    agents: {
      ref: () => ({
        timeline: {
          subscribe: (handler: (event: Record<string, unknown>) => void) => {
            timelineHandler = handler;
            return () => {
              unsubscribedTimeline = true;
              timelineHandler = null;
            };
          },
        },
        subscribe: (handler: (update: Record<string, unknown>) => void) => {
          agentHandler = handler;
          return () => {
            unsubscribedAgent = true;
            agentHandler = null;
          };
        },
      }),
    },
  });

  let activityCount = 0;
  const stop = watchReportConversation(report, () => {
    activityCount += 1;
  });
  try {
    // Assistant output and idle metadata churn without read/user-message progress stay silent.
    timelineHandler?.({ event: { type: "timeline", item: { type: "assistant_message", text: "hi" } } });
    agentHandler?.({
      kind: "upsert",
      agent: { id: report.agentId, lastUserMessageAt: new Date(report.askedAt - 5_000).toISOString(), metadata: {} },
    });
    assert.equal(activityCount, 0);

    // User message, turn start, and restored stream wake up settlement immediately.
    timelineHandler?.({ event: { type: "timeline", item: { type: "user_message", text: "ok" } } });
    timelineHandler?.({ event: { type: "turn_started" } });
    timelineHandler?.({ event: { type: "subscription_restored" } });
    assert.equal(activityCount, 3);

    // Agent update reflecting read metadata, newer user message, archive, or removal wakes up too.
    agentHandler?.({
      kind: "upsert",
      agent: { id: report.agentId, lastUserMessageAt: new Date(report.askedAt + 5_000).toISOString(), metadata: {} },
    });
    agentHandler?.({
      kind: "upsert",
      agent: { id: report.agentId, metadata: { [READ_AT_METADATA_KEY]: report.lastReplyAtIso } },
    });
    agentHandler?.({ kind: "upsert", agent: { id: report.agentId, archivedAt: new Date().toISOString() } });
    agentHandler?.({ kind: "remove", agentId: report.agentId });
    assert.equal(activityCount, 7);
  } finally {
    stop();
    mockPaseoClients.clear();
  }
  assert.equal(unsubscribedTimeline, true);
  assert.equal(unsubscribedAgent, true);
});

test("settleReportIfReplied fails instead of claiming settled on write/refresh failure and never regresses newer readAt", async () => {
  const report = makeReport("rep-write-fail", Date.now() - 60_000);
  const host = openReportHost(report);
  try {
    host.say(20_000, { type: "user_message", text: "收到，补充明细" });
    mockPaseoClients.set("srv_host_a", {
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: { id: report.agentId, archivedAt: null, metadata: {} },
          }),
          setMetadata: async () => {
            throw new Error("network disconnected");
          },
          timeline: {
            refetch: async () => ({
              error: null,
              epoch: "1",
              staleCursor: false,
              gap: false,
              hasOlder: false,
              hasNewer: false,
              startCursor: null,
              endCursor: null,
              entries: host.conversation.entries,
            }),
          },
        }),
      },
    });
    await assert.rejects(() => settleReportIfReplied(report), /network disconnected/);
    assert.deepEqual(host.pendingFingerprints(), [report.fingerprint]);

    // Refresh failure must reject instead of blindly overwriting a newer readAt.
    mockPaseoClients.set("srv_host_a", {
      agents: {
        ref: () => ({
          refresh: async () => {
            throw new Error("refresh timeout");
          },
          setMetadata: async () => {
            throw new Error("must not write when refresh failed");
          },
          timeline: {
            refetch: async () => ({
              error: null,
              epoch: "1",
              staleCursor: false,
              gap: false,
              hasOlder: false,
              hasNewer: false,
              startCursor: null,
              endCursor: null,
              entries: host.conversation.entries,
            }),
          },
        }),
      },
    });
    await assert.rejects(() => settleReportIfReplied(report), /refresh timeout/);
  } finally {
    host.disconnect();
    mockPaseoClients.clear();
  }
});

test("markReportAsRead queues on transport drop or missing client, survives reconnect omission, and still throws on business errors", async () => {
  const report = makeReport("rep-queue-edge", Date.now() - 60_000);
  const host = openReportHost(report);
  try {
    // Missing client queues offline rather than failing.
    mockPaseoClients.clear();
    const noClientRes = await markReportAsRead(report);
    assert.equal(noClientRes.status, "queued");

    // Reconnect snapshot that temporarily omits the report MUST NOT drop the pending op.
    receiveHostSnapshot(
      {
        serverId: "srv_host_a",
        hostLabel: "Host A",
        generatedAtMs: Date.now(),
        revision: 99,
        items: [],
        primaryReturnTarget: null,
      },
      "subscription",
    );

    let setMetadataCalls = 0;
    mockPaseoClients.set("srv_host_a", {
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: { id: report.agentId, archivedAt: null, metadata: {} },
          }),
          setMetadata: async (patch: Record<string, unknown>) => {
            setMetadataCalls += 1;
            Object.assign(host.conversation.metadata, patch);
          },
        }),
      },
    });
    await syncPendingReportReads();
    assert.equal(setMetadataCalls, 1);
    assert.equal(host.conversation.metadata[READ_AT_METADATA_KEY], report.lastReplyAtIso);

    // Transport failure during online mark-read queues idempotently; business error surfaces.
    const report2 = makeReport("rep-transport-vs-biz", Date.now() - 30_000);
    mockPaseoClients.set("srv_host_a", {
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: { id: report2.agentId, archivedAt: null, metadata: {} },
          }),
          setMetadata: async () => {
            throw new Error("WebSocket closed mid-write");
          },
        }),
      },
    });
    assert.equal((await markReportAsRead(report2)).status, "queued");

    const report3 = makeReport("rep-biz-err", Date.now() - 20_000);
    mockPaseoClients.set("srv_host_a", {
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: { id: report3.agentId, archivedAt: null, metadata: {} },
          }),
          setMetadata: async () => {
            throw new Error("Permission denied by policy");
          },
        }),
      },
    });
    await assert.rejects(() => markReportAsRead(report3), /Permission denied by policy/);
  } finally {
    host.disconnect();
    mockPaseoClients.clear();
  }
});

test("mixed-version host bundle without settleReport falls back cleanly to legacy metadata settlement", async () => {
  const report = makeReport("rep-mixed-version", Date.now() - 45_000);
  const host = openReportHost(report);
  try {
    await Promise.resolve();
    await Promise.resolve();
    // Simulate a remote host whose older bundle registered onto the shared bridge without settleReport.
    const bridge = (globalThis as Record<symbol, { hosts: Map<string, Record<string, unknown>> }>)[
      Symbol.for("paseo-ask-inbox.rpc-bridge.v6")
    ];
    const bundle = bridge?.hosts.get("srv_host_a");
    assert.ok(bundle);
    delete bundle.settleReport;

    const res = await markReportAsRead(report);
    assert.equal(res.status, "sent");
    assert.equal(host.conversation.metadata[READ_AT_METADATA_KEY], report.lastReplyAtIso);
  } finally {
    host.disconnect();
    mockPaseoClients.clear();
  }
});

test("projectless workspaces (project: null) do not crash history or fallback inbox scans", async () => {
  const nowIso = new Date().toISOString();
  const projectlessClient = {
    agents: {
      list: async () => ({
        entries: [
          {
            agent: {
              id: "managed-agent-1",
              title: null,
              workspaceId: "wks-managed-1",
              cwd: "/sandbox/managed/wks_managed1",
              provider: "codex",
              status: "idle",
              updatedAt: nowIso,
              createdAt: nowIso,
              labels: {},
              pendingPermissions: [
                {
                  id: "perm-managed-1",
                  kind: "tool",
                  name: "bash",
                  description: "Run command",
                  input: { command: "ls" },
                },
              ],
              metadata: {
                [HISTORY_METADATA_KEY]: {
                  kind: "report",
                  action: "read",
                  handledAt: nowIso,
                  title: "Scratch Managed Task",
                  projectKey: "",
                  projectLabel: "",
                  summary: "Managed workspace report",
                  isBot: false,
                  scheduleId: null,
                },
              },
            },
            project: null,
          },
          {
            agent: {
              id: "managed-agent-2",
              title: "Managed Text Candidate",
              workspaceId: "wks-managed-2",
              cwd: "/sandbox/managed/wks_managed2",
              provider: "codex",
              status: "idle",
              updatedAt: nowIso,
              createdAt: nowIso,
              labels: {},
              pendingPermissions: [],
              metadata: {},
            },
            project: null,
          },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: () => ({
        timeline: {
          refetch: async () => ({ entries: [], agent: { id: "managed-agent-2", status: "idle", archivedAt: null } }),
        },
      }),
    },
    workspaces: {
      list: async () => ({
        entries: [
          {
            id: "wks-managed-1",
            name: "scratch-1",
            title: "Managed Scratch",
            projectId: null,
            projectDisplayName: null,
          },
          {
            id: "wks-managed-2",
            name: "scratch-2",
            title: null,
            projectId: null,
            projectDisplayName: null,
          },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
  };

  mockPaseoClients.set("srv_host_a", projectlessClient);
  try {
    const historyEntries = await fetchHostHistoryEntries(
      { serverId: "srv_host_a", label: "Host A", status: "online" },
      { client: projectlessClient as never },
    );
    assert.equal(historyEntries.length, 1);
    assert.equal(historyEntries[0]?.title, "Scratch Managed Task");
    assert.equal(historyEntries[0]?.projectLabel, "无项目");

    const fallbackSnapshot = await scanHostInboxFallbackSnapshot(
      { serverId: "srv_host_a", label: "Host A", status: "online" },
      Date.now(),
    );
    assert.equal(fallbackSnapshot.items.length, 1);
    assert.equal(fallbackSnapshot.items[0]?.kind, "permission");
    assert.equal(fallbackSnapshot.items[0]?.agentTitle, "Managed Scratch");
    assert.equal(fallbackSnapshot.items[0]?.projectLabel, "Managed Scratch");
  } finally {
    mockPaseoClients.clear();
  }
});

test("probeLiveItemSettlement settles text-question, structured-question, permission, native-question, and error in live chat", async () => {
  resetRpcBridgeForTests();
  resetCrossHostStoreForTests();
  resetDraftStoreForTests();
  syncKnownHostSummaries([{ serverId: "srv_host_a", label: "M4", status: "online" }]);

  const askedAt = Date.parse("2026-12-18T16:00:00.000Z");
  const repliedAt = "2026-12-18T16:01:00.000Z";
  const writtenMetadata: Array<Record<string, unknown>> = [];

  const textQuestion: TextQuestionInboxItem = {
    fingerprint: "text:srv_host_a:a-tq:1",
    kind: "text-question",
    replySource: "standalone",
    serverId: "srv_host_a",
    hostLabel: "M4",
    agentId: "a-tq",
    workspaceId: "ws-1",
    agentTitle: "单栏验证",
    workspaceTitle: "单栏",
    provider: "claude",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt,
    questions: [
      {
        id: "q-1",
        number: 1,
        title: "选择方案？",
        options: [
          { letter: "A", label: "方案 A", recommended: true },
          { letter: "B", label: "方案 B", recommended: false },
        ],
        multiSelect: false,
        allowCustom: true,
      },
    ],
    precedingContext: "",
    replyPromptSummary: "",
    replyText: "❓ 待你回复\n1. 选择方案？\nA. 方案 A（推荐）\nB. 方案 B",
  };

  const permItem: PermissionInboxItem = {
    fingerprint: "perm:srv_host_a:a-perm:req-1",
    kind: "permission",
    serverId: "srv_host_a",
    hostLabel: "M4",
    agentId: "a-perm",
    workspaceId: "ws-1",
    agentTitle: "审批会话",
    workspaceTitle: "审批",
    provider: "claude",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt,
    requestId: "req-1",
    requestKind: "tool",
    requestName: "Bash",
    requestTitle: "执行测试",
    description: "",
    inputPreview: "bun test",
    rawInput: { command: "bun test" },
  };

  const dormantNativeQ: NativeQuestionInboxItem = {
    fingerprint: "native:srv_host_a:a-codex:permission-q1:hash",
    kind: "native-question",
    serverId: "srv_host_a",
    hostLabel: "M4",
    agentId: "a-codex",
    workspaceId: "ws-1",
    agentTitle: "Codex 异步提问",
    workspaceTitle: "Codex",
    provider: "codex",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt,
    questions: [
      {
        id: "0",
        number: 1,
        title: "继续吗？",
        options: [{ letter: "A", label: "继续", recommended: true }],
        multiSelect: false,
        allowCustom: true,
      },
    ],
    precedingContext: "",
    replyPromptSummary: "",
    requestId: "permission-q1",
    requestName: "request_user_input_async",
    rawInput: {},
    requiresReloadBeforeRespond: true,
  };

  const errorItem: ErrorInboxItem = {
    fingerprint: "err:srv_host_a:a-err:1",
    kind: "error",
    serverId: "srv_host_a",
    hostLabel: "M4",
    agentId: "a-err",
    workspaceId: "ws-1",
    agentTitle: "失败会话",
    workspaceTitle: "失败",
    provider: "claude",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt,
    errorMessage: "CLI exited 1",
    occurredAtIso: new Date(askedAt).toISOString(),
    turnId: "turn-err",
  };

  let permStillPending = true;
  let codexReloadPending = true;

  mockPaseoClients.set("srv_host_a", {
    workspaces: {
      list: async () => ({ workspaces: [], pageInfo: { hasMore: false, nextCursor: null } }),
    },
    agents: {
      list: async () => ({ agents: [], pageInfo: { hasMore: false, nextCursor: null } }),
      ref: (agentId: string) => {
        if (agentId === "a-tq") {
          return {
            refresh: async () => ({
              agent: { id: "a-tq", archivedAt: null, status: "running", metadata: {} },
            }),
            setMetadata: async (patch: Record<string, unknown>) => {
              writtenMetadata.push(patch);
            },
            timeline: {
              refetch: async () => ({
                error: null,
                epoch: "e1",
                entries: [
                  {
                    seqStart: 1,
                    timestamp: new Date(askedAt).toISOString(),
                    item: { type: "assistant_message", text: textQuestion.replyText },
                  },
                  {
                    seqStart: 2,
                    timestamp: repliedAt,
                    item: { type: "user_message", text: "A，确认单栏" },
                  },
                ],
              }),
            },
          };
        }
        if (agentId === "a-perm") {
          return {
            refresh: async () => ({
              agent: {
                id: "a-perm",
                archivedAt: null,
                status: "running",
                pendingPermissions: permStillPending ? [{ id: "req-1", kind: "tool" }] : [],
              },
            }),
          };
        }
        if (agentId === "a-codex") {
          return {
            refresh: async () => ({
              agent: {
                id: "a-codex",
                archivedAt: null,
                status: "closed",
                pendingPermissions: [],
                persistence: {
                  metadata: {
                    asyncQuestions: [
                      {
                        item: {
                          id: "q1",
                          questions: [{ title: "继续吗？", options: ["继续"] }],
                        },
                      },
                    ],
                  },
                },
              },
            }),
            reload: async () => ({
              agent: {
                id: "a-codex",
                status: "idle",
                pendingPermissions: codexReloadPending
                  ? [{ id: "permission-q1", kind: "question" }]
                  : [],
              },
            }),
          };
        }
        return {
          refresh: async () => ({
            agent: {
              id: "a-err",
              archivedAt: null,
              status: "running",
              lastError: null,
              metadata: {},
            },
          }),
          setMetadata: async (patch: Record<string, unknown>) => {
            writtenMetadata.push(patch);
          },
          timeline: {
            refetch: async () => ({
              error: null,
              epoch: "e1",
              entries: [
                {
                  seqStart: 2,
                  timestamp: repliedAt,
                  item: { type: "user_message", text: "请重试并输出日志" },
                },
              ],
            }),
          },
        };
      },
    },
  });

  try {
    assert.equal(await probeLiveItemSettlement(textQuestion), "replied");
    assert.equal(writtenMetadata.length, 1);
    assert.equal(
      (writtenMetadata[0]?.[HISTORY_METADATA_KEY] as { kind?: string; action?: string })?.action,
      "answered",
    );

    assert.equal(await probeLiveItemSettlement(permItem), "open");
    permStillPending = false;
    assert.equal(await probeLiveItemSettlement(permItem), "resolved");

    assert.equal(await probeLiveItemSettlement(dormantNativeQ), "open");
    assert.equal(await reloadAgentForNativeQuestion(dormantNativeQ), "live");
    codexReloadPending = false;
    assert.equal(await reloadAgentForNativeQuestion(dormantNativeQ), "stale");

    assert.equal(await probeLiveItemSettlement(errorItem), "replied");
  } finally {
    mockPaseoClients.clear();
  }
});

test("watchLiveItemConversation ignores dormant closed Codex permissions and fires on live permission resolution", () => {
  let agentHandler: ((update: { kind: string; agent?: unknown }) => void) | null = null;
  mockPaseoClients.set("srv_host_a", {
    agents: {
      ref: () => ({
        subscribe: (cb: (update: { kind: string; agent?: unknown }) => void) => {
          agentHandler = cb;
          return () => {
            agentHandler = null;
          };
        },
      }),
    },
  });

  try {
    let calls = 0;
    const dormantQ: NativeQuestionInboxItem = {
      fingerprint: "native:srv_host_a:a-c:permission-q1:h",
      kind: "native-question",
      serverId: "srv_host_a",
      hostLabel: "M4",
      agentId: "a-c",
      workspaceId: null,
      agentTitle: "Dormant",
      workspaceTitle: null,
      provider: "codex",
      projectKey: "workflow",
      projectLabel: "Workflow",
      projectOrder: 1,
      isBot: false,
      scheduleId: null,
      askedAt: Date.now(),
      questions: [],
      precedingContext: "",
      replyPromptSummary: "",
      requestId: "permission-q1",
      requestName: "request_user_input_async",
      rawInput: {},
      requiresReloadBeforeRespond: true,
    };
    const stop = watchLiveItemConversation(dormantQ, () => {
      calls += 1;
    });
    assert.ok(agentHandler);
    agentHandler!({
      kind: "update",
      agent: { id: "a-c", status: "closed", archivedAt: null, pendingPermissions: [] },
    });
    assert.equal(calls, 0);
    agentHandler!({
      kind: "update",
      agent: { id: "a-c", status: "running", archivedAt: null, pendingPermissions: [] },
    });
    assert.equal(calls, 1);
    stop();
  } finally {
    mockPaseoClients.clear();
  }
});

test("review regressions: permission timeout preserves draft, stale error/dismiss preserve truth, superseded text-question closes, and native error reply records history", async () => {
  resetRpcBridgeForTests();
  resetCrossHostStoreForTests();
  resetDraftStoreForTests();
  syncKnownHostSummaries([{ serverId: "srv_host_a", label: "M4", status: "online" }]);

  const now = Date.parse("2026-12-18T16:10:00.000Z");
  const writtenMeta: Array<{ agentId: string; patch: Record<string, unknown> }> = [];
  let respondCalls = 0;

  const permItem: PermissionInboxItem = {
    fingerprint: "perm:srv_host_a:a-perm-net:req-net-1",
    kind: "permission",
    serverId: "srv_host_a",
    hostLabel: "M4",
    agentId: "a-perm-net",
    workspaceId: "ws-1",
    agentTitle: "超时审批",
    workspaceTitle: "Alpha",
    provider: "claude",
    projectKey: "alpha",
    projectLabel: "Alpha",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt: now,
    requestId: "req-net-1",
    requestKind: "tool",
    requestName: "Bash",
    requestTitle: "npm pack",
    description: "",
    inputPreview: "npm pack",
    rawInput: {},
  };

  upsertLocalDraft({
    fingerprint: permItem.fingerprint,
    serverId: "srv_host_a",
    agentId: permItem.agentId,
    payload: { kind: "permission", denyReason: "先别跑，等我确认" },
    immediate: true,
    skipRemoteSync: true,
  });

  const staleErrItem: ErrorInboxItem = {
    fingerprint: "err:srv_host_a:a-err-stale:2026-12-18T16:00:00.000Z:h",
    kind: "error",
    serverId: "srv_host_a",
    hostLabel: "M4",
    agentId: "a-err-stale",
    workspaceId: "ws-1",
    agentTitle: "过期错误",
    workspaceTitle: "Alpha",
    provider: "claude",
    projectKey: "alpha",
    projectLabel: "Alpha",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt: Date.parse("2026-12-18T16:00:00.000Z"),
    errorMessage: "old crash",
    occurredAtIso: "2026-12-18T16:00:00.000Z",
    turnId: "t-old",
  };

  upsertLocalDraft({
    fingerprint: staleErrItem.fingerprint,
    serverId: "srv_host_a",
    agentId: staleErrItem.agentId,
    payload: { kind: "error", followUp: "还没发出去的排查草稿" },
    immediate: true,
    skipRemoteSync: true,
  });

  const staleNativeQ: NativeQuestionInboxItem = {
    fingerprint: "native:srv_host_a:a-nq-stale:req-done:h",
    kind: "native-question",
    serverId: "srv_host_a",
    hostLabel: "M4",
    agentId: "a-nq-stale",
    workspaceId: "ws-1",
    agentTitle: "已答休眠原生题",
    workspaceTitle: "Alpha",
    provider: "codex",
    projectKey: "alpha",
    projectLabel: "Alpha",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt: now,
    requestId: "req-done",
    requestName: "request_user_input_async",
    rawInput: {},
    questions: [
      {
        id: "q1",
        number: 1,
        title: "选哪个？",
        options: [{ letter: "A", label: "选项 A", recommended: true }],
        multiSelect: false,
        allowCustom: true,
      },
    ],
    precedingContext: "",
    replyPromptSummary: "",
    requiresReloadBeforeRespond: true,
  };

  const supersededTextQ: TextQuestionInboxItem = {
    fingerprint: "text:srv_host_a:a-tq-sup:1",
    kind: "text-question",
    replySource: "standalone",
    serverId: "srv_host_a",
    hostLabel: "M4",
    agentId: "a-tq-sup",
    workspaceId: "ws-1",
    agentTitle: "被后续回复替代的文本题",
    workspaceTitle: "Alpha",
    provider: "claude",
    projectKey: "alpha",
    projectLabel: "Alpha",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt: Date.parse("2026-12-18T16:00:00.000Z"),
    questions: [
      {
        id: "q-1",
        number: 1,
        title: "是否继续？",
        options: [{ letter: "A", label: "继续", recommended: true }],
        multiSelect: false,
        allowCustom: true,
      },
    ],
    precedingContext: "",
    replyPromptSummary: "",
    replyText: "❓ 待你回复\n1. 是否继续？\nA. 继续（推荐）",
  };

  const undatedErrItem: ErrorInboxItem = {
    ...staleErrItem,
    fingerprint: "err:srv_host_a:a-err-undated::h",
    agentId: "a-err-undated",
    askedAt: 0,
    occurredAtIso: "",
    turnId: null,
  };

  const nativeErrItem: ErrorInboxItem = {
    ...staleErrItem,
    fingerprint: "err:srv_host_a:a-err-native:2026-12-18T16:05:00.000Z:h",
    agentId: "a-err-native",
    askedAt: Date.parse("2026-12-18T16:05:00.000Z"),
    occurredAtIso: "2026-12-18T16:05:00.000Z",
    turnId: null,
  };

  const structuredItem: StructuredQuestionInboxItem = {
    fingerprint: "card:srv_host_a:a-sq:card-live-1",
    kind: "structured-question",
    serverId: "srv_host_a",
    hostLabel: "M4",
    agentId: "a-sq",
    workspaceId: "ws-1",
    agentTitle: "结构化卡片",
    workspaceTitle: "Alpha",
    provider: "claude",
    projectKey: "alpha",
    projectLabel: "Alpha",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt: Date.parse("2026-12-18T16:00:00.000Z"),
    cardId: "card-live-1",
    createdAtIso: "2026-12-18T16:00:00.000Z",
    cardData: {
      cardId: "card-live-1",
      createdAt: "2026-12-18T16:00:00.000Z",
      status: "pending",
      questions: [
        {
          id: "q1",
          number: 1,
          title: "确认？",
          options: [{ letter: "A", label: "好", recommended: true }],
          multiSelect: false,
          allowCustom: true,
        },
      ],
    },
    questions: [
      {
        id: "q1",
        number: 1,
        title: "确认？",
        options: [{ letter: "A", label: "好", recommended: true }],
        multiSelect: false,
        allowCustom: true,
      },
    ],
    precedingContext: "",
    replyPromptSummary: "",
  };

  let sqState: "open" | "dismissed" | "replied" = "open";

  mockPaseoClients.set("srv_host_a", {
    agents: {
      ref: (agentId: string) => ({
        refresh: async () => {
          if (agentId === "a-perm-net") {
            throw new Error("WebSocket request timed out");
          }
          if (agentId === "a-err-stale") {
            return {
              agent: {
                id: agentId,
                status: "idle",
                archivedAt: null,
                lastError: null,
                metadata: {},
              },
            };
          }
          if (agentId === "a-nq-stale") {
            return {
              agent: {
                id: agentId,
                status: "closed",
                archivedAt: null,
                pendingPermissions: [],
                metadata: {},
              },
            };
          }
          if (agentId === "a-err-undated") {
            return {
              agent: {
                id: agentId,
                status: "error",
                archivedAt: null,
                lastError: { message: "old crash" },
                metadata: {},
              },
            };
          }
          if (agentId === "a-sq") {
            return {
              agent: {
                id: agentId,
                status: "idle",
                archivedAt: null,
                metadata:
                  sqState === "open"
                    ? { "ask-inbox.pendingCard": structuredItem.cardData }
                    : {},
              },
            };
          }
          return {
            agent: {
              id: agentId,
              status: "idle",
              archivedAt: null,
              pendingPermissions: [],
              metadata: {},
            },
          };
        },
        reload: async () => ({
          agent: {
            id: agentId,
            status: "idle",
            archivedAt: null,
            pendingPermissions: [],
            metadata: {},
          },
        }),
        respondToPermission: async () => {
          respondCalls += 1;
        },
        setMetadata: async (patch: Record<string, unknown>) => {
          writtenMeta.push({ agentId, patch });
        },
        timeline: {
          refetch: async () => {
            if (agentId === "a-tq-sup") {
              return {
                error: null,
                epoch: "e1",
                entries: [
                  {
                    seqStart: 1,
                    timestamp: "2026-12-18T16:00:00.000Z",
                    item: { type: "assistant_message", text: supersededTextQ.replyText },
                  },
                  {
                    seqStart: 2,
                    timestamp: "2026-12-18T16:01:00.000Z",
                    item: {
                      type: "user_message",
                      text: '<paseo-message kind="agent-message" source-agent-id="bot-1"/>',
                    },
                  },
                  {
                    seqStart: 3,
                    timestamp: "2026-12-18T16:02:00.000Z",
                    item: { type: "assistant_message", text: "All done." },
                  },
                ],
              };
            }
            if (agentId === "a-err-undated") {
              return {
                error: null,
                epoch: "e1",
                entries: [
                  {
                    seqStart: 1,
                    timestamp: "2026-12-18T15:00:00.000Z",
                    item: { type: "user_message", text: "Original task prompt" },
                  },
                ],
              };
            }
            if (agentId === "a-err-native") {
              return {
                error: null,
                epoch: "e1",
                entries: [
                  {
                    seqStart: 2,
                    timestamp: "2026-12-18T16:06:00.000Z",
                    item: { type: "user_message", text: "换个镜像重试" },
                  },
                ],
              };
            }
            if (agentId === "a-sq" && sqState === "open") {
              return {
                error: null,
                epoch: "e1",
                entries: [
                  {
                    seqStart: 2,
                    timestamp: "2026-12-18T16:00:30.000Z",
                    item: { type: "user_message", text: "补充问一下背景，先别关卡片" },
                  },
                ],
              };
            }
            if (agentId === "a-sq" && sqState === "replied") {
              return {
                error: null,
                epoch: "e1",
                entries: [
                  {
                    seqStart: 2,
                    timestamp: "2026-12-18T16:01:00.000Z",
                    item: {
                      type: "user_message",
                      text: "A",
                      clientMessageId: "ask-inbox:answer:card-live-1",
                    },
                  },
                ],
              };
            }
            return { error: null, epoch: "e1", entries: [] };
          },
        },
      }),
    },
  });

  try {
    // 1. Network timeout on permission refresh rethrows instead of misclassifying as stale & deleting denyReason draft.
    await assert.rejects(() => respondPermissionApproval(permItem, "deny", "先别跑，等我确认"), /timed out/);
    assert.equal(respondCalls, 0);
    assert.equal(getDraftPayload(permItem.fingerprint, "permission")?.denyReason, "先别跑，等我确认");

    // 2. Stale error retry preserves local error follow-up draft.
    const staleRetry = await retryErroredAgent(staleErrItem, "未发出的排查文本");
    assert.equal(staleRetry.status, "stale");
    assert.equal(getDraftPayload(staleErrItem.fingerprint, "error")?.followUp, "还没发出去的排查草稿");

    // 3. Stale dismissNativeQuestion returns "stale" without calling respondToPermission or writing dismissed history.
    const dismissResult = await dismissNativeQuestion(staleNativeQ);
    assert.equal(dismissResult, "stale");
    assert.equal(respondCalls, 0);
    assert.equal(writtenMeta.some((m) => m.agentId === "a-nq-stale"), false);

    // 4. Superseded text-question (machine message -> non-question reply) settles as "closed", not infinite "open".
    assert.equal(await probeLiveItemSettlement(supersededTextQ), "closed");

    // 5. Undated error does NOT treat the earlier original task prompt as a recovery reply.
    assert.equal(await probeLiveItemSettlement(undatedErrItem), "open");

    // 6. Native error direct reply settles AND writes deterministic retried history metadata.
    assert.equal(await probeLiveItemSettlement(nativeErrItem), "replied");
    const nativeErrHist = writtenMeta.find((m) => m.agentId === "a-err-native")?.patch[
      HISTORY_METADATA_KEY
    ] as { kind?: string; action?: string; responseText?: string } | undefined;
    assert.equal(nativeErrHist?.kind, "error");
    assert.equal(nativeErrHist?.action, "retried");
    assert.equal(nativeErrHist?.responseText, "换个镜像重试");

    // 7. Structured-question probe exercises open, closed (dismissed), and replied states.
    assert.equal(await probeLiveItemSettlement(structuredItem), "open");
    sqState = "dismissed";
    assert.equal(await probeLiveItemSettlement(structuredItem), "closed");
    sqState = "replied";
    assert.equal(await probeLiveItemSettlement(structuredItem), "replied");
  } finally {
    mockPaseoClients.clear();
  }
});

test("fallback snapshots recheck agent relationships before reusing cached text questions", async () => {
  const host = { serverId: "fallback", label: "Host", status: "online" } as const;
  const now = new Date().toISOString();
  const make = (id: string, parent?: string) => ({
    id, title: id, workspaceId: "task", provider: "mock", status: "idle", updatedAt: now,
    metadata: {}, labels: parent ? { "paseo.parent-agent-id": parent } : {} as Record<string, string>,
  });
  const bot = { ...make("owner"), workspaceId: "bot", metadata: { "personal-assistants.bot-id": "alpha" } as Record<string, string> };
  const independent = make("independent", bot.id);
  const child = make("review", independent.id);
  const records = [bot, independent, child, make("report")];
  let online = true;
  let answered = false;
  let recorded: Record<string, unknown> | undefined;
  const client = {
    hosts: {
      async client(serverId: string) {
        if (!online || serverId !== "parent-host") throw new Error("offline");
        return {
          agents: { ref: (id: string) => ({ refresh: async () => ({
            agent: { id, workspaceId: "bot", metadata: { "personal-assistants.bot-id": "remote" } },
          }) }) },
          dispose: async () => {},
        };
      },
    },
    agents: {
      list: async () => ({ entries: records.map(agent => ({ agent })), pageInfo: { hasMore: false } }),
      ref: (id: string) => {
        const agent = records.find(row => row.id === id);
        const text = id === bot.id ? "Done." : id === "report" ? "1. 选择\nA. 兼容（推荐）\nB. 重构" : "❓ 待你回复\nChoose a date.";
        return {
          refresh: async () => ({ agent }),
          setMetadata: async (value: Record<string, unknown>) => { recorded = value; },
          timeline: { refetch: async () => ({
            agent, entries: [
              { seqStart: 1, timestamp: now, item: { type: "assistant_message", text } },
              ...(answered ? [{
                seqStart: 2, timestamp: new Date(Date.parse(now) + 2000).toISOString(),
                item: { type: "user_message", text: "Thursday" },
              }] : []),
            ],
          }) },
        };
      },
    },
    workspaces: { list: async () => ({ entries: [{ id: "task" }], pageInfo: { hasMore: false } }) },
  };
  mockPaseoClients.set(host.serverId, client);
  try {
    const read = async () => (await scanHostInboxFallbackSnapshot(host, Date.now())).items;
    const items = await read();
    assert.deepEqual(items.map(i => i.agentId), [independent.id]);
    const { fingerprint, agentId } = items[0]!;
    upsertLocalDraft({
      fingerprint, agentId, serverId: host.serverId,
      payload: {
        kind: "question", activeIndex: 0, holdBeforeSend: false,
        answers: { q: { letters: [], customText: "Monday", useCustom: true } },
      },
      immediate: true, skipRemoteSync: true,
    });
    assert.ok(getDraftPayload(fingerprint, "question"));
    bot.metadata = {};
    assert.deepEqual(await read(), []);
    assert.equal(await probeLiveItemSettlement(items[0]!), "closed");
    assert.equal(getDraftPayload(fingerprint, "question"), null);
    assert.ok(getSettledAtMap().has(fingerprint));
    const history = { ...items[0], kind: "text-question" } as InboxHistoryEntry;
    assert.equal((await restoreDismissedHistoryQuestion(history)).status, "stale");

    // The app knows only the task host. That daemon has a route to the bot.
    independent.labels["paseo.parent-server-id"] = "parent-host";
    const routed = await read();
    assert.deepEqual(routed.map(i => i.agentId), [independent.id]);
    assert.equal(await probeLiveItemSettlement(routed[0]!), "open");
    online = false;
    assert.equal(await probeLiveItemSettlement(routed[0]!), "open");
    assert.deepEqual((await read()).map(i => i.agentId), [independent.id]);
    answered = true;
    assert.equal(await probeLiveItemSettlement(routed[0]!), "replied");
    const historyReceipt = recorded?.[HISTORY_METADATA_KEY] as { responseText: string } | undefined;
    assert.equal(historyReceipt?.responseText, "Thursday");
    independent.labels["paseo.parent-agent-id"] = child.id;
    assert.deepEqual(await read(), []);
    assert.equal(await probeLiveItemSettlement(routed[0]!), "closed");
  } finally {
    mockPaseoClients.clear();
  }
});

test("respondPermissionApproval treats already-resolved race as stale and never fabricates manual history when fire-and-forget send stays unconfirmed", async () => {
  jest.useFakeTimers();
  const serverId = "srv-race-stale";
  let metaWrites = 0;
  let respondBehavior: "throw_resolved" | "unconfirmed" = "throw_resolved";
  mockPaseoClients.set(serverId, {
    agents: {
      ref: () => ({
        refresh: async () => ({
          agent: {
            id: "a-race",
            pendingPermissions: [{ id: "req-race", kind: "tool", name: "Bash" }],
          },
        }),
        respondToPermission: async () => {
          if (respondBehavior === "throw_resolved") {
            throw new Error("No pending permission request with id req-race");
          }
          // Fire-and-forget send returns without clearing pendingPermissions on daemon.
        },
        setMetadata: async () => {
          metaWrites += 1;
        },
      }),
    },
  });
  const permItem: PermissionInboxItem = {
    fingerprint: `perm:${serverId}:a-race:req-race`,
    kind: "permission",
    serverId,
    hostLabel: "M4",
    agentId: "a-race",
    workspaceId: "wks-null",
    agentTitle: "Race Task",
    workspaceTitle: null,
    provider: "claude",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt: Date.now(),
    requestId: "req-race",
    requestKind: "tool",
    requestName: "Bash",
    requestTitle: "Bash",
    description: "Dangerous rm operation on '../probe/*': ...",
    inputPreview: "cd src && rm ../probe/*",
    rawInput: { command: "cd src && rm ../probe/*" },
  };
  try {
    const result = await respondPermissionApproval(permItem, "allow");
    assert.equal(result.status, "stale");
    assert.equal(metaWrites, 0);

    respondBehavior = "unconfirmed";
    const unconfirmed = assert.rejects(respondPermissionApproval(permItem, "deny", "拒绝"), /暂未收到服务端审批确认/);
    await jest.advanceTimersByTimeAsync(155);
    await unconfirmed;
    assert.equal(metaWrites, 0);
  } finally {
    mockPaseoClients.clear();
  }
});

test("history reads timelines only for unresolved legacy rows that survive ledger reconciliation", async () => {
  resetCrossHostStoreForTests();
  resetRpcBridgeForTests();
  const serverId = "history-host";
  const handledAtMs = Date.now();
  const entries = Array.from({ length: 100 }, (_, index) => ({
    agent: {
      id: "history-" + index,
      workspaceId: "space-" + index,
      provider: "test",
      title: "Follow /schedule",
      labels: {},
      metadata: { [READ_AT_METADATA_KEY]: new Date(handledAtMs).toISOString() },
    },
  }));
  const ledger = entries.map(({ agent }) => ({
    id: agent.id, agentId: agent.id, handledAtMs, kind: "report", action: "read", title: "Recorded", responseText: "",
  }));
  const disconnect = connectInboxHostRpc(createFakeHostClient({ serverId, ledger }));
  const reads: string[] = [];
  const client = { agents: {
    list: async () => ({ entries, pageInfo: { hasMore: false } }),
    ref: (id: string) => ({ timeline: { refetch: async () => {
      reads.push(id);
      return { entries: [], hasMore: false };
    } } }),
  } };
  const load = () => fetchHostHistoryEntries({ serverId, label: "History", status: "online" }, { client: client as never });
  try {
    const first = await load();
    assert.equal(first.length, 100);
    assert.ok(first.every(({ title }) => title === "Recorded"));
    assert.equal(reads.length, 0);
    ledger.pop();
    assert.equal((await load()).length, 100);
    assert.deepEqual(reads, ["history-99"]);
  } finally {
    disconnect();
  }
});
