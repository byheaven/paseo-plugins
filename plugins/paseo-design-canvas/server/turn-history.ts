import type { DesignCanvasConfig } from "../shared/settings";
import { keepSnapshot, listKeptVersions } from "./history";
import { listProjectDesigns, useOf } from "./project-designs";
import * as store from "./store";
import { captureDesignSnapshot, currentContentDigest } from "./sync-bundle";
import { resolveAgentStorage } from "./tools";
import { earlierTurns } from "./working-agents";
import type { PaseoApi } from "./workspace";

/**
 * Keeps the project's designs as they are when an agent starts a turn. Agents write design files directly, so
 * this is the last moment the earlier version is known to be whole. An unchanged design is kept only once.
 */
export async function keepBeforeTurn(
  paseo: PaseoApi,
  agent: { id: string; cwd: string; workspaceId: string | null },
  config: DesignCanvasConfig,
): Promise<void> {
  const others = earlierTurns(agent);
  const { storage, workspace } = await resolveAgentStorage(agent, paseo, config);
  const designs = await Promise.all(
    (await listProjectDesigns(storage, workspace, config)).map(async ({ storageRoot, slug }) => {
      const canvas = await store.readCanvasFileStrict(storageRoot).catch(() => null);
      return {
        storageRoot,
        slug,
        usedAt: agent.workspaceId ? useOf(canvas, agent.workspaceId, slug) : 0,
        // Another agent may be halfway through this one, and its turn already kept the version before.
        inProgress: others.some(({ workspaceId, startedAt }) => useOf(canvas, workspaceId, slug) >= startedAt),
      };
    }),
  );
  // The design this agent is most likely to change first goes first.
  designs.sort((a, b) => b.usedAt - a.usedAt);
  for (const { storageRoot, slug, inProgress } of designs) {
    if (inProgress) continue;
    try {
      const digest = await currentContentDigest(storageRoot, slug);
      if ((await listKeptVersions(storageRoot, slug)).some(({ digestPrefix }) => digest.startsWith(digestPrefix))) continue;
      await keepSnapshot(storageRoot, slug, await captureDesignSnapshot(storageRoot, slug));
    } catch (error) {
      console.warn(`[design-canvas] Could not keep the current version of "${slug}":`, error);
    }
  }
}
