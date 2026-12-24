import { beforeEach, expect, mock, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createEntityRefs, PluginClientStateProvider } from "@getpaseo/plugin/client/host";
import { resetSidebarPrefsStoreForTests } from "./sidebar-prefs-store";

// The host injects missing client exports. Keep the SDK's actual collection and entity hooks.
const { useAgents, useWorkspace, useWorkspaces } =
  await import("../node_modules/@getpaseo/plugin/dist/client/client-state.js");
const Container = ({ children }: { children: ReactNode }) => children;
mock.module("react-native", () => ({
  Platform: { OS: "web" },
  View: Container,
  Text: ({ children }: { children: ReactNode }) => createElement("span", {}, children),
  Pressable: ({ children, accessibilityLabel }: { children: ReactNode; accessibilityLabel: string }) =>
    createElement("button", { "aria-label": accessibilityLabel }, children),
}));
mock.module("@getpaseo/plugin/client/ui", () => ({
  Icon: () => null,
  ScrollView: Container,
  TextInput: "input",
  useToast: () => null,
}));
mock.module("@getpaseo/plugin/client", () => ({
  useAgents, useWorkspace, useWorkspaces, useHosts: () => [],
  useRpc: () => null, useSettings: () => null, getPaseoClient: () => null,
}));

const { createInboxSidebarView } = await import("./inbox-sidebar-view");
const Sidebar = createInboxSidebarView(() => {});

function renderSidebar(indicator: string | null, status: string, members: Record<string, unknown>[] = []) {
  const refs = createEntityRefs();
  const ref = refs.workspace("remote", "watch");
  const workspace = { ref, hostId: ref.hostId, id: ref.id, name: "Review", indicator, status };
  const agents = members.map(({ hostId = ref.hostId, workspaceId = ref.id, ...fields }, i) => ({
    ref: refs.agent(hostId, String(i)), workspace: refs.workspace(hostId, workspaceId),
    hostId, workspaceId, status: "idle", backgroundWork: { count: 0 }, ...fields,
  }));
  const source = {
    getSnapshot: () => ({ workspaces: [workspace], agents }),
    getWorkspace: () => workspace,
    subscribe: () => () => {},
  };
  return renderToStaticMarkup(createElement(PluginClientStateProvider, { source },
    createElement(Sidebar, {
      active: {},
      layout: { compact: false, platform: "web" },
      theme: { colors: {
        surface1: "#181b21", surface2: "#222630", accent: "#4f86f7", foreground: "#f4f6fa",
      } },
    }),
  ));
}

beforeEach(() => resetSidebarPrefsStoreForTests());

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
