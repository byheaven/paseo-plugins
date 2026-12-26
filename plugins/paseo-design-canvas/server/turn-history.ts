import { stat } from "node:fs/promises";
import path from "node:path";
import { COMMENTS_FILE } from "../shared/design";
import type { DesignCanvasConfig } from "../shared/settings";
import { keepSnapshot, listKeptVersions } from "./history";
import { listProjectDesigns, useOf } from "./project-designs";
import * as store from "./store";
import { captureDesignSnapshot, currentContentDigest, type DesignSnapshot, SHARED_PREFIX } from "./sync-bundle";
import { resolveAgentStorage } from "./tools";
import { turnsAround, turnStartedAt } from "./working-agents";
import type { PaseoApi } from "./workspace";

/** When anything but the comments was last saved; sending a comment also marks it as sent. */
async function pagesSavedAt(storageRoot: string, slug: string, { files }: DesignSnapshot): Promise<number> {
  const pages = [...files.keys()].filter((name) => name !== COMMENTS_FILE && !name.startsWith(SHARED_PREFIX));
  const times = await Promise.all(pages.map(async (name) => (await stat(path.join(storageRoot, slug, name))).mtimeMs));
  return Math.max(0, ...times);
}

/**
 * Keeps the project's designs as they are when an agent's turn starts or ends. Agents write design files
 * directly, so only between turns is a design known to be whole. Keeping it when a turn ends means the next one
 * can start writing at once; keeping it when a turn starts adds what a person changed in between. An unchanged
 * design is kept only once.
 */
export async function keepBetweenTurns(
  paseo: PaseoApi,
  agent: { id: string; cwd: string; workspaceId: string | null },
  config: DesignCanvasConfig,
): Promise<void> {
  const others = turnsAround(agent);
  const startedAt = turnStartedAt(agent);
  const { storage, workspace } = await resolveAgentStorage(agent, paseo, config);
  const designs = await Promise.all(
    (await listProjectDesigns(storage, workspace, config)).map(async ({ storageRoot, slug }) => {
      const canvas = await store.readCanvasFileStrict(storageRoot).catch(() => null);
      return {
        storageRoot,
        slug,
        usedAt: agent.workspaceId ? useOf(canvas, agent.workspaceId, slug) : 0,
        // Another agent may be halfway through this one, and the version before its turn is already kept.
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
      const snapshot = await captureDesignSnapshot(storageRoot, slug);
      // An agent that is already writing left a half-done design; the version before it is from the last turn's end.
      if (startedAt !== null && (await pagesSavedAt(storageRoot, slug, snapshot)) >= startedAt) continue;
      await keepSnapshot(storageRoot, slug, snapshot);
    } catch (error) {
      console.warn(`[design-canvas] Could not keep the current version of "${slug}":`, error);
    }
  }
}
