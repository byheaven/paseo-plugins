import type { PluginWorkspaceLayout, PluginWorkspaceLayoutState } from "@getpaseo/plugin/client";
import { describe, expect, test } from "bun:test";
import {
  openCanvasInWorkspace,
  resolveEffectiveTargetAgent,
  selectActiveMainAgentId,
  sendQueuedToAgent,
} from "../client/layout-helper";
import { buildStableMessageId } from "../shared/prompts";
import type { WorkspaceAgentSummary } from "../shared/rpc";

describe("layout-helper: right sidebar placement & left conversation binding", () => {
  test("selectActiveMainAgentId tracks active paseo/agent tab in focused main pane", () => {
    const state: PluginWorkspaceLayoutState = {
      focusedPaneId: "main-1",
      focusedTabId: "tab-a",
      explorer: { visible: true },
      panes: [
        { id: "main-1", kind: "main", tabIds: ["tab-a", "tab-b"], activeTabId: "tab-b" },
        { id: "explorer-1", kind: "explorer", tabIds: ["tab-canvas"], activeTabId: "tab-canvas" },
      ],
      tabs: [
        { id: "tab-a", paneId: "main-1", panelId: "paseo/agent", params: { agentId: "agt_claude" }, locations: ["workspace"], title: "Claude", modified: false },
        { id: "tab-b", paneId: "main-1", panelId: "paseo/agent", params: { agentId: "agt_codex" }, locations: ["workspace"], title: "Codex", modified: false },
        { id: "tab-canvas", paneId: "explorer-1", panelId: "paseo-design-canvas/design", params: {}, locations: ["explorer", "workspace"], title: "Design", modified: false },
      ],
    };
    expect(selectActiveMainAgentId(state, "agt_fallback")).toBe("agt_codex");

    // Falls back to another main pane if focused pane shows a file panel.
    const fileFocused: PluginWorkspaceLayoutState = {
      ...state,
      panes: [
        { id: "main-1", kind: "main", tabIds: ["tab-file"], activeTabId: "tab-file" },
        { id: "main-2", kind: "main", tabIds: ["tab-a"], activeTabId: "tab-a" },
      ],
      tabs: [
        ...state.tabs,
        { id: "tab-file", paneId: "main-1", panelId: "paseo/file", params: { path: "README.md" }, locations: ["workspace"], title: "README", modified: false },
      ],
    };
    expect(selectActiveMainAgentId(fileFocused, "agt_fallback")).toBe("agt_claude");
  });

  test("openCanvasInWorkspace opens in right Explorer sidebar and moves reused main-pane tab there", () => {
    const calls: string[] = [];
    const layout = {
      workspaceId: "wks_1",
      open(target: unknown, opts: unknown) {
        calls.push(`open:${JSON.stringify({ target, opts })}`);
        return { tabId: "tab-canvas", paneId: "main-1" };
      },
      move(tabId: string, placement: unknown) {
        calls.push(`move:${tabId}:${JSON.stringify(placement)}`);
        return { tabId, paneId: "explorer-1" };
      },
      explorer: {
        show() {
          calls.push("explorer.show");
        },
        hide() {},
        toggle() {},
      },
      get(): PluginWorkspaceLayoutState {
        return {
          focusedPaneId: "main-1",
          focusedTabId: "tab-chat",
          explorer: { visible: false },
          panes: [{ id: "main-1", kind: "main", tabIds: ["tab-chat", "tab-canvas"], activeTabId: "tab-chat" }],
          tabs: [],
        };
      },
      focus() {},
      close() {},
      closePane() {},
      subscribe: () => () => {},
    } as unknown as PluginWorkspaceLayout;

    openCanvasInWorkspace(layout, { agentId: "agt_1", slug: "profile", placement: "explorer" });
    expect(calls[0]).toContain('"type":"explorer"');
    expect(calls[0]).toContain('"slug":"profile"');
    expect(calls).toContain('move:tab-canvas:{"type":"explorer"}');
    expect(calls).toContain("explorer.show");
  });

  test("the chat's design button returns to the design already open next to it", () => {
    const focused: string[] = [];
    let opened = 0;
    const design = (id: string, agentId?: string) => ({
      id,
      panelId: "paseo-design-canvas/design",
      params: { agentId, slug: id },
      paneId: "side",
    });
    const tabs = [design("shop", "agt_1"), design("profile", "agt_2")];
    const layout = {
      workspaceId: "wks_1",
      open: () => ({ tabId: `new-${++opened}`, paneId: "side" }),
      focus: (tabId: string) => void focused.push(tabId),
      explorer: { show() {} },
      get: () => ({ panes: [{ id: "side", kind: "explorer" }], tabs }),
    } as unknown as PluginWorkspaceLayout;
    expect(openCanvasInWorkspace(layout, { agentId: "agt_2" }).tabId).toBe("profile");
    expect(focused).toEqual(["profile"]);
    expect(openCanvasInWorkspace(layout, { agentId: "agt_3" }).tabId).toBe("new-1");
    tabs.push(design("garden"));
    expect(openCanvasInWorkspace(layout, { agentId: "agt_3" }).tabId).toBe("garden");
  });
});

