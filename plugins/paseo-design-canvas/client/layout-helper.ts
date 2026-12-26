import type {
  PluginCommandCapabilities,
  PluginTabLocation,
  PluginTabPlacement,
  PluginWorkspaceLayout,
  PluginWorkspaceLayoutState,
} from "@getpaseo/plugin/client";
import type { WorkspaceAgentSummary } from "../shared/rpc";
import type { PanelPlacement } from "../shared/settings";

type Paseo = PluginCommandCapabilities["paseo"];

export const PANEL_ID = "design";

/** The one tab a design has in a workspace. Opened without a name, all share the default tab. */
export function designPanelIdentity(params: { slug?: string; storageKey?: string }): string {
  if (!params.slug) return "default";
  return `design:${params.storageKey ? `sk:${params.storageKey}` : "local"}:${params.slug}`;
}

export function isDesignPanelId(panelId: string | undefined): boolean {
  return panelId === PANEL_ID || Boolean(panelId && panelId.endsWith(`/${PANEL_ID}`));
}

/** What each open Design tab shows now, which can differ from what it was opened with. */
const shownInTab = new Map<string, string>();

export function registerMountedDesignTab(tabId: string, identity: string): () => void {
  shownInTab.set(tabId, identity);
  return () => {
    if (shownInTab.get(tabId) === identity) shownInTab.delete(tabId);
  };
}

function identityOfTab(tab: PluginWorkspaceLayoutState["tabs"][number]): string {
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  return (
    shownInTab.get(tab.id) ??
    designPanelIdentity({ slug: text(tab.params.slug), storageKey: text(tab.params.storageKey) })
  );
}

export function findOpenDesignTab(
  state: PluginWorkspaceLayoutState,
  design: { slug?: string; storageKey?: string },
): PluginTabLocation | null {
  const wanted = designPanelIdentity(design);
  const tab = state.tabs.find((open) => isDesignPanelId(open.panelId) && identityOfTab(open) === wanted);
  return tab ? { tabId: tab.id, paneId: tab.paneId } : null;
}

/** The Explorer keeps its tabs while it is hidden, but only then is it missing from the panes. */
export function isInExplorer(state: PluginWorkspaceLayoutState, { paneId }: PluginTabLocation): boolean {
  return paneId !== null && !state.panes.some((pane) => pane.id === paneId && pane.kind === "main");
}

/** Whether a tab is what its pane shows right now. */
export function isTabShown(state: PluginWorkspaceLayoutState, tabId: string): boolean {
  return state.focusedTabId === tabId || state.panes.some((pane) => pane.activeTabId === tabId);
}

export function showTab(layout: PluginWorkspaceLayout, tab: PluginTabLocation): void {
  layout.focus(tab.tabId);
  if (isInExplorer(layout.get(), tab)) layout.explorer.show();
}

/** Opens a design in a tab beside the current one, or goes to the tab that already shows it. */
export function openDesignInSiblingTab(
  layout: PluginWorkspaceLayout,
  input: { currentTabId: string; slug: string; title?: string | null },
): PluginTabLocation & { reused: boolean } {
  const state = layout.get();
  const existing = findOpenDesignTab(state, input);
  if (existing) {
    showTab(layout, existing);
    return { ...existing, reused: true };
  }
  const paneId = state.tabs.find((tab) => tab.id === input.currentTabId)?.paneId ?? null;
  const placement: PluginTabPlacement =
    paneId && !isInExplorer(state, { tabId: input.currentTabId, paneId }) ? { type: "pane", paneId } : { type: "explorer" };
  const location = layout.open(
    { panelId: PANEL_ID, params: { slug: input.slug, ...(input.title ? { title: input.title } : {}) } },
    { placement, intent: "reveal" },
  );
  if (placement.type === "explorer") layout.explorer.show();
  return { ...location, reused: false };
}

/**
 * React.forwardRef returns a component object (`$$typeof`), not a function. Check both shapes so
 * live Paseo hosts hosting `HtmlFrame` are recognized while older apps degrade gracefully.
 */
