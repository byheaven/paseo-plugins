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

function renderSidebar(indicator: string | null, status: string) {
  const ref = createEntityRefs().workspace("local", "watch");
  const workspace = { ref, id: ref.id, name: "Review", indicator, status };
  const source = {
    getSnapshot: () => ({ workspaces: [workspace], agents: [] }),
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
  ]) {
    expect(html).toContain(">1 运行中</span>");
    expect(html).toContain('aria-label="打开工作区 Review（等待中）"');
    expect(html).toContain(">等待中</span>");
  }
  const running = renderSidebar("running", "waiting");
  expect(running).toContain('aria-label="打开工作区 Review"');
  expect(running).not.toContain("等待中");
  expect(renderSidebar("done", "waiting")).not.toContain("打开工作区 Review");
});

test("waiting never hides a failure or a request for input", () => {
  for (const [status, label] of [["failed", "出错"], ["needs_input", "待回复"]]) {
    const html = renderSidebar("waiting", status);
    expect(html).toContain(`>${label}</span>`);
    expect(html).not.toContain("等待中");
  }
});
