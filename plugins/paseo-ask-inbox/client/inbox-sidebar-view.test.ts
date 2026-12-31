import { beforeEach, expect, mock, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createEntityRefs, PluginClientStateProvider } from "@getpaseo/plugin/client/host";
import type { PluginHostSummary } from "@getpaseo/plugin/client";
import { hostInboxSnapshotSchema } from "../shared/inbox-snapshot";
import { botRecordSchema, summarizeBotRecord } from "../shared/bots";
import {
  receiveHostBotsSnapshot,
  registerBotHost,
  resetBotStoreForTests,
  setSelectedBotKey,
} from "./bot-store";
import {
  receiveHostSnapshot,
  resetCrossHostStoreForTests,
  syncKnownHostSummaries,
} from "./cross-host-store";
import {
  resetSidebarPrefsStoreForTests,
  toggleWorkspaceBucket,
} from "./sidebar-prefs-store";

// The host injects missing client exports. Keep the SDK's actual collection and entity hooks.
const { useAgent, useAgents, useWorkspace, useWorkspaces } =
  await import("../node_modules/@getpaseo/plugin/dist/client/client-state.js");
const Container = ({ children }: { children: ReactNode }) => children;
let mockHosts: PluginHostSummary[] = [];
mock.module("react-native", () => ({
  Platform: { OS: "web" },
  View: Container,
  Text: ({ children }: { children: ReactNode }) => createElement("span", {}, children),
  Pressable: ({ children, accessibilityLabel }: { children: ReactNode; accessibilityLabel: string }) =>
    createElement("button", { "aria-label": accessibilityLabel }, children),
}));
mock.module("@getpaseo/plugin/client/ui", () => ({
  Icon: () => null,
  ProviderIcon: ({ provider }: { provider: string }) => createElement("i", { "data-engine": provider }),
  ScrollView: Container,
  TextInput: "input",
  useToast: () => null,
}));
mock.module("@getpaseo/plugin/client", () => ({
  useAgent, useAgents, useWorkspace, useWorkspaces, useHosts: () => mockHosts,
  useRpc: () => null, useSettings: () => null, getPaseoClient: () => null,
}));

const { createInboxSidebarView } = await import("./inbox-sidebar-view");
const Sidebar = createInboxSidebarView(() => {});

function renderSidebarWorkspaces(
  workspacesInput: Array<{
    id: string;
    name: string;
    hostId?: string;
    indicator?: string | null;
    status?: string;
    lastPromptAt?: string | null;
    pinnedAt?: string | null;
    projectDisplayName?: string;
    background?: boolean;
  }>,
  members: Record<string, unknown>[] = [],
) {
  const refs = createEntityRefs();
  const workspaces = workspacesInput.map((item) => {
    const hostId = item.hostId ?? "remote";
    const ref = refs.workspace(hostId, item.id);
    return {
      ref,
      hostId,
      id: item.id,
      name: item.name,
      indicator: item.indicator ?? "done",
      status: item.status ?? "done",
      lastPromptAt: item.lastPromptAt ?? null,
      pinnedAt: item.pinnedAt ?? null,
      projectDisplayName: item.projectDisplayName ?? null,
      background: item.background ?? false,
    };
  });
  const byKey = new Map(workspaces.map((ws) => [ws.ref.key, ws]));
  const defaultWs = workspaces[0]!;
  const agents = members.map(({ hostId = defaultWs.hostId, workspaceId = defaultWs.id, id, ...fields }, i) => ({
    ref: refs.agent(String(hostId), String(id ?? i)),
    workspace: refs.workspace(String(hostId), String(workspaceId)),
    id: String(id ?? i),
    hostId: String(hostId),
    workspaceId: String(workspaceId),
    status: "idle",
    backgroundWork: { count: 0 },
    ...fields,
  }));
  const source = {
    getSnapshot: () => ({ workspaces, agents }),
    getWorkspace: (ref: { key: string }) => byKey.get(ref.key) ?? null,
    getAgent: (ref: string | { key: string }) =>
      agents.find((agent) => typeof ref !== "string" && agent.ref.key === ref.key) ?? null,
    subscribe: () => () => {},
  };
  return renderToStaticMarkup(createElement(PluginClientStateProvider, { source },
    createElement(Sidebar, {
      active: {},
      layout: { compact: false, platform: "web" },
      theme: { colors: {
        surface1: "#181b21", surface2: "#222630", accent: "#4f86f7", foreground: "#f4f6fa",
        statusWarning: "#f59e0b", statusDanger: "#ef4444", statusSuccess: "#22c55e",
      } },
    }),
  ));
}

