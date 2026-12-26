import { settingsRpc } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { initCanvas } from "./shared/rpc";
import {
  DEFAULT_DESIGN_CANVAS_CONFIG,
  designCanvasSettings,
  type PanelPlacement,
  parseDesignCanvasConfig,
} from "./shared/settings";
import { designFooter } from "./client/chat-footer";
import { loadHomeFromCache, markHomeDirty } from "./client/cross-host-home-store";
import { followDesignActivity } from "./client/design-activity";
import { deviceStorage } from "./client/device-storage";
import { createHomeCache } from "./client/home-cache";
import { HOME_SCREEN_ID, homeScreen, HomeSidebarItem } from "./client/home";
import { connectDesignHostBridge } from "./client/host-bridge";
import { label } from "./client/i18n";
import { PLUGIN_ICON_SVG } from "./client/icons";
import {
  designPanelIdentity,
  getCachedPlacement,
  openCanvasInWorkspace,
  PANEL_ID,
  setCachedPlacement,
} from "./client/layout-helper";
import { DESIGN_SCREEN_ID, designScreen } from "./client/design-screen";
import { designPanel, designPanelParamsSchema } from "./client/panel";
import { contributeDesignPills } from "./client/pills";
import { DesignCanvasSettingsScreen, SETTINGS_SCREEN_ID } from "./client/settings";
import { startDesign } from "./client/start";

export default function contribute(client: PluginClientContext) {
  setCachedPlacement(DEFAULT_DESIGN_CANVAS_CONFIG.defaultPlacement);
  const settingsRead = settingsRpc(designCanvasSettings.id).read;

  const refreshPlacement = async (): Promise<PanelPlacement> => {
    try {
      const state = await client.rpc(settingsRead, {});
      if (state.status === "ready") {
        setCachedPlacement(parseDesignCanvasConfig(state.values).defaultPlacement);
      }
    } catch {
      // Fallback to default ("explorer") when settings haven't been initialized yet.
    }
    return getCachedPlacement();
  };
  void refreshPlacement();

  loadHomeFromCache(createHomeCache(deviceStorage));
  const hostBridge = connectDesignHostBridge(client);
  const activity = followDesignActivity(client, deviceStorage, () => {
    markHomeDirty();
    hostBridge.homeChanged();
  });

  const cleanups = [
    activity.stop,
    hostBridge.disconnect,
    contributeDesignPills(client, getCachedPlacement),
    client.addSettingsScreen({
      id: SETTINGS_SCREEN_ID,
      title: label("settingsTitle"),
      icon: { svg: PLUGIN_ICON_SVG },
      Component: DesignCanvasSettingsScreen,
    }),
    client.addScreen({
      id: HOME_SCREEN_ID,
      title: label("homeTitle"),
      Component: homeScreen(client, hostBridge),
    }),
    client.addScreen({
      id: DESIGN_SCREEN_ID,
      title: label("homeTitle"),
      Component: designScreen(client),
    }),
    client.addSidebarHeaderItem({
      id: HOME_SCREEN_ID,
      title: label("homeTitle"),
      Component: HomeSidebarItem,
    }),
    client.addWorkspacePanel({
      id: PANEL_ID,
      title: label("panelTitle"),
      icon: { svg: PLUGIN_ICON_SVG },
      locations: ["explorer", "workspace"],
      minWidth: 520,
      params: designPanelParamsSchema,
      identity: designPanelIdentity,
      Component: designPanel(client, activity),
    }),
    // Older apps have no place for it; designs then open from the Design pill as before.
    client.addChatFooterItem?.({ id: "new-design", Component: designFooter(client, hostBridge, activity) }) ?? (() => {}),
    // `/canvas <brief>` asks this agent for a design; a bare `/canvas` opens the canvas in the right sidebar.
    client.addSlashCommand({
      name: "canvas",
      description: label("slashDescription"),
      argumentHint: label("slashHint"),
      context: "agent",
      async onSubmit({ args, agent, workspace, paseo, rpc, workspaceLayout }) {
        const placement = await refreshPlacement();
        openCanvasInWorkspace(workspaceLayout, { agentId: agent.id, placement });
        const brief = args.trim();
        if (!brief) return;
        await startDesign({
          paseo,
          initCanvas: () => rpc(initCanvas, { workspaceId: workspace.id }),
          agentId: agent.id,
          brief,
        });
      },
    }),
    client.addCommandCenterItem({
      id: "open-canvas",
      title: label("openCanvas"),
      icon: { svg: PLUGIN_ICON_SVG },
      keywords: ["design", "canvas", "prototype", "mockup", "设计", "画布"],
      context: "agent",
      async onSelect({ agent, workspaceLayout }) {
        const placement = await refreshPlacement();
        openCanvasInWorkspace(workspaceLayout, { agentId: agent.id, placement });
      },
    }),
    client.addCommandCenterItem({
      id: "open-home",
      title: label("openHome"),
      icon: { svg: PLUGIN_ICON_SVG },
      keywords: ["design", "designs", "home", "设计", "首页"],
      context: "global",
      onSelect: ({ openScreen }) => openScreen({ screenId: HOME_SCREEN_ID }),
    }),
  ];
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
