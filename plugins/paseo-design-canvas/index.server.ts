import type { PluginServerContext } from "@getpaseo/plugin/server";
import { ENABLED_LABEL } from "./shared/prompts";
import {
  DEFAULT_DESIGN_CANVAS_CONFIG,
  type DesignCanvasConfig,
  designCanvasSettings,
  parseDesignCanvasConfig,
} from "./shared/settings";
import { registerHandlers } from "./server/handlers";
import { resolveStorageLocation } from "./server/paths";
import { isInitialized } from "./server/store";
import { createDesignTools } from "./server/tools";

export default function contribute(server: PluginServerContext) {
  let config: DesignCanvasConfig = DEFAULT_DESIGN_CANVAS_CONFIG;
  const settings = server.registerSettings(designCanvasSettings);

  void settings
    .read()
    .then((state) => {
      if (state.status === "ready") config = parseDesignCanvasConfig(state.values);
    })
    .catch(() => {});

  const stopSettings = settings.subscribe((state) => {
    if (state.status === "ready") config = parseDesignCanvasConfig(state.values);
  });

  const getConfig = () => config;
  registerHandlers(server, { getConfig });

  const tools = createDesignTools({ getConfig });
  // Attach design_* tools selectively on interactive sessions whose workspace uses the canvas or carries the label.
  const stopHook = server.addHook("agent.open.before", async ({ request }) => {
    if (request.purpose !== "interactive") return;
    if (request.labels[ENABLED_LABEL] !== "true") {
      try {
        const storage = await resolveStorageLocation({
          workspaceRoot: request.cwd,
          workspaceId: request.workspaceId,
          config: getConfig(),
        });
        if (!(await isInitialized(storage.storageRoot))) return;
      } catch {
        return;
      }
    }
    return { ...request, tools: [...request.tools, ...tools] };
  });

  return () => {
    stopHook();
    stopSettings();
  };
}