function renderSidebar(indicator: string | null, status: string, members: Record<string, unknown>[] = []) {
  return renderSidebarWorkspaces([{ id: "watch", name: "Review", indicator, status }], members);
}

beforeEach(() => {
  mockHosts = [];
  resetSidebarPrefsStoreForTests();
  resetCrossHostStoreForTests();
  resetBotStoreForTests();
});

test("the default drawer counts waiting work and shows a visible and spoken badge", () => {
  for (const html of [
    renderSidebar("waiting", "waiting"),
    renderSidebar("waiting", "done"),
    renderSidebar(null, "waiting"),
    renderSidebar("done", "waiting"),
  ]) {
    expect(html).toContain(">1 运行中</span>");
    expect(html).toContain('aria-label="打开工作区 Review（等待中）"');
    expect(html).toContain(">等待中</span>");
  }
  const running = renderSidebar("running", "waiting");
  expect(running).toContain('aria-label="打开工作区 Review"');
  expect(running).not.toContain("等待中");
});

test("a stale workspace and finished siblings cannot hide an attached turn or a live wait", () => {
  const root = { backgroundWork: { count: 1 } };
  const finished = { parentAgentId: "0", requiresAttention: true, attentionReason: "finished" };
  const child = { parentAgentId: "0", status: "running" };
  for (const members of [[root, finished, child, finished], [{}, child], [{ status: "initializing" }]]) {
    const html = renderSidebar("attention", "attention", members);
    expect(html).toContain(">1 运行中</span>");
    expect(html).toContain('aria-label="打开工作区 Review"');
  }
  expect(renderSidebar("attention", "attention", [root])).toContain("打开工作区 Review（等待中）");
  expect(renderSidebar("waiting", "waiting", [child])).not.toContain("等待中");
});

test("finished, hidden and unrelated turns cannot keep a workspace running", () => {
  const busy = { status: "running" };
  const html = renderSidebar("attention", "attention", [
    { requiresAttention: true, attentionReason: "finished" },
    { ...busy, background: true }, { ...busy, labels: { "paseo-bots.helper": "task" } },
    { ...busy, workspaceId: "other" }, { ...busy, hostId: "local" },
  ]);
  expect(html).not.toContain("打开工作区 Review");
});

test("waiting never hides a failure or a request for input", () => {
  for (const [status, label] of [["failed", "出错"], ["needs_input", "待回复"]]) {
    const html = renderSidebar("waiting", status);
    expect(html).toContain(`>${label}</span>`);
    expect(html).not.toContain("等待中");
    const mixed = renderSidebar(status, status, [{ status: "running", parentAgentId: "root" }]);
    expect(mixed).toContain(`aria-label="打开工作区 Review（${label}）"`);
    expect(renderSidebar(status, status)).not.toContain("打开工作区 Review");
  }
});

