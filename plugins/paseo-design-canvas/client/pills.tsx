import { useAgent, useTranslation, type PluginButtonRegistration, type PluginClientContext } from "@getpaseo/plugin/client";
import { ComposerPill } from "@getpaseo/plugin/client/ui";
import { useCallback, useSyncExternalStore } from "react";
import type { PanelPlacement } from "../shared/settings";
import { label, messages } from "./i18n";
import { PLUGIN_ICON_SVG } from "./icons";
import { openCanvasInWorkspace } from "./layout-helper";
import { createCanvasPresence } from "./presence";

export function contributeDesignPills(client: PluginClientContext): () => void {
  const presence = createCanvasPresence(client);
  const open = (workspaceId: string, agentId: string, placement: PanelPlacement) =>
    openCanvasInWorkspace(client.workspaceLayout(workspaceId), { agentId, placement });

  if (typeof client.addComposerPillItem === "function") {
    const remove = client.addComposerPillItem({
      id: "design",
      title: label("openCanvas"),
      Component: function DesignPill({ workspaceId, agentId }) {
        const { t } = useTranslation(messages);
        const eligible = useAgent(agentId, (agent) => !agent.background && agent.workspaceId === workspaceId);
        const watch = useCallback(
          (notify: () => void) => eligible ? presence.watch(workspaceId, notify) : () => {},
          [eligible, workspaceId],
        );
        const placement = useSyncExternalStore(watch, () => presence.get(workspaceId));
        if (!eligible || !placement) return null;
        return (
          <ComposerPill
            title={t("openCanvas")}
            icon={{ svg: PLUGIN_ICON_SVG }}
            label={t("panelTitle")}
            onPress={() => { open(workspaceId, agentId, placement); }}
          />
        );
      },
    });
    return () => {
      remove();
      presence.dispose();
    };
  }

  // Earlier apps expose only imperative buttons. Their agent snapshot becomes one host selection.
  const lifetime = new AbortController();
  const agents = new Map<string, { workspaceId: string; stop: () => void }>();
  function drop(id: string) {
    agents.get(id)?.stop();
    agents.delete(id);
  }
  function consider(agent: {
    id: string;
    workspaceId?: string | null;
    archivedAt?: string | null;
    internal?: boolean;
    background?: boolean;
  }) {
    const { id, workspaceId } = agent;
    if (!workspaceId || agent.archivedAt || agent.internal || agent.background) return drop(id);
    if (agents.get(id)?.workspaceId === workspaceId) return;
    drop(id);
    let pill: PluginButtonRegistration | undefined;
    const render = () => {
      if (!presence.get(workspaceId)) {
        pill?.remove();
        pill = undefined;
        return;
      }
      pill ??= client.addComposerPill({
        id: "design",
        workspaceId,
        agentId: id,
        button: {
          title: label("openCanvas"),
          icon: { svg: PLUGIN_ICON_SVG },
          label: label("panelTitle"),
          behavior: {
            kind: "action",
            onPress: () => {
              const placement = presence.get(workspaceId);
              if (placement) open(workspaceId, id, placement);
            },
          },
        },
      });
    };
    const stop = presence.watch(workspaceId, render);
    agents.set(id, { workspaceId, stop: () => { stop(); pill?.remove(); } });
    render();
  }
  void client.paseo.agents.list({ subscribe: {}, signal: lifetime.signal }).then(({ subscription }) => {
    if (lifetime.signal.aborted) return;
    subscription.subscribe({
      snapshot: ({ entries }) => {
        if (lifetime.signal.aborted) return;
        const ids = new Set(entries.map(({ agent }) => agent.id));
        for (const id of agents.keys()) if (!ids.has(id)) drop(id);
        for (const { agent } of entries) consider(agent);
      },
      update: (message) => {
        if (lifetime.signal.aborted || message.type !== "agent_update") return;
        const update = message.payload;
        if (update.kind === "upsert") consider(update.agent);
        else drop(update.agentId);
      },
    });
  }).catch((error) => {
    if (!lifetime.signal.aborted) console.error("[design-canvas] Watching agents for Design pills failed", error);
  });

  return () => {
    lifetime.abort();
    for (const id of agents.keys()) drop(id);
    presence.dispose();
  };
}
