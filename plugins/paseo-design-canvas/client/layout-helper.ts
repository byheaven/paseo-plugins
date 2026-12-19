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
 * falling back to another main pane's active agent tab and then `fallbackAgentId`.
 */
export function selectActiveMainAgentId(
  state: PluginWorkspaceLayoutState,
  fallbackAgentId?: string | null,
): string | null {
  const tabsById = new Map(state.tabs.map((tab) => [tab.id, tab]));
  const mainPanes = state.panes.filter((pane) => pane.kind === "main");
  const ordered = [
    ...mainPanes.filter((pane) => pane.id === state.focusedPaneId),
    ...mainPanes.filter((pane) => pane.id !== state.focusedPaneId),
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

export function toTabPlacement(placement: PanelPlacement): PluginTabPlacement {
  if (placement === "explorer") return { type: "explorer" };
  if (placement === "beside") return { type: "beside" };
  return { type: "focused" };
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
    placement?: PanelPlacement;
  },
): PluginTabLocation {
  const placement = input?.placement ?? "explorer";
  const params: Record<string, string | undefined> = {};
  if (input?.agentId) params.agentId = input.agentId;
  if (input?.slug) params.slug = input.slug;

  const target = { panelId: PANEL_ID, ...(Object.keys(params).length ? { params } : {}) };
  const location = layout.open(target, {
    placement: toTabPlacement(placement),
    intent: "reveal",
  });

  if (placement === "explorer") {
    const state = layout.get();
    const explorerPane = state.panes.find((pane) => pane.kind === "explorer");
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
  const fallback = input.fallbackAgentId ? byId.get(input.fallbackAgentId) : undefined;
  if (fallback) return { agent: fallback, mode: "auto", stalePinned: false, staleLeft: false };
  if (input.liveAgents.length === 1) {
    return { agent: input.liveAgents[0]!, mode: "auto", stalePinned: false, staleLeft: false };
  }
  return { agent: null, mode: "missing", stalePinned: false, staleLeft: false };
}