test("failed workspace suppresses red error badge during active recovery/claim, shows mild quota badge on rate limit, and keeps real fault red", () => {
  const futureIso = new Date(Date.now() + 25_000).toISOString();
  const nowIso = new Date().toISOString();

  // Fresh un-persisted native failure (pre-claim grace < 3s) suppresses red flash;
  // once older than 3s with no recovery metadata, red "出错" surfaces cleanly.
  const preClaimFresh = renderSidebar("waiting", "failed", [
    {
      status: "error",
      attentionReason: "error",
      updatedAt: nowIso,
      metadata: {},
    },
  ]);
  expect(preClaimFresh).not.toContain(">出错</span>");
  expect(preClaimFresh).not.toContain("额度受限");

  const settledUnclaimed = renderSidebar("waiting", "failed", [
    {
      status: "error",
      attentionReason: "error",
      updatedAt: new Date(Date.now() - 5_000).toISOString(),
      metadata: {},
    },
  ]);
  expect(settledUnclaimed).toContain(">出错</span>");

  // Active smart-router recoveryClaim suppresses workspace-level "出错" flash.
  const claiming = renderSidebar("waiting", "failed", [
    {
      status: "error",
      attentionReason: "error",
      metadata: {
        "smart-router.recoveryClaim": {
          claimId: "c-1",
          claimedAt: nowIso,
          expiresAt: futureIso,
        },
      },
    },
  ]);
  expect(claiming).not.toContain(">出错</span>");
  expect(claiming).not.toContain("额度受限");

  // Active autoResume metadata also suppresses workspace-level "出错" flash.
  const autoResuming = renderSidebar("waiting", "failed", [
    {
      status: "error",
      attentionReason: "error",
      metadata: {
        "smart-router.autoResume": { jobId: "ar-1", status: "waiting" },
      },
    },
  ]);
  expect(autoResuming).not.toContain(">出错</span>");

  // Unhandled terminal rate-limit stop renders mild "额度受限" instead of red "出错".
  const rateLimited = renderSidebar("waiting", "failed", [
    {
      status: "error",
      attentionReason: "error",
      metadata: {
        "ask-inbox.lastError": {
          turnId: "t-1",
          message: "You've hit your 5-hour usage limit",
          occurredAt: nowIso,
          failureKind: "rate_limit",
        },
      },
    },
  ]);
  expect(rateLimited).toContain(">额度受限</span>");
  expect(rateLimited).toContain('aria-label="打开工作区 Review（额度受限）"');
  expect(rateLimited).not.toContain(">出错</span>");

  // Mixed workspace with one rate-limited agent and one real crash must keep red "出错".
  const mixedFault = renderSidebar("waiting", "failed", [
    {
      status: "error",
      attentionReason: "error",
      metadata: {
        "ask-inbox.lastError": {
          turnId: "t-1",
          message: "You've hit your 5-hour usage limit",
          occurredAt: nowIso,
          failureKind: "rate_limit",
        },
      },
    },
    {
      status: "error",
      attentionReason: "error",
      metadata: {
        "ask-inbox.lastError": {
          turnId: "t-2",
          message: "CLI process exited with code 137",
          occurredAt: nowIso,
          failureKind: "error",
        },
      },
    },
  ]);
  expect(mixedFault).toContain(">出错</span>");
  expect(mixedFault).not.toContain(">额度受限</span>");
});

test("Workspaces done section groups strictly into 今天 / 昨天 / 更早 without 最近 7 天", () => {
  toggleWorkspaceBucket("done");
  const now = new Date();
  const todayIso = now.toISOString();
  const yesterdayIso = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 14, 0, 0).toISOString();
  const threeDaysAgoIso = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 3, 14, 0, 0).toISOString();
  const tenDaysAgoIso = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 10, 14, 0, 0).toISOString();

  const html = renderSidebarWorkspaces([
    { id: "ws-today", name: "TodayTask", lastPromptAt: todayIso },
    { id: "ws-yesterday", name: "YesterdayTask", lastPromptAt: yesterdayIso },
    { id: "ws-3d", name: "ThreeDayTask", lastPromptAt: threeDaysAgoIso },
    { id: "ws-10d", name: "TenDayTask", lastPromptAt: tenDaysAgoIso },
  ]);

  expect(html).toContain(">今天</span>");
  expect(html).toContain(">昨天</span>");
  expect(html).toContain(">更早</span>");
  expect(html).not.toContain("最近 7 天");
  expect(html).toContain("ThreeDayTask");
  expect(html).toContain("TenDayTask");
});