export function isRenderableComponent(value: unknown): boolean {
  return typeof value === "function" || (typeof value === "object" && value !== null && "$$typeof" in value);
}

let cachedPlacement: PanelPlacement = "explorer";

export function getCachedPlacement(): PanelPlacement {
  return cachedPlacement;
}

export function setCachedPlacement(next: PanelPlacement): void {
  cachedPlacement = next;
}

/**
 * Selects the active `paseo/agent` conversation tab in the left/main pane of a workspace layout,
 * preferring main panes other than the canvas's own pane (`canvasTabId`) so `beside` split layouts
 * track the conversation pane instead of the canvas pane.
 */
export function selectActiveMainAgentId(
  state: PluginWorkspaceLayoutState,
  fallbackAgentId?: string | null,
  canvasTabId?: string | null,
): string | null {
  const tabsById = new Map(state.tabs.map((tab) => [tab.id, tab]));
  const canvasTab = canvasTabId ? tabsById.get(canvasTabId) : undefined;
  const canvasMainPaneId = canvasTab?.paneId ?? null;

  const mainPanes = state.panes.filter((pane) => pane.kind === "main");
  const otherMainPanes = canvasMainPaneId ? mainPanes.filter((pane) => pane.id !== canvasMainPaneId) : mainPanes;
  const candidatePanes = otherMainPanes.length > 0 ? otherMainPanes : mainPanes;

  const ordered = [
    ...candidatePanes.filter((pane) => pane.id === state.focusedPaneId),
    ...candidatePanes.filter((pane) => pane.id !== state.focusedPaneId),
  ];

  for (const pane of ordered) {
    if (!pane.activeTabId) continue;
    const tab = tabsById.get(pane.activeTabId);
    if (tab?.panelId === "paseo/agent" && typeof tab.params.agentId === "string" && tab.params.agentId) {
      return tab.params.agentId;
    }
  }

  // Fallback to focusedTabId directly (e.g. compact/mobile layouts where paneId may be null).
  if (state.focusedTabId) {
    const focused = tabsById.get(state.focusedTabId);
    if (focused?.panelId === "paseo/agent" && typeof focused.params.agentId === "string" && focused.params.agentId) {
      return focused.params.agentId;
    }
  }

  return fallbackAgentId ?? null;
}

export interface OpenLeftAgentTabResult {
  openedInLeftPane: boolean;
  tabId: string | null;
  paneId: string | null;
  cleanup: () => void;
}

/**
 * Opens a newly created `paseo/agent` tab in the left/main conversation pane while keeping the
 * Design Canvas visible on the right (handling Paseo 0.22's automatic parentless-agent tab
 * insertion race via immediate lookup + `move` + bounded layout watcher).
 * On compact/mobile layouts (`compact: true`), leaves the canvas on screen so the user can review
 * and tap "Open chat" explicitly.
 */
