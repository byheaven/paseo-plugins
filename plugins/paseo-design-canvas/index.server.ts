import type { PluginServerContext } from "@getpaseo/plugin/server";
import { ENABLED_LABEL } from "./shared/prompts";
import {
  type DesignCanvasConfig,
  designCanvasSettings,
  FAIL_CLOSED_DESIGN_CANVAS_CONFIG,
  parseDesignCanvasConfig,
} from "./shared/settings";
import { watchDesigns } from "./server/events";
import { registerHandlers } from "./server/handlers";
import { LIVING_RECAPTURE_LABEL, LIVING_REFRESH_LABEL, recordRecaptureOpenCapability } from "./server/living-agent";
import { noteHelperTurnEnded } from "./server/open-workspace";
import { resolveStorageLocation } from "./server/paths";
import { workspaceIsActive } from "./server/project-designs";
import { wrapPluginServerForProjectless } from "./server/projectless-paseo";
import { createDesignTools, createRecaptureTools, createRefreshTools } from "./server/tools";
import { invalidateCanvasMembership } from "./server/store";
import { keepBetweenTurns } from "./server/turn-history";
import { closeClips } from "./server/video";
import { noteTurnEnded, noteTurnStarted } from "./server/working-agents";

const SETTINGS_READY_TIMEOUT_MS = 4_000;

export default function contribute(rawServer: PluginServerContext) {
  const { server, resolveOwnerPaseo, dispose: disposeProjectless } = wrapPluginServerForProjectless(rawServer, {
    pluginId: "paseo-design-canvas",
  });
  const servicePaseo = server.paseo ?? null;
  // Start strictly fail-closed until host settings load cleanly (prevents cold-start auto-push or catch-up).
  let config: DesignCanvasConfig = FAIL_CLOSED_DESIGN_CANVAS_CONFIG;
  let hasSubscribedUpdate = false;
  let settledInitialRead = false;
  let resolveInitialRead: (() => void) | null = null;
  const initialReadDone = new Promise<void>((resolve) => {
    resolveInitialRead = resolve;
  });

  const markReady = () => {
    invalidateCanvasMembership();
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
    if (stopWatching) watchCurrentRoot();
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

  registerHandlers(server, { getConfig, getReadyConfig, resolveOwnerPaseo });

  let watchedRoot: string | null = null;
  let stopWatching: (() => void) | null = null;
  const watchCurrentRoot = () => {
    if (watchedRoot === config.externalRoot) return;
    stopWatching?.();
    watchedRoot = config.externalRoot;
    stopWatching = watchDesigns(config);
  };
  void initialReadDone.then(watchCurrentRoot);

  const stopTurnHooks = [
    server.addHook("agent.turn.before", async ({ agent, turnId }, { paseo }) => {
      noteTurnStarted(agent);
      await keepBetweenTurns(servicePaseo ?? paseo, agent, turnId, getReadyConfig);
    }),
    server.addHook("agent.turn.after", async ({ agent, turnId }, { paseo }) => {
      noteTurnEnded(agent);
      // Workspace markers can be edited by a tool outside the watched external storage root.
      if (config.storageMode === "workspace" && agent.workspaceId) invalidateCanvasMembership(agent.workspaceId);
      try {
        await keepBetweenTurns(servicePaseo ?? paseo, agent, turnId, getReadyConfig);
      } finally {
        // This can remove the agent's folder, which says what project its designs belong to.
        await noteHelperTurnEnded(servicePaseo ?? paseo, agent);
      }
    }),
    // An agent closed in the middle of a turn may never report its end.
    server.addHook("agent.close.after", async ({ agent }) => noteTurnEnded(agent)),
  ];

  const tools = createDesignTools({ getConfig, getReadyConfig });
  const recaptureTools = createRecaptureTools({ getConfig, getReadyConfig });
  const refreshTools = createRefreshTools({ getConfig, getReadyConfig });
  // Attach design_* tools selectively on interactive sessions whose workspace uses the canvas or carries the label.
  // Background HTML refresh sessions get ONLY their least-privilege `design_commit_refresh` tool (with
  // `.candidate-ready.json` kept as fallback if tools are unsupported); standalone screenshot recapture sessions
  // get ONLY their least-privilege agent-bound tools (`design_read` + `design_commit_recapture`).
  const stopHook = server.addHook("agent.open.before", async ({ request }) => {
    if (request.purpose !== "interactive") return;
    if (request.background) {
      const disabled = new Set(request.capabilities?.disabledTools ?? []);
      if (request.labels[LIVING_REFRESH_LABEL] === "true") {
        if (request.capabilities?.tools === false) return;
        const allowed = refreshTools.filter((tool) => !disabled.has(tool.name));
        if (allowed.length === 0) return;
        return { ...request, tools: [...request.tools, ...allowed] };
      }
      if (request.labels[LIVING_RECAPTURE_LABEL] !== "true") return;
      if (request.capabilities?.tools === false || disabled.has("design_commit_recapture")) {
        const reason =
          request.capabilities?.tools === false
            ? `Provider "${request.provider}" does not support plugin tools required for screenshot recapture ("design_commit_recapture").`
            : `Tool "design_commit_recapture" is disabled by provider policy on "${request.provider}"; cannot run screenshot recapture.`;
        recordRecaptureOpenCapability(request.agentId, { canCommit: false, reason });
        throw new Error(reason);
      }
      recordRecaptureOpenCapability(request.agentId, { canCommit: true, reason: null });
      const allowed = recaptureTools.filter((tool) => !disabled.has(tool.name));
      if (allowed.length === 0) return;
      return { ...request, tools: [...request.tools, ...allowed] };
    }
    if (request.labels[ENABLED_LABEL] !== "true") {
      try {
        const storage = await resolveStorageLocation({
          workspaceRoot: request.cwd,
          workspaceId: request.workspaceId,
          config: getConfig(),
        });
        if (!(await workspaceIsActive(storage, request.workspaceId, getConfig()))) return;
      } catch {
        return;
      }
    }
    return { ...request, tools: [...request.tools, ...tools] };
  });

  return async () => {
    stopWatching?.();
    for (const stop of stopTurnHooks) stop();
    stopHook();
    stopSettings();
    await closeClips();
    await disposeProjectless();
  };
}