test("Workspaces shows soft 额度受限 independently of Inbox items, clears immediately on resume, and handles live snapshot + acked states", () => {
  toggleWorkspaceBucket("done");
  const nowIso = new Date().toISOString();
  const olderIso = new Date(Date.now() - 10_000).toISOString();

  // 1. Even on a read/done workspace (indicator/status = done), an unhandled rate-limit stopped member shows 额度受限 while Inbox stays empty.
  const doneRateLimited = renderSidebar("done", "done", [
    {
      id: "agent-rl",
      status: "error",
      attentionReason: "error",
      updatedAt: olderIso,
      metadata: {
        "ask-inbox.lastError": {
          turnId: "t-rl",
          message: "You've hit your 5-hour usage limit",
          occurredAt: olderIso,
          failureKind: "rate_limit",
        },
      },
    },
  ]);
  expect(doneRateLimited).toContain(">额度受限</span>");
  expect(doneRateLimited).toContain("暂无待处理事项");
  expect(doneRateLimited).not.toContain(">出错</span>");

  // 2. When user retries/resumes the agent (status becomes running even if attentionReason lags as "error"), 额度受限 disappears immediately.
  const resumedWithLaggingAttention = renderSidebar("running", "running", [
    {
      id: "agent-rl",
      status: "running",
      attentionReason: "error",
      updatedAt: nowIso,
      metadata: {
        "ask-inbox.lastError": {
          turnId: "t-rl",
          message: "You've hit your 5-hour usage limit",
          occurredAt: olderIso,
          failureKind: "rate_limit",
        },
      },
    },
  ]);
  expect(resumedWithLaggingAttention).not.toContain(">额度受限</span>");
  expect(resumedWithLaggingAttention).not.toContain(">出错</span>");

  // 3. Delegated bot handoff in progress (smart-router.autoResume mode=delegated) stays quiet (no 额度受限 / no 出错).
  const delegatedHandoff = renderSidebar("failed", "failed", [
    {
      id: "agent-del",
      status: "error",
      attentionReason: "error",
      updatedAt: olderIso,
      metadata: {
        "smart-router.autoResume": { jobId: "ar-del", status: "waiting", mode: "delegated" },
      },
    },
  ]);
  expect(delegatedHandoff).not.toContain(">额度受限</span>");
  expect(delegatedHandoff).not.toContain(">出错</span>");

  // 4. Already acknowledged rate-limit stop does not fall back to red 出错.
  const ackedRateLimit = renderSidebar("failed", "failed", [
    {
      id: "agent-ack",
      status: "error",
      attentionReason: "error",
      updatedAt: olderIso,
      metadata: {
        "ask-inbox.lastError": {
          turnId: "t-ack",
          message: "You've hit your 5-hour usage limit",
          occurredAt: olderIso,
          failureKind: "rate_limit",
        },
        "ask-inbox.errorAckAt": nowIso,
      },
    },
  ]);
  expect(ackedRateLimit).not.toContain(">出错</span>");
  expect(ackedRateLimit).not.toContain(">额度受限</span>");

  // 5. Server-verified native-only rate limit (no ask-inbox.lastError metadata) surfaced via live snapshot rateLimitedAgentIds, with 0 Inbox items.
  mockHosts = [{ serverId: "remote", label: "Remote", status: "online" }];
  syncKnownHostSummaries(mockHosts);
  receiveHostSnapshot(
    hostInboxSnapshotSchema.parse({
      serverId: "remote",
      hostLabel: "Remote",
      generatedAtMs: Date.now(),
      revision: 1,
      items: [],
      rateLimitedAgentIds: ["agent-native-rl"],
      primaryReturnTarget: null,
    }),
    "subscription",
  );
  const nativeOnlyRateLimit = renderSidebar("failed", "failed", [
    {
      id: "agent-native-rl",
      status: "error",
      attentionReason: "error",
      updatedAt: olderIso,
      metadata: {},
    },
  ]);
  expect(nativeOnlyRateLimit).toContain(">额度受限</span>");
  expect(nativeOnlyRateLimit).toContain("暂无待处理事项");
  expect(nativeOnlyRateLimit).not.toContain(">出错</span>");

  // 6. Real fault in live Inbox overrides a stale rate-limit ask-inbox.lastError on the same agent.
  receiveHostSnapshot(
    hostInboxSnapshotSchema.parse({
      serverId: "remote",
      hostLabel: "Remote",
      generatedAtMs: Date.now() + 100,
      revision: 2,
      items: [
        {
          fingerprint: "err:remote:agent-stale-rl:2026:abc",
          kind: "error",
          serverId: "remote",
          hostLabel: "Remote",
          agentId: "agent-stale-rl",
          workspaceId: "watch",
          agentTitle: "Review",
          workspaceTitle: "Review",
          provider: "codex",
          projectKey: "workflow",
          projectLabel: "Workflow",
          projectOrder: 1,
          isBot: false,
          scheduleId: null,
          askedAt: Date.now(),
          errorMessage: "ENOSPC: no space left on device",
          occurredAtIso: nowIso,
          turnId: "t-crash",
          failureKind: "error",
        },
      ],
      primaryReturnTarget: null,
    }),
    "subscription",
  );
  const realCrashOverStaleMeta = renderSidebar("failed", "failed", [
    {
      id: "agent-stale-rl",
      status: "error",
      attentionReason: "error",
      updatedAt: olderIso,
      metadata: {
        "ask-inbox.lastError": {
          turnId: "t-old-rl",
          message: "You've hit your 5-hour usage limit",
          occurredAt: olderIso,
          failureKind: "rate_limit",
        },
      },
    },
  ]);
  expect(realCrashOverStaleMeta).toContain(">出错</span>");
  expect(realCrashOverStaleMeta).not.toContain(">额度受限</span>");
});