export function openAgentTabInLeftPane(
  layout: PluginWorkspaceLayout,
  input: {
    agentId: string;
    canvasTabId?: string | null;
    compact?: boolean;
    watchTimeoutMs?: number;
  },
): OpenLeftAgentTabResult {
  const noop = () => {};
  if (input.compact) {
    return { openedInLeftPane: false, tabId: null, paneId: null, cleanup: noop };
  }

  const state = layout.get();
  const canvasTab = input.canvasTabId ? state.tabs.find((t) => t.id === input.canvasTabId) : undefined;
  const canvasInExplorer = Boolean(
    canvasTab?.paneId && state.panes.some((p) => p.id === canvasTab.paneId && p.kind === "explorer"),
  );
  const mainPanes = state.panes.filter((p) => p.kind === "main");
  const otherMainPanes = canvasTab?.paneId
    ? mainPanes.filter((p) => p.id !== canvasTab.paneId)
    : mainPanes;

  let targetPaneId: string | null = null;
  let placement: PluginTabPlacement;

  if (otherMainPanes.length > 0) {
    const preferred =
      otherMainPanes.find((p) => p.id === state.focusedPaneId) ?? otherMainPanes[0]!;
    targetPaneId = preferred.id;
    placement = { type: "pane", paneId: preferred.id };
  } else if (canvasTab?.paneId && mainPanes.length === 1 && mainPanes[0]!.id === canvasTab.paneId) {
    // Canvas occupies the sole main pane (`workspace` mode): split left so chat + canvas sit side by side.
    placement = { type: "split", paneId: canvasTab.paneId, side: "left", size: 0.5 };
  } else if (mainPanes.length > 0) {
    targetPaneId = mainPanes[0]!.id;
    placement = { type: "pane", paneId: targetPaneId };
  } else {
    placement = { type: "focused" };
  }

  const findAgentTab = (s: PluginWorkspaceLayoutState) =>
    s.tabs.find((t) => t.panelId === "paseo/agent" && t.params.agentId === input.agentId) ?? null;

  const anchorTab = (): PluginTabLocation | null => {
    const nowState = layout.get();
    const existing = findAgentTab(nowState);
    if (existing) {
      let loc: PluginTabLocation = { tabId: existing.id, paneId: existing.paneId };
      const needsMoveToPane = Boolean(targetPaneId && existing.paneId && existing.paneId !== targetPaneId);
      const needsSplitOut = Boolean(
        !targetPaneId && placement.type === "split" && existing.paneId && existing.paneId === canvasTab?.paneId,
      );
      if (needsMoveToPane || needsSplitOut) {
        try {
          loc = layout.move(existing.id, targetPaneId ? { type: "pane", paneId: targetPaneId } : placement);
          if (!targetPaneId && loc.paneId) targetPaneId = loc.paneId;
        } catch {
          // Keep current location if host refuses split/move (e.g. narrow window).
        }
      }
      layout.focus(loc.tabId);
      if (canvasInExplorer && !layout.get().explorer.visible) {
        try {
          layout.explorer.show();
        } catch {
          // Ignore explorer errors on compact transitions.
        }
      }
      return loc;
    }

    let loc: PluginTabLocation;
    try {
      loc = layout.open({ panelId: "paseo/agent", params: { agentId: input.agentId } }, { placement, intent: "reveal" });
    } catch {
      loc = layout.open({ panelId: "paseo/agent", params: { agentId: input.agentId } }, { placement: { type: "focused" }, intent: "reveal" });
    }

    if (targetPaneId && loc.paneId && loc.paneId !== targetPaneId) {
      try {
        loc = layout.move(loc.tabId, { type: "pane", paneId: targetPaneId });
      } catch {
        // Ignore if target pane closed concurrently.
      }
    } else if (!targetPaneId && loc.paneId && loc.paneId !== canvasTab?.paneId) {
      targetPaneId = loc.paneId;
    }
    layout.focus(loc.tabId);
    if (canvasInExplorer && !layout.get().explorer.visible) {
      try {
        layout.explorer.show();
      } catch {
        // Ignore explorer errors.
      }
    }
    return loc;
  };

  const initial = anchorTab();

  // Re-read layout state to verify the new agent tab actually landed in a distinct left/main pane (M2).
  const isPlacedInDistinctLeftPane = (curState: PluginWorkspaceLayoutState): { ok: boolean; tabId: string | null; paneId: string | null } => {
    const actual = findAgentTab(curState);
    if (!actual || !actual.paneId) return { ok: false, tabId: actual?.id ?? null, paneId: actual?.paneId ?? null };
    const pane = curState.panes.find((p) => p.id === actual.paneId);
    const inMainPane = pane?.kind === "main";
    const collidesWithCanvasPane = Boolean(!canvasInExplorer && canvasTab?.paneId && actual.paneId === canvasTab.paneId);
    return {
      ok: Boolean(inMainPane && !collidesWithCanvasPane),
      tabId: actual.id,
      paneId: actual.paneId,
    };
  };

  let verified = isPlacedInDistinctLeftPane(layout.get());
  if (!verified.ok && !canvasInExplorer && canvasTab?.id) {
    // Host refused split/move and placed the new tab over the canvas pane: keep canvas visible instead of obscuring it!
    try {
      layout.focus(canvasTab.id);
    } catch {
      // Ignore focus error if canvas tab closed.
    }
  }

  // Bounded watcher for Paseo's asynchronous auto-tab-insertion on parentless agent creation (H4).
  let settled = false;
  let unsub: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const cleanup = () => {
    if (settled) return;
    settled = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    unsub?.();
    unsub = null;
  };

  let correctedMisplacement = false;
  try {
    unsub = layout.subscribe(() => {
      if (settled) return;
      const cur = layout.get();
      const found = findAgentTab(cur);
      if (!found) return;
      const misplacedInWrongPane = Boolean(targetPaneId && found.paneId && found.paneId !== targetPaneId);
      const misplacedInCanvasPane = Boolean(
        !targetPaneId &&
          placement.type === "split" &&
          canvasTab?.paneId &&
          found.paneId === canvasTab.paneId,
      );
      if ((misplacedInWrongPane || misplacedInCanvasPane) && !correctedMisplacement) {
        correctedMisplacement = true;
        try {
          const moved = layout.move(found.id, targetPaneId ? { type: "pane", paneId: targetPaneId } : placement);
          if (!targetPaneId && moved.paneId && moved.paneId !== canvasTab?.paneId) targetPaneId = moved.paneId;
          const postMove = isPlacedInDistinctLeftPane(layout.get());
          if (postMove.ok) {
            layout.focus(moved.tabId);
          } else if (!canvasInExplorer && canvasTab?.id) {
            layout.focus(canvasTab.id);
          }
        } catch {
          if (!canvasInExplorer && canvasTab?.id) {
            try {
              layout.focus(canvasTab.id);
            } catch {
              // Ignore.
            }
          }
        }
      }
      if (canvasInExplorer && !cur.explorer.visible) {
        try {
          layout.explorer.show();
        } catch {
          // Ignore.
        }
      }
      if (correctedMisplacement) cleanup();
    });
    timer = setTimeout(cleanup, input.watchTimeoutMs ?? 1200);
  } catch {
    cleanup();
  }

  return {
    openedInLeftPane: verified.ok,
    tabId: verified.tabId ?? initial?.tabId ?? null,
    paneId: verified.paneId ?? initial?.paneId ?? null,
    cleanup,
  };
}

