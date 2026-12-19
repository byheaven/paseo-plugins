import type { PluginServerContext } from "@getpaseo/plugin/server";
import { ENABLED_LABEL } from "./shared/prompts";
import {
  type DesignCanvasConfig,
  designCanvasSettings,
  FAIL_CLOSED_DESIGN_CANVAS_CONFIG,
  parseDesignCanvasConfig,
} from "./shared/settings";
import { registerHandlers } from "./server/handlers";
import { resolveStorageLocation } from "./server/paths";
import { isInitialized } from "./server/store";
import { createDesignTools } from "./server/tools";

const SETTINGS_READY_TIMEOUT_MS = 4_000;

export default function contribute(server: PluginServerContext) {
  // Start strictly fail-closed until host settings load cleanly (prevents cold-start auto-push or catch-up).
  let config: DesignCanvasConfig = FAIL_CLOSED_DESIGN_CANVAS_CONFIG;
  let hasSubscribedUpdate = false;
  let settledInitialRead = false;
  let resolveInitialRead: (() => void) | null = null;
  const initialReadDone = new Promise<void>((resolve) => {
    resolveInitialRead = resolve;
  });

  const markReady = () => {
    if (!settledInitialRead) {
      settledInitialRead = true;
      resolveInitialRead?.();
    }
  };

  const settings = server.registerSettings(designCanvasSettings);

  const stopSettings = settings.subscribe((state) => {
    hasSubscribedUpdate = true;
    config = state.status === "ready" ? parseDesignCanvasConfig(state.values) : FAIL_CLOSED_DESIGN_CANVAS_CONFIG;
    markReady();
  });

  void settings
    .read()
    .then((state) => {
      // Never let a late initial read overwrite a newer subscription state.
      if (!hasSubscribedUpdate) {
        config = state.status === "ready" ? parseDesignCanvasConfig(state.values) : FAIL_CLOSED_DESIGN_CANVAS_CONFIG;
      }
      markReady();
    })
    .catch(() => {
      if (!hasSubscribedUpdate) config = FAIL_CLOSED_DESIGN_CANVAS_CONFIG;
      markReady();
    });

  const getConfig = () => config;
  const getReadyConfig = async (): Promise<DesignCanvasConfig> => {
    if (!settledInitialRead) {
      await Promise.race([
        initialReadDone,
        new Promise<void>((resolve) => setTimeout(resolve, SETTINGS_READY_TIMEOUT_MS)),
      ]);
    }
    return config;
  };

  registerHandlers(server, { getConfig, getReadyConfig });

  const tools = createDesignTools({ getConfig, getReadyConfig });
  // Attach design_* tools selectively on interactive sessions whose workspace uses the canvas or carries the label.
  // Never attach on background sessions (prevents recursion during Living Design catch-up refreshes) and never block on network I/O.
  const stopHook = server.addHook("agent.open.before", async ({ request }) => {
    if (request.purpose !== "interactive" || request.background) return;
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
