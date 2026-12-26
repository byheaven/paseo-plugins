import type {
  PluginClientContext,
  PluginHostNavigationActions,
  PluginWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { openDesignWorkspace, pullRemoteDesign } from "../shared/rpc";
import type { PanelPlacement } from "../shared/settings";
import { findOpenDesignTab, isInExplorer, isTabShown, openCanvasInWorkspace, PANEL_ID, showTab } from "./layout-helper";

export { PANEL_ID };

type Navigation = PluginHostNavigationActions | undefined;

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

/**
 * Navigates to the conversation on the left (when provided) and opens the Design Canvas on the
 * right sidebar (`explorer` by default) via Paseo v0.22.0 `workspaceLayout.open`.
 * On compact/mobile hosts, opening the workspace screen clears Explorer on navigation, so we yield
 * one tick after navigation before revealing Explorer so the canvas lands directly in front.
 */
export async function showWorkspaceCanvas(
  client: PluginClientContext,
  navigation: Navigation,
  input: {
    workspaceId: string;
    serverId?: string | null;
    agentId?: string | null;
    slug?: string | null;
    title?: string | null;
    placement?: PanelPlacement;
    compact?: boolean;
    isCancelled?: () => boolean;
  },
): Promise<{ tabId: string; paneId: string | null } | null> {
  if (input.isCancelled?.()) return null;
  const serverTarget = input.serverId && input.serverId !== "local" ? { serverId: input.serverId } : {};
  if (input.agentId) {
    navigation?.openAgent({ agentId: input.agentId, ...serverTarget });
  } else {
    navigation?.openWorkspace({ workspaceId: input.workspaceId, ...serverTarget });
  }
  if (input.compact) {
    await new Promise((resolve) => setTimeout(resolve, 180));
  }
  if (input.isCancelled?.()) return null;
  const deadline = Date.now() + 5000;
  for (;;) {
    if (input.isCancelled?.()) return null;
    try {
      const layout = client.workspaceLayout(input.workspaceId);
      const loc = openCanvasInWorkspace(layout, {
        agentId: input.agentId,
        slug: input.slug,
        title: input.title,
        placement: input.placement ?? "explorer",
      });
      if (input.slug) {
        handOffToTab(loc.tabId, { kind: "design", slug: input.slug });
      }
      return loc;
    } catch (error) {
      if (Date.now() > deadline || input.isCancelled?.()) throw error;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
}

/**
 * Opens a design next to a chat, wherever it lives:
 * - a design that only exists on GitHub is pulled into its project first;
 * - a design whose workspace is gone gets a new one, without asking.
 *
 * Resolves with the reason when the design opened but its new chat could not be started.
 */
export async function openDesignFromHome(input: {
  client: PluginClientContext;
  navigation: Navigation;
  serverId?: string | null;
  source?: "local" | "remote";
  repositoryId?: string | null;
  designId?: string | null;
  remoteCommit?: string | null;
  remoteContentDigest?: string | null;
  workspaceId: string | null;
  storageKey: string | null;
  slug: string;
  placement?: PanelPlacement;
  compact?: boolean;
  isCancelled?: () => boolean;
}): Promise<{ fresh: boolean; agentError: string | null; cancelled?: boolean }> {
  const { client, navigation, serverId, workspaceId, storageKey, slug, placement, compact, isCancelled } = input;

  if (isCancelled?.()) return { fresh: false, agentError: null, cancelled: true };
  if (serverId && serverId !== "local" && !navigation) {
    throw new Error("Navigation is unavailable on this Paseo client.");
  }

  if (input.source === "remote") {
    if (!input.repositoryId) {
      throw new Error("Remote design is missing repository identity.");
    }
    const pulled = await client.rpc(pullRemoteDesign, {
      repositoryId: input.repositoryId,
      slug,
      designId: input.designId ?? null,
      expectedCommit: input.remoteCommit ?? null,
      expectedContentDigest: input.remoteContentDigest ?? null,
    });
    if (isCancelled?.()) return { fresh: false, agentError: null, cancelled: true };
    await showWorkspaceCanvas(client, navigation, {
      workspaceId: pulled.workspaceId,
      serverId,
      agentId: pulled.agentId,
      slug: pulled.slug,
      placement,
      compact,
      isCancelled,
    });
    return { fresh: pulled.fresh ?? false, agentError: pulled.agentError ?? null };
  }

  // The storage key outlives the workspace, so it still finds a design archived a moment ago.
  if (!storageKey && !workspaceId) throw new Error("This design has neither a workspace nor a storage folder.");
  const opened = await client.rpc(openDesignWorkspace, {
    ...(storageKey ? { storageKey } : { workspaceId: workspaceId! }),
    slug,
  });
  if (isCancelled?.()) return { fresh: opened.fresh, agentError: opened.agentError, cancelled: true };
  await showWorkspaceCanvas(client, navigation, {
    workspaceId: opened.workspaceId,
    serverId,
    agentId: opened.agentId,
    slug,
    placement,
    compact,
    isCancelled,
  });
  return { fresh: opened.fresh, agentError: opened.agentError };
}