export function toTabPlacement(placement: PanelPlacement): PluginTabPlacement {
  if (placement === "explorer") return { type: "explorer" };
  if (placement === "beside") return { type: "beside" };
  return { type: "focused" };
}

function findDesignTabOfAgent(state: PluginWorkspaceLayoutState, agentId: string): PluginTabLocation | null {
  const tabs = state.tabs.filter((tab) => isDesignPanelId(tab.panelId));
  const unclaimed = tabs.filter((tab) => !tab.params.agentId);
  const tab = tabs.find((candidate) => candidate.params.agentId === agentId) ?? (unclaimed.length === 1 ? unclaimed[0] : null);
  return tab ? { tabId: tab.id, paneId: tab.paneId } : null;
}

/**
 * Opens the Design Canvas panel using Paseo v0.22.0 `workspaceLayout.open` (replacing deprecated
 * `openPanel`). Defaults to the right sidebar (`explorer`) while leaving the left chat pane focused.
 */
export function openCanvasInWorkspace(
  layout: PluginWorkspaceLayout,
  input?: {
    agentId?: string | null;
    slug?: string | null;
    title?: string | null;
    placement?: PanelPlacement;
  },
): PluginTabLocation {
  const placement = input?.placement ?? "explorer";
  const state = layout.get();
  // Asked for by its chat rather than by name: the design already open next to that chat is the one meant.
  const existing = input?.slug
    ? findOpenDesignTab(state, { slug: input.slug })
    : input?.agentId
      ? findDesignTabOfAgent(state, input.agentId)
      : null;
  if (existing) {
    showTab(layout, existing);
    return existing;
  }

  const params: Record<string, string | undefined> = {};
  if (input?.agentId) params.agentId = input.agentId;
  if (input?.slug) params.slug = input.slug;
  if (input?.title) params.title = input.title;

  const target = { panelId: PANEL_ID, ...(Object.keys(params).length ? { params } : {}) };
  const location = layout.open(target, {
    placement: toTabPlacement(placement),
    intent: "reveal",
  });

  if (placement === "explorer") {
    const afterState = layout.get();
    const explorerPane = afterState.panes.find((pane) => pane.kind === "explorer");
    // If an existing tab was reused inside a main pane, move it into the right explorer sidebar.
    if (location.paneId && (!explorerPane || location.paneId !== explorerPane.id)) {
      try {
        layout.move(location.tabId, { type: "explorer" });
      } catch {
        // On compact layouts without a desktop explorer split, keep the opened location.
      }
    }
    layout.explorer.show();
  }

  return location;
}