describe("cross-model target resolution & safe queued send (Red-Team #5)", () => {
  const agents: WorkspaceAgentSummary[] = [
    { id: "agt_claude", title: "Claude Design", provider: "claude", model: "opus", status: "idle", updatedAt: null },
    { id: "agt_codex", title: "Codex Review", provider: "codex", model: "gpt-6.3", status: "running", updatedAt: null },
  ];

  test("tracks active left agent in auto mode and refuses silent drift when left or pinned agent disappears", () => {
    expect(
      resolveEffectiveTargetAgent({ pinnedAgentId: null, activeLeftAgentId: "agt_codex", fallbackAgentId: "agt_claude", liveAgents: agents }),
    ).toEqual({ agent: agents[1]!, mode: "auto", stalePinned: false, staleLeft: false });

    expect(
      resolveEffectiveTargetAgent({ pinnedAgentId: "agt_claude", activeLeftAgentId: "agt_codex", fallbackAgentId: null, liveAgents: agents }),
    ).toEqual({ agent: agents[0]!, mode: "pinned", stalePinned: false, staleLeft: false });

    // Pinned agent gone -> stalePinned: true, agent: null (never silently drifts!)
    expect(
      resolveEffectiveTargetAgent({ pinnedAgentId: "agt_archived", activeLeftAgentId: "agt_codex", fallbackAgentId: null, liveAgents: agents }),
    ).toEqual({ agent: null, mode: "missing", stalePinned: true, staleLeft: false });

    // Active left agent gone -> staleLeft: true, agent: null (never silently jumps to another agent!)
    expect(
      resolveEffectiveTargetAgent({ pinnedAgentId: null, activeLeftAgentId: "agt_archived", fallbackAgentId: "agt_claude", liveAgents: agents }),
    ).toEqual({ agent: null, mode: "missing", stalePinned: false, staleLeft: true });
  });

  test("sendQueuedToAgent passes activeTurnBehavior=queue + messageId, falls back ONLY on unsupported option, never retries on timeout", async () => {
    const calls: Array<{ text: string; opts: unknown }> = [];
    const okPaseo = {
      agents: {
        ref: () => ({
          send: async (text: string, opts?: unknown) => {
            calls.push({ text, opts });
          },
        }),
      },
    };
    await sendQueuedToAgent(okPaseo as never, "agt_1", "hi", "msg-1");
    expect(calls).toEqual([{ text: "hi", opts: { activeTurnBehavior: "queue", messageId: "msg-1" } }]);

    // Unsupported activeTurnBehavior -> falls back once
    let fallbackAttempts = 0;
    const oldHostPaseo = {
      agents: {
        ref: () => ({
          send: async (_text: string, opts?: { activeTurnBehavior?: string }) => {
            fallbackAttempts++;
            if (opts?.activeTurnBehavior) throw new Error("Unknown parameter activeTurnBehavior");
          },
        }),
      },
    };
    await sendQueuedToAgent(oldHostPaseo as never, "agt_1", "hi", "msg-2");
    expect(fallbackAttempts).toBe(2);

    // Timeout error -> MUST NOT retry (prevents duplicate sends!)
    let timeoutAttempts = 0;
    const timeoutPaseo = {
      agents: {
        ref: () => ({
          send: async () => {
            timeoutAttempts++;
            throw new Error("Request timed out after 15000ms");
          },
        }),
      },
    };
    await expect(sendQueuedToAgent(timeoutPaseo as never, "agt_1", "hi", "msg-3")).rejects.toThrow(/timed out/);
    expect(timeoutAttempts).toBe(1);

    // Generic error mentioning activeTurnBehavior without unsupported-option semantics -> MUST NOT retry
    let deliveryAttempts = 0;
    const deliveryFailPaseo = {
      agents: {
        ref: () => ({
          send: async () => {
            deliveryAttempts++;
            throw new Error("Timed out waiting for activeTurnBehavior acknowledgement");
          },
        }),
      },
    };
    await expect(sendQueuedToAgent(deliveryFailPaseo as never, "agt_1", "hi", "msg-4")).rejects.toThrow(/Timed out/);
    expect(deliveryAttempts).toBe(1);
  });

  test("buildStableMessageId is deterministic regardless of token order", () => {
    const a = buildStableMessageId("comments", "profile-v2", ["c-2", "c-1", "c-3"]);
    const b = buildStableMessageId("comments", "profile-v2", ["c-3", "c-1", "c-2"]);
    expect(a).toBe(b);
    expect(a).toMatch(/^dc-comments-profile-v2-[0-9a-f]{8}$/);
  });
});
