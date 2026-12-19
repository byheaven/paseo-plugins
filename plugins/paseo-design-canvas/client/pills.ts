import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { usesCanvas } from "../shared/rpc";
import type { PanelPlacement } from "../shared/settings";
import { label } from "./i18n";
import { PLUGIN_ICON_SVG } from "./icons";
import { openCanvasInWorkspace } from "./layout-helper";

/** How long a "no canvas here" answer is trusted; an agent may set the workspace up meanwhile. */
const RECHECK_MS = 20_000;

/**
 * A Design pill in the composer of every agent whose workspace uses the canvas, opening the
 * workspace's Design Canvas in the configured placement (right sidebar by default).
 */
export function contributeDesignPills(
  client: PluginClientContext,
  getPlacement: () => PanelPlacement,
): () => void {
  const lifetime = new AbortController();
  const pills = new Map<string, PluginButtonRegistration>();
  const known = new Map<string, { uses: boolean; at: number; pending?: Promise<boolean> }>();

  function uses(workspaceId: string): Promise<boolean> {
    const entry = known.get(workspaceId);
    if (entry?.pending) return entry.pending;
    if (entry && (entry.uses || Date.now() - entry.at < RECHECK_MS)) return Promise.resolve(entry.uses);
    const pending = client
      .rpc(usesCanvas, { workspaceId })
      .then(({ initialized }) => initialized)
      .catch(() => false)
      .then((initialized) => {
        known.set(workspaceId, { uses: initialized, at: Date.now() });
        return initialized;
      });
    known.set(workspaceId, { uses: entry?.uses ?? false, at: entry?.at ?? 0, pending });
    return pending;
  }

  function drop(agentId: string): void {
    pills.get(agentId)?.remove();
    pills.delete(agentId);
  }

  async function consider(agent: {
    id: string;
    workspaceId?: string | null;
    archivedAt?: string | null;
    internal?: boolean;
    background?: boolean;
  }) {
    const workspaceId = agent.workspaceId;
    if (!workspaceId || agent.archivedAt || agent.internal || agent.background) return drop(agent.id);
    if (pills.has(agent.id)) return;
    if (!(await uses(workspaceId)) || lifetime.signal.aborted || pills.has(agent.id)) return;
    const agentId = agent.id;
    pills.set(
      agentId,
      client.addComposerPill({
        id: "design",
        workspaceId,
        agentId,
        button: {
          title: label("openCanvas"),
          icon: { svg: PLUGIN_ICON_SVG },
          label: label("panelTitle"),
          behavior: {
            kind: "action",
            onPress: () => {
              openCanvasInWorkspace(client.workspaceLayout(workspaceId), {
                agentId,
                placement: getPlacement(),
              });
            },
          },
        },
      }),
    );
  }

  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal })
    .then(({ subscription }) => {
      subscription.subscribe({
        snapshot: ({ entries }) => {
          const ids = new Set(entries.map(({ agent }) => agent.id));
          for (const id of [...pills.keys()]) if (!ids.has(id)) drop(id);
          for (const { agent } of entries) void consider(agent);
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "upsert") void consider(update.agent);
          else drop(update.agentId);
        },
      });
      return undefined;
    })
    .catch((error) => {
      if (!lifetime.signal.aborted) console.error("[design-canvas] Watching agents for Design pills failed", error);
    });

  return () => {
    lifetime.abort();
    for (const id of [...pills.keys()]) drop(id);
  };
}
