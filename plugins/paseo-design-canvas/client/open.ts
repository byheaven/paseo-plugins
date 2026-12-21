import type { PluginClientContext, PluginHostNavigationActions } from "@getpaseo/plugin/client";
import {
  createDesignAgent,
  inspectDesignAgent,
  pullRemoteDesign,
  restoreDesignAgent,
} from "../shared/rpc";
import type { PanelPlacement } from "../shared/settings";
import { openCanvasInWorkspace, PANEL_ID } from "./layout-helper";

export { PANEL_ID };

type Navigation = PluginHostNavigationActions | undefined;

/** What a Design panel should show when it opens, or right away if it is already open. */
export type Handoff = { kind: "design"; slug: string; remoteOpened?: boolean } | { kind: "new"; known: string[] };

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
    agentId?: string | null;
    slug?: string | null;
    title?: string | null;
    remoteOpened?: boolean;
    placement?: PanelPlacement;
    compact?: boolean;
  },
): Promise<{ tabId: string; paneId: string | null }> {
  if (input.agentId) {
    navigation?.openAgent({ agentId: input.agentId });
  } else {
    navigation?.openWorkspace({ workspaceId: input.workspaceId });
  }
  if (input.compact) {
    await new Promise((resolve) => setTimeout(resolve, 180));
  }
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      const layout = client.workspaceLayout(input.workspaceId);
      const loc = openCanvasInWorkspace(layout, {
        agentId: input.agentId,
        slug: input.slug,
        title: input.title,
        placement: input.placement ?? "explorer",
      });
      if (input.slug) {
        handOffToTab(loc.tabId, { kind: "design", slug: input.slug, ...(input.remoteOpened ? { remoteOpened: true } : {}) });
      }
      return loc;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
}

export interface ArchivedSessionPromptInfo {
  workspaceId: string | null;
  storageKey: string | null;
  directory: string;
  slug: string;
  agentId: string;
  workspaceArchived: boolean;
  title: string;
  provider: string;
  model: string | null;
  archivedAt: string | null;
  canRestore: boolean;
  restoreReason: string | null;
}

export type OpenDesignResult =
  | { kind: "opened" }
  | { kind: "archived"; info: ArchivedSessionPromptInfo }
  | { kind: "orphaned"; storageKey: string; directory: string; slug: string };

/**
 * Opens a design from Design Home:
 * - Remote-only design: pulls that single design into a verified project workspace (pull-only,
 *   never pushing other local designs) and opens it directly.
 * - Active workspace (even if the originating birth session was archived or IPC failed): opens the
 *   workspace + Design Canvas directly without popping up an "Original session is archived" modal (4A/H7).
 * - Archived/orphaned workspace: returns `{ kind: "archived" | "orphaned" }` so Home offers clean
 *   workspace restore / new session / read-only preview options.
 */
