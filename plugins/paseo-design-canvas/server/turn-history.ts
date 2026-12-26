import { stat } from "node:fs/promises";
import path from "node:path";
import { COMMENTS_FILE } from "../shared/design";
import type { DesignCanvasConfig } from "../shared/settings";
import { keepSnapshot } from "./history";
import { listProjectDesigns, useOf } from "./project-designs";
import * as store from "./store";
import { captureDesignSnapshot, type DesignSnapshot, SHARED_PREFIX } from "./sync-bundle";
import { resolveAgentStorage } from "./tools";
import { turnBoundary } from "./working-agents";
import type { PaseoApi } from "./workspace";

/** The files each design had when it was last kept, so an unchanged one is not read again. */
const lastKept = new Map<string, string>();

/** When anything but the comments was last saved; sending a comment also marks it as sent. */
async function pagesSavedAt(storageRoot: string, slug: string, { files }: DesignSnapshot): Promise<number> {
  const pages = [...files.keys()].filter((name) => name !== COMMENTS_FILE && !name.startsWith(SHARED_PREFIX));
  const times = await Promise.all(pages.map(async (name) => (await stat(path.join(storageRoot, slug, name))).mtimeMs));
  return Math.floor(Math.max(0, ...times));
}

/** Keeps a design as it was at `boundary`; one saved again since then can be half done. */
async function keepAt(boundary: number, storageRoot: string, slug: string): Promise<void> {
  const key = path.join(storageRoot, slug);
  const version = await store.designVersion(storageRoot, slug);
  if (lastKept.get(key) === version) return;
  await store.withDesignLock(storageRoot, slug, async () => {
    const snapshot = await captureDesignSnapshot(storageRoot, slug);
    if ((await pagesSavedAt(storageRoot, slug, snapshot)) > boundary) return;
    await keepSnapshot(storageRoot, slug, snapshot);
    lastKept.set(key, version);
  });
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
  readConfig: () => Promise<DesignCanvasConfig>,
): Promise<void> {
  // Read before anything else: the agent does not wait for this, and its next turn can start meanwhile.
  const { at, others } = turnBoundary(agent);
  const config = await readConfig();
  const { storage, workspace } = await resolveAgentStorage(agent, paseo, config);
  const designs = await Promise.all(
    (await listProjectDesigns(storage, workspace, config)).map(async ({ storageRoot, slug }) => {
      const canvas = await store.readCanvasFileStrict(storageRoot).catch(() => null);
      return {
        storageRoot,
        slug,
        usedAt: agent.workspaceId ? useOf(canvas, agent.workspaceId, slug) : 0,
        // Another agent may be halfway through this one, and the version before its turn is already kept.
        inProgress: others.some(
          ({ workspaceId, startedAt }) => (canvas?.workspaces?.[workspaceId]?.designs[slug]?.changedAt ?? 0) >= startedAt,
        ),
      };
    }),
  );
  // The design this agent is most likely to change first goes first.
  designs.sort((a, b) => b.usedAt - a.usedAt);
  for (const { storageRoot, slug, inProgress } of designs) {
    if (inProgress) continue;
    await keepAt(at, storageRoot, slug).catch((error: unknown) =>
      console.warn(`[design-canvas] Could not keep the current version of "${slug}":`, error),
    );
  }
}
