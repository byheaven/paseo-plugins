import type { PluginClientContext, PluginWorkspaceLayout, PluginWorkspaceLayoutState } from "@getpaseo/plugin/client";
import { describe, expect, test } from "bun:test";
import { followDesignActivity } from "../client/design-activity";
import { designPanelIdentity, registerMountedDesignTab } from "../client/layout-helper";
import { showNewDesign, takeTabHandoff } from "../client/open";
import type { CanvasEvent, DesignChange } from "../shared/events";

const change = (slug: string, changedAt: number, workspaceId = "wks_1"): DesignChange => ({
  workspaceId,
  storageKey: "sk-1",
  slug,
  designId: `d-${slug}`,
  title: slug,
  agentId: "agt_1",
  firstAt: changedAt,
  changedAt,
});

function follow(values = new Map<string, string>()) {
  let emit!: (event: CanvasEvent) => void;
  let homeChanges = 0;
  const client = {
    subscribe: (_contract: unknown, _input: unknown, onEvent: (event: CanvasEvent) => void) => {
      emit = onEvent;
      return Object.assign(() => {}, { ready: Promise.resolve() });
    },
  } as unknown as PluginClientContext;
  const activity = followDesignActivity(
    client,
    { read: (key) => values.get(key) ?? null, write: (key, value) => void values.set(key, value) },
    () => (homeChanges += 1),
  );
  return { activity, values, emit: (event: CanvasEvent) => emit(event), homeChanges: () => homeChanges };
}

describe("which designs still have to be brought to the user", () => {
  test("remembers what was shown per device, and a reconnect replaces the list instead of adding to it", () => {
    const { activity, emit, values, homeChanges } = follow();
    emit({ type: "recent", changes: [change("old", 10), change("elsewhere", 5, "wks_2")] });
    emit({ type: "changed", change: change("new", 20) });
    expect(activity.changesIn("wks_1").map(({ slug }) => slug)).toEqual(["new", "old"]);
    expect(activity.changesIn("wks_1")).toBe(activity.changesIn("wks_1"));

    activity.markShown(change("new", 20), 20);
    emit({ type: "changed", change: change("new", 30) });
    expect(activity.changesIn("wks_1").map(({ slug, changedAt }) => [slug, changedAt])).toEqual([["new", 30], ["old", 10]]);
    // Closing it stays final on this device, also after a restart of the app.
    expect(follow(values).activity.shownAt(change("new", 30))).toBe(20);
    expect(activity.shownAt(change("new", 30, "wks_2"))).toBeNull();

    // Another design that takes the name of a deleted one is new.
    expect(activity.shownAt({ ...change("new", 40), designId: "d-another" })).toBeNull();

    emit({ type: "recent", changes: [change("old", 10)] });
    expect(activity.changesIn("wks_1").map(({ slug }) => slug)).toEqual(["old"]);
    emit({ type: "home" });
    expect(homeChanges()).toBe(1);
  });
});

describe("showNewDesign", () => {
  function layoutWith(tabs: Array<{ id: string; pane: "main" | "explorer"; slug?: string; panelId?: string }>, active: string) {
    const state = {
      focusedPaneId: "main",
      focusedTabId: active,
      explorer: { visible: false },
      // A hidden Explorer is not among the panes, though its tabs are still listed.
      panes: [{ id: "main", kind: "main", tabIds: [], activeTabId: active }],
      tabs: tabs.map(({ id, pane, slug, panelId }) => ({
        id,
        paneId: pane,
        panelId: panelId ?? "paseo-design-canvas/design",
        params: slug ? { slug } : {},
      })),
    } as unknown as PluginWorkspaceLayoutState;
    const calls: string[] = [];
    const layout = {
      workspaceId: "wks_1",
      get: () => state,
      open: (target: { params?: { slug?: string } }, options: { placement: { type: string } }) => {
        calls.push(`open ${target.params?.slug} ${options.placement.type}`);
        return { tabId: "tab-new", paneId: "explorer" };
      },
      focus: (tabId: string) => calls.push(`focus ${tabId}`),
      move: () => ({ tabId: "tab-new", paneId: "explorer" }),
      explorer: { show: () => calls.push("show explorer") },
    } as unknown as PluginWorkspaceLayout;
    return { layout, calls };
  }
  const chat = { id: "chat", pane: "main" as const, panelId: "paseo/agent" };
  const design = { slug: "atlas", title: "Atlas" };

  test("opens beside the chat without touching the chat's pane", () => {
    const { layout, calls } = layoutWith([chat], "chat");
    showNewDesign(layout, design);
    expect(calls).toEqual(["open atlas explorer", "show explorer"]);
  });

  test("leaves a design the user already placed in the main area alone, and reveals one in the hidden Explorer", () => {
    const placed = layoutWith([chat, { id: "mine", pane: "main", slug: "atlas" }], "chat");
    showNewDesign(placed.layout, design);
    expect(placed.calls).toEqual([]);

    const hidden = layoutWith([chat, { id: "aside", pane: "explorer", slug: "atlas" }], "chat");
    showNewDesign(hidden.layout, design);
    expect(hidden.calls).toEqual(["focus aside", "show explorer"]);
  });

  test("fills a Design tab that was waiting, but not one that shows another design", () => {
    const waiting = layoutWith([chat, { id: "blank", pane: "explorer" }], "chat");
    showNewDesign(waiting.layout, design);
    expect(waiting.calls).toEqual(["focus blank", "show explorer"]);
    expect(takeTabHandoff("blank")).toEqual({ kind: "design", slug: "atlas" });

    // Already on screen in the main area: filled in place, so the chat's input keeps the focus.
    const visible = layoutWith([{ id: "blank", pane: "main" }], "blank");
    showNewDesign(visible.layout, design);
    expect(visible.calls).toEqual([]);
    expect(takeTabHandoff("blank")).toEqual({ kind: "design", slug: "atlas" });

    const busy = layoutWith([chat, { id: "blank", pane: "explorer" }], "chat");
    const release = registerMountedDesignTab("blank", designPanelIdentity({ slug: "other" }));
    showNewDesign(busy.layout, design);
    release();
    expect(busy.calls).toEqual(["open atlas explorer", "show explorer"]);
  });
});