export async function openDesignFromHome(input: {
  client: PluginClientContext;
  navigation: Navigation;
  source?: "local" | "remote";
  repositoryId?: string | null;
  designId?: string | null;
  remoteCommit?: string | null;
  remoteContentDigest?: string | null;
  preferredWorkspaceId?: string | null;
  workspaceId: string | null;
  storageKey: string | null;
  directory: string | null;
  slug: string;
  placement?: PanelPlacement;
  compact?: boolean;
}): Promise<OpenDesignResult> {
  const { client, navigation, workspaceId, storageKey, directory, slug, placement, compact } = input;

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
      workspaceId: input.preferredWorkspaceId ?? null,
    });
    await showWorkspaceCanvas(client, navigation, {
      workspaceId: pulled.workspaceId,
      agentId: null,
      slug: pulled.slug,
      remoteOpened: true,
      placement,
      compact,
    });
    return { kind: "opened" };
  }

  const target = workspaceId ? { workspaceId, slug } : { storageKey: storageKey!, slug };
  const inspected = await client.rpc(inspectDesignAgent, target);

  if (inspected.state === "active") {
    await showWorkspaceCanvas(client, navigation, {
      workspaceId: inspected.workspaceId,
      agentId: inspected.agentId,
      slug,
      placement,
      compact,
    });
    return { kind: "opened" };
  }

  // Active workspace with an archived birth session or transient agent-lookup error: open directly without modal!
  if (
    inspected.state === "archived" &&
    !inspected.workspaceArchived &&
    (inspected.workspaceState === "active" || Boolean(workspaceId))
  ) {
    const activeWsId = inspected.workspaceId ?? workspaceId;
    if (activeWsId) {
      await showWorkspaceCanvas(client, navigation, {
        workspaceId: activeWsId,
        agentId: null,
        slug,
        placement,
        compact,
      });
      return { kind: "opened" };
    }
  }

  if (inspected.state === "error") {
    const confirmedActiveWsId =
      inspected.workspaceState === "active" ? (inspected.workspaceId ?? workspaceId) : null;
    if (confirmedActiveWsId) {
      await showWorkspaceCanvas(client, navigation, {
        workspaceId: confirmedActiveWsId,
        agentId: null,
        slug,
        placement,
        compact,
      });
      return { kind: "opened" };
    }
    throw new Error(`Could not inspect original session (${inspected.message}). Please try again.`);
  }

  if (inspected.state === "archived") {
    return {
      kind: "archived",
      info: {
        workspaceId: inspected.workspaceId ?? workspaceId,
        storageKey,
        directory: directory ?? "",
        slug,
        agentId: inspected.agentId,
        workspaceArchived: inspected.workspaceArchived,
        title: inspected.title,
        provider: inspected.provider,
        model: inspected.model,
        archivedAt: inspected.archivedAt,
        canRestore: inspected.canRestore,
        restoreReason: inspected.restoreReason,
      },
    };
  }

  // state === "missing": open the active workspace directly (never spawning a blank session just to view).
  const activeWsId = inspected.workspaceId ?? (inspected.workspaceState === "active" ? workspaceId : null);
  if (activeWsId) {
    await showWorkspaceCanvas(client, navigation, {
      workspaceId: activeWsId,
      agentId: inspected.fallbackAgentId ?? null,
      slug,
      placement,
      compact,
    });
    return { kind: "opened" };
  }

  if (storageKey) {
    return { kind: "orphaned", storageKey, directory: directory ?? "", slug };
  }
  throw new Error("Design has neither an active workspace nor an external storage key");
}

/** Restores an archived session (and workspace if archived) and opens left chat + right canvas. */
export async function restoreAndOpenDesign(input: {
  client: PluginClientContext;
  navigation: Navigation;
  info: ArchivedSessionPromptInfo;
  placement?: PanelPlacement;
  compact?: boolean;
}): Promise<{ restoredInPlace: boolean }> {
  const { client, navigation, info, placement, compact } = input;
  const target = info.storageKey
    ? { storageKey: info.storageKey, slug: info.slug, agentId: info.agentId }
    : { workspaceId: info.workspaceId!, slug: info.slug, agentId: info.agentId };
  const restored = await client.rpc(restoreDesignAgent, target);
  await showWorkspaceCanvas(client, navigation, {
    workspaceId: restored.workspaceId,
    agentId: restored.agentId,
    slug: info.slug,
    placement,
    compact,
  });
  return { restoredInPlace: restored.restoredInPlace };
}

/** Creates a brand-new session for a historical/archived design and opens left chat + right canvas. */
export async function createSessionAndOpenDesign(input: {
  client: PluginClientContext;
  navigation: Navigation;
  workspaceId: string | null;
  storageKey: string | null;
  slug: string;
  placement?: PanelPlacement;
  compact?: boolean;
}): Promise<void> {
  const { client, navigation, workspaceId, storageKey, slug, placement, compact } = input;
  const target = workspaceId ? { workspaceId, slug } : { storageKey: storageKey!, slug };
  const created = await client.rpc(createDesignAgent, target);
  await showWorkspaceCanvas(client, navigation, {
    workspaceId: created.workspaceId,
    agentId: created.agentId,
    slug,
    placement,
    compact,
  });
}
