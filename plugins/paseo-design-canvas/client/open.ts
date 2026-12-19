import type { PluginClientContext, PluginCommandCapabilities, PluginHostNavigationActions } from "@getpaseo/plugin/client";
import type { DesignKind } from "../shared/design";
import { ENABLED_LABEL, newDesignPrompt } from "../shared/prompts";
import {
  createDesignAgent,
  inspectDesignAgent,
  restoreDesignAgent,
} from "../shared/rpc";
import type { PanelPlacement } from "../shared/settings";
import { openCanvasInWorkspace, PANEL_ID } from "./layout-helper";

export { PANEL_ID };

type Paseo = PluginCommandCapabilities["paseo"];
type Navigation = PluginHostNavigationActions | undefined;

/** What a Design panel should show when it opens, or right away if it is already open. */
export type Handoff = { kind: "design"; slug: string } | { kind: "new"; known: string[] };

const pending = new Map<string, Handoff>();
const listeners = new Map<string, Set<(handoff: Handoff) => void>>();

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

/** New agents get the setup of the agent the user started last. */
async function defaultConfig(paseo: Paseo): Promise<{ provider: string; modeId?: string }> {
  const { entries } = await paseo.agents.list({
    sort: [{ key: "created_at", direction: "desc" }],
    page: { limit: 20 },
  });
  const agent = entries.map((entry) => entry.agent).find((candidate) => !candidate.internal && !candidate.background);
  if (!agent) return { provider: "claude" };
  return {
    provider: agent.model ? `${agent.provider}/${agent.model}` : agent.provider,
    ...(agent.currentModeId ? { modeId: agent.currentModeId } : {}),
  };
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Navigates to the conversation on the left (when provided) and opens the Design Canvas on the
 * right sidebar (`explorer` by default) via Paseo v0.22.0 `workspaceLayout.open`.
 */
export async function showWorkspaceCanvas(
  client: PluginClientContext,
  navigation: Navigation,
  input: {
    workspaceId: string;
    agentId?: string | null;
    slug?: string | null;
    placement?: PanelPlacement;
  },
): Promise<void> {
  if (input.agentId) {
    navigation?.openAgent({ agentId: input.agentId });
  } else {
    navigation?.openWorkspace({ workspaceId: input.workspaceId });
  }
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      const layout = client.workspaceLayout(input.workspaceId);
      openCanvasInWorkspace(layout, {
        agentId: input.agentId,
        slug: input.slug,
        placement: input.placement ?? "explorer",
      });
      return;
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
 * Opens a historical design from Design Home.
 * - If the originating agent is active: opens that agent on the left and the canvas on the right.
 * - If the originating agent is archived: returns `{ kind: "archived", info }` so Home asks Yu
 *   whether to restore the original session or start a new one.
 * - If the workspace is gone/orphaned with no archived agent: returns `{ kind: "orphaned" }`.
 */
export async function openDesignFromHome(input: {
  client: PluginClientContext;
  navigation: Navigation;
  workspaceId: string | null;
  storageKey: string | null;
  directory: string;
  slug: string;
  placement?: PanelPlacement;
}): Promise<OpenDesignResult> {
  const { client, navigation, workspaceId, storageKey, directory, slug, placement } = input;
  const target = workspaceId ? { workspaceId, slug } : { storageKey: storageKey!, slug };
  const inspected = await client.rpc(inspectDesignAgent, target);

  if (inspected.state === "active") {
    handOff(inspected.workspaceId, { kind: "design", slug });
    await showWorkspaceCanvas(client, navigation, {
      workspaceId: inspected.workspaceId,
      agentId: inspected.agentId,
      slug,
      placement,
    });
    return { kind: "opened" };
  }

  if (inspected.state === "archived") {
    return {
      kind: "archived",
      info: {
        workspaceId: inspected.workspaceId ?? workspaceId,
        storageKey,
        directory,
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

  if (inspected.state === "error") {
    throw new Error(`Could not inspect original session (${inspected.message}). Please try again.`);
  }

  // state === "missing"
  const activeWsId = inspected.workspaceId ?? workspaceId;
  if (activeWsId) {
    let agentId = inspected.fallbackAgentId;
    if (!agentId) {
      const created = await client.rpc(createDesignAgent, { workspaceId: activeWsId, slug });
      agentId = created.agentId;
    }
    handOff(activeWsId, { kind: "design", slug });
    await showWorkspaceCanvas(client, navigation, {
      workspaceId: activeWsId,
      agentId,
      slug,
      placement,
    });
    return { kind: "opened" };
  }

  if (storageKey) {
    return { kind: "orphaned", storageKey, directory, slug };
  }
  throw new Error("Design has neither an active workspace nor an external storage key");
}

/** Restores an archived session (and workspace if archived) and opens left chat + right canvas. */
export async function restoreAndOpenDesign(input: {
  client: PluginClientContext;
  navigation: Navigation;
  info: ArchivedSessionPromptInfo;
  placement?: PanelPlacement;
}): Promise<{ restoredInPlace: boolean }> {
  const { client, navigation, info, placement } = input;
  const target = info.storageKey
    ? { storageKey: info.storageKey, slug: info.slug, agentId: info.agentId }
    : { workspaceId: info.workspaceId!, slug: info.slug, agentId: info.agentId };
  const restored = await client.rpc(restoreDesignAgent, target);
  handOff(restored.workspaceId, { kind: "design", slug: info.slug });
  await showWorkspaceCanvas(client, navigation, {
    workspaceId: restored.workspaceId,
    agentId: restored.agentId,
    slug: info.slug,
    placement,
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
}): Promise<void> {
  const { client, navigation, workspaceId, storageKey, slug, placement } = input;
  const target = workspaceId ? { workspaceId, slug } : { storageKey: storageKey!, slug };
  const created = await client.rpc(createDesignAgent, target);
  handOff(created.workspaceId, { kind: "design", slug });
  await showWorkspaceCanvas(client, navigation, {
    workspaceId: created.workspaceId,
    agentId: created.agentId,
    slug,
    placement,
  });
}

/** Starts an agent on a new design in the workspace and shows its left chat and right canvas. */
export async function createDesign(input: {
  client: PluginClientContext;
  paseo: Paseo;
  navigation: Navigation;
  initCanvas: () => Promise<{ created: boolean; storagePath?: string }>;
  workspaceId: string;
  known: string[];
  kind: DesignKind;
  brief: string;
  placement?: PanelPlacement;
}): Promise<void> {
  const { client, paseo, workspaceId, placement } = input;
  const { storagePath } = await input.initCanvas();
  const agent = await paseo.workspaces.ref(workspaceId).agents.create({
    config: await defaultConfig(paseo),
    title: oneLine(input.brief, 60),
    labels: { [ENABLED_LABEL]: "true" },
    prompt: newDesignPrompt(input.brief, input.kind, storagePath),
  });
  handOff(workspaceId, { kind: "new", known: input.known });
  await showWorkspaceCanvas(client, input.navigation, {
    workspaceId,
    agentId: agent.id,
    placement,
  });
}