export function isUnsupportedQueueError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  const mentionsParam = /activeTurnBehavior|active_turn_behavior/i.test(msg);
  const isSchemaOrUnsupported =
    /unrecognized key|unknown (?:option|parameter|field|key)|unsupported|not supported|invalid (?:option|parameter|field|key)/i.test(
      msg,
    );
  return mentionsParam && isSchemaOrUnsupported;
}

/**
 * Sends a prompt to an agent using `{ activeTurnBehavior: "queue", messageId }` so active turns
 * are never interrupted and double-clicks/retries are deduplicated. Falls back to a bare send
 * ONLY when the host explicitly rejects `activeTurnBehavior` (never retries on timeouts).
 */
export async function sendQueuedToAgent(
  paseo: Paseo,
  agentId: string,
  text: string,
  messageId: string,
): Promise<void> {
  const handle = paseo.agents.ref(agentId);
  try {
    await handle.send(text, { activeTurnBehavior: "queue", messageId });
  } catch (error) {
    if (!isUnsupportedQueueError(error)) throw error;
    await handle.send(text, { messageId });
  }
}

export interface TargetResolution {
  agent: WorkspaceAgentSummary | null;
  mode: "pinned" | "auto" | "missing";
  stalePinned: boolean;
  staleLeft: boolean;
}

/**
 * Resolves the concrete agent that comments/tweaks will be sent to:
 * - If the user explicitly pinned an agent, require that exact agent to be alive (never drift).
 * - In auto mode, if a left-pane agent tab is active, require that exact agent to be alive (never
 *   silently jump to another agent if the left session disappeared/archived).
 * - Only when no left agent tab is active, fall back to fallbackAgentId or the sole live agent.
 */
export function resolveEffectiveTargetAgent(input: {
  pinnedAgentId: string | null;
  activeLeftAgentId: string | null;
  fallbackAgentId: string | null;
  liveAgents: readonly WorkspaceAgentSummary[];
  /** When true (desktop split mode), requires an active left chat or explicit binding; never falls back to a hidden agent. */
  strictLeftOnly?: boolean;
}): TargetResolution {
  const byId = new Map(input.liveAgents.map((agent) => [agent.id, agent]));
  if (input.pinnedAgentId) {
    const pinned = byId.get(input.pinnedAgentId);
    if (pinned) return { agent: pinned, mode: "pinned", stalePinned: false, staleLeft: false };
    return { agent: null, mode: "missing", stalePinned: true, staleLeft: false };
  }
  if (input.activeLeftAgentId) {
    const active = byId.get(input.activeLeftAgentId);
    if (active) return { agent: active, mode: "auto", stalePinned: false, staleLeft: false };
    return { agent: null, mode: "missing", stalePinned: false, staleLeft: true };
  }
  if (input.strictLeftOnly) {
    return { agent: null, mode: "missing", stalePinned: false, staleLeft: false };
  }
  const fallback = input.fallbackAgentId ? byId.get(input.fallbackAgentId) : undefined;
  if (fallback) return { agent: fallback, mode: "auto", stalePinned: false, staleLeft: false };
  return { agent: null, mode: "missing", stalePinned: false, staleLeft: false };
}
