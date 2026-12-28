import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { SubscriptionEvent } from "@getpaseo/plugin";
import type { canvasPresence } from "../shared/events";
import type { DesignCanvasConfig } from "../shared/settings";
import { listExternalStorageEntries, PathError, resolveStorageLocation } from "./paths";
import { workspaceIsActive } from "./project-designs";
import { CorruptCanvasFileError, onCanvasMembershipChange } from "./store";
import { listWorkspaces, type PaseoApi, workspaceInfo } from "./workspace";

async function activeWorkspaces(paseo: PaseoApi, ids: string[], config: DesignCanvasConfig) {
  // A lone composer needs no directory. Split panes and older clients share one snapshot.
  const wanted = new Set(ids);
  const [workspaces, entries] = await Promise.all([
    ids.length === 1 ? workspaceInfo(paseo, ids[0]!).then((ws) => [ws]) : listWorkspaces(paseo, { requireComplete: true }),
    listExternalStorageEntries(config),
  ]);
  const selected = workspaces.filter((ws) => wanted.has(ws.id));
  const active: string[] = [];
  // File-system work only. Bound simultaneous reads even for legacy full-host selections.
  for (let start = 0; start < selected.length; start += 8) {
    const batch = await Promise.all(selected.slice(start, start + 8).map(async (workspace) => {
      try {
        const storage = await resolveStorageLocation({
          workspaceRoot: workspace.directory,
          projectRootPath: workspace.projectRootPath,
          workspaceId: workspace.id,
          config,
          externalEntries: entries,
        });
        return await workspaceIsActive(storage, workspace.id, config, entries) ? workspace.id : null;
      } catch (error) {
        // Invalid markers affect just their own button. Retry transient I/O without committing false negatives.
        if (!(error instanceof PathError || error instanceof CorruptCanvasFileError)) throw error;
      }
    }));
    for (const id of batch) if (id) active.push(id);
  }
  return active;
}

export function watchCanvasPresence(
  workspaceIds: string[],
  { paseo, signal, push }: PluginSubscriptionContext<SubscriptionEvent<typeof canvasPresence>>,
  getConfig: () => Promise<DesignCanvasConfig>,
) {
  let dirty = false;
  let running = false;
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryMs = 1000;
  const refresh = async () => {
    dirty = true;
    if (running || stopped || signal.aborted) return;
    clearTimeout(retry);
    running = true;
    try {
      while (dirty && !stopped && !signal.aborted) {
        dirty = false;
        const config = await getConfig();
        const active = await activeWorkspaces(paseo, workspaceIds, config);
        if (!dirty && !stopped && !signal.aborted) await push({ active, placement: config.defaultPlacement });
        retryMs = 1000;
      }
    } catch {
      if (!stopped && !signal.aborted) {
        retry = setTimeout(refresh, retryMs);
        retryMs = Math.min(30000, retryMs * 2);
      }
    } finally {
      running = false;
    }
  };
  const stop = onCanvasMembershipChange((workspaceId) => {
    if (!workspaceId || workspaceIds.includes(workspaceId)) void refresh();
  });
  void refresh();
  return () => {
    stopped = true;
    stop();
    clearTimeout(retry);
  };
}