test("a workspace shows only its lead session's engine, with account aliases drawn as their engine", () => {
  const engines = (html: string) => [...html.matchAll(/data-engine="([^"]*)"/g)].map((match) => match[1]);
  const running = { status: "running" };
  const lead = { ...running, provider: "claude", createdAt: "2026-01-01T10:00:00.000Z" };
  const reviewer = { ...running, provider: "codex", createdAt: "2026-01-01T11:00:00.000Z", labels: { "paseo.parent-agent-id": "lead" } };
  const hidden = { provider: "pi", createdAt: "2026-01-01T09:00:00.000Z", background: true };

  expect(engines(renderSidebar("running", "running", [reviewer, hidden, lead]))).toEqual(["claude"]);
  expect(engines(renderSidebar("running", "running", [{ ...lead, provider: "codex-work" }]))).toEqual(["codex"]);
  expect(engines(renderSidebar("running", "running"))).toEqual([]);

  const sameIdOnTwoHosts = renderSidebarWorkspaces(
    [
      { id: "watch", name: "A", hostId: "a", indicator: "running", status: "running" },
      { id: "watch", name: "B", hostId: "b", indicator: "running", status: "running" },
    ],
    [
      { ...lead, id: "same", hostId: "a", workspaceId: "watch" },
      { ...lead, id: "same", hostId: "b", workspaceId: "watch", provider: "opencode" },
    ],
  );
  expect(engines(sameIdOnTwoHosts).sort()).toEqual(["claude", "opencode"]);
});

test("Workspaces lists only what belongs to the selected Bot, and the primary Bot takes the rest", () => {
  const bots = [["flow", true], ["amio", false], ["quiet", false]].map(([id, primary], order) =>
    summarizeBotRecord(botRecordSchema.parse({
      id, name: id, primary, order, mainAgentId: `${id}-main`, workspaceId: `${id}-home`,
      createdAtMs: 1, updatedAtMs: 1,
    }), `/bots/${id}`));
  registerBotHost("remote", 1);
  receiveHostBotsSnapshot({
    serverId: "remote", hostLabel: "Remote", revision: 1, generatedAtMs: 1,
    bots, archivedBots: [], projectRules: [],
    legacyImport: { available: false, totalCount: 0, pendingCount: 0, importedCount: 0 },
  }, 1);
  const running = { indicator: "running", status: "running" };
  const render = (botId: string) => {
    setSelectedBotKey(`remote:${botId}`);
    return renderSidebarWorkspaces([
      { id: "repo", name: "RepoTask", projectDisplayName: "amio", ...running },
      { id: "child", name: "DelegatedTask", projectDisplayName: "other", ...running },
      { id: "loose", name: "LooseTask", projectDisplayName: "other", ...running },
      { id: "amio-home", name: "AmioHome", background: true, ...running },
    ], [{ id: "worker", workspaceId: "child", parentAgentId: "amio-main" }]);
  };
  const listed = (html: string) => [...html.matchAll(/打开工作区 (\w+)/g)].map((match) => match[1]).sort();

  expect(listed(render("amio"))).toEqual(["DelegatedTask", "RepoTask"]);
  expect(listed(render("flow"))).toEqual(["LooseTask"]);
  // Every tile shows its own Bot's total, whichever Bot is selected.
  for (const selected of ["amio", "flow", "quiet"]) {
    const html = render(selected);
    expect(html).toContain('aria-label="amio，空闲，2 个工作区运行中"');
    expect(html).toContain('aria-label="flow，空闲，1 个工作区运行中"');
    expect(html).toContain('aria-label="quiet，空闲"');
  }
  expect(render("amio")).toContain(">2 运行中</span>");
  expect(render("flow")).toContain(">1 运行中</span>");
  expect(render("quiet")).toContain("还没有工作区");
  expect(render("quiet").indexOf("收件箱")).toBeLessThan(render("quiet").indexOf("amio，空闲，"));
  expect(render("quiet").indexOf("amio，空闲，")).toBeLessThan(render("quiet").indexOf(">Workspaces<"));
});
