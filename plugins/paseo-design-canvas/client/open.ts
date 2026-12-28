import type { PluginClientContext, PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { pullRemoteDesign } from "../shared/rpc";
import { findOpenDesignTab, isInExplorer, isTabShown, openCanvasInWorkspace, PANEL_ID, showTab } from "./layout-helper";

export { PANEL_ID };

export const DESIGN_SCREEN_ID = "design";

/** What a Design panel should show when it opens, or right away if it is already open. */
export type Handoff = { kind: "design"; slug: string } | { kind: "new"; known: string[] };

const pending = new Map<string, Handoff>();
const listeners = new Map<string, Set<(handoff: Handoff) => void>>();
const pendingByTab = new Map<string, Handoff>();
const tabListeners = new Map<string, Set<(handoff: Handoff) => void>>();

/** Passes a design to a specific Design panel tab by tabId without clobbering sibling design tabs. */
export function handOffToTab(tabId: string, handoff: Handoff): void {
  const open = tabListeners.get(tabId);
  if (open?.size) {
    for (const listener of open) listener(handoff);
    return;
  }
  pendingByTab.set(tabId, handoff);
}

export function takeTabHandoff(tabId: string): Handoff | undefined {
  const handoff = pendingByTab.get(tabId);
  pendingByTab.delete(tabId);
  return handoff;
}

export function listenTabHandoff(tabId: string, listener: (handoff: Handoff) => void): () => void {
  const set = tabListeners.get(tabId) ?? new Set();
  set.add(listener);
  tabListeners.set(tabId, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) tabListeners.delete(tabId);
  };
}

/** Passes a design to the workspace's Design panel: to the open one, else to the next one that mounts. */
export function handOff(workspaceId: string, handoff: Handoff): void {
  const open = listeners.get(workspaceId);
  if (open?.size) {
    for (const listener of open) listener(handoff);
    return;
  }
  pending.set(workspaceId, handoff);
}

export function takeHandoff(workspaceId: string): Handoff | undefined {
  const handoff = pending.get(workspaceId);
  pending.delete(workspaceId);
  return handoff;
}

export function listenHandoff(workspaceId: string, listener: (handoff: Handoff) => void): () => void {
  const set = listeners.get(workspaceId) ?? new Set();
  set.add(listener);
  listeners.set(workspaceId, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(workspaceId);
  };
}

/** Shows a design an agent just made beside its chat, unless the user already has it open somewhere. */
export function showNewDesign(layout: PluginWorkspaceLayout, design: { slug: string; title: string }): void {
  const state = layout.get();
  const open = findOpenDesignTab(state, { slug: design.slug });
  if (open) {
    if (isInExplorer(state, open)) showTab(layout, open);
    return;
  }
  // A Design tab that was opened to wait for this design takes it, rather than staying empty beside it.
  const waiting = findOpenDesignTab(state, {});
  if (waiting && (isInExplorer(state, waiting) || isTabShown(state, waiting.tabId))) {
    // In a main pane it is already on screen, and going to it would take the focus from the chat.
    if (isInExplorer(state, waiting)) showTab(layout, waiting);
    handOffToTab(waiting.tabId, { kind: "design", slug: design.slug });
    return;
  }
  openCanvasInWorkspace(layout, { ...design, placement: "explorer" });
}

/** Opens a design on a page of its own, without its chat. One that only exists on GitHub is downloaded first. */
export async function openDesignFromHome(input: {
  client: PluginClientContext;
  serverId: string;
  source?: "local" | "remote";
  repositoryId?: string | null;
  designId?: string | null;
  remoteCommit?: string | null;
  remoteContentDigest?: string | null;
  workspaceId: string | null;
  storageKey: string | null;
  slug: string;
  isCancelled?: () => boolean;
}): Promise<{ cancelled?: boolean }> {
  const { client, serverId, workspaceId, isCancelled } = input;
  let { slug, storageKey } = input;
  if (input.source === "remote") {
    if (!input.repositoryId) throw new Error("Remote design is missing repository identity.");
    ({ slug, storageKey } = await client.rpc(pullRemoteDesign, {
      repositoryId: input.repositoryId,
      slug,
      designId: input.designId ?? null,
      expectedCommit: input.remoteCommit ?? null,
      expectedContentDigest: input.remoteContentDigest ?? null,
    }));
  }
  if (isCancelled?.()) return { cancelled: true };
  // Designs kept inside a repository have no folder of their own, only their workspace.
  const place: Record<string, string> | null = storageKey ? { storageKey } : workspaceId ? { workspaceId } : null;
  if (!place) throw new Error("This design has neither a workspace nor a storage folder.");
  client.openScreen({ screenId: DESIGN_SCREEN_ID, params: { ...place, slug, serverId } });
  return {};
}
