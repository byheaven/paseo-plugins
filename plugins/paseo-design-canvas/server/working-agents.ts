import { projectRootOf } from "./paths";

/** A turn can end before the files it wrote are noticed. */
const JUST_ENDED_MS = 10_000;

/** Agents in a turn, or just out of one. */
const turns = new Map<string, { workspaceId: string; directory: string; endedAt: number | null }>();

export function noteTurnStarted(agent: { id: string; workspaceId: string | null; cwd: string }): void {
  if (agent.workspaceId) turns.set(agent.id, { workspaceId: agent.workspaceId, directory: agent.cwd, endedAt: null });
}

export function noteTurnEnded(agent: { id: string }, now = Date.now()): void {
  const turn = turns.get(agent.id);
  if (turn) turn.endedAt = now;
  for (const [id, { endedAt }] of turns) if (endedAt !== null && now - endedAt > JUST_ENDED_MS) turns.delete(id);
}

/** The workspaces of the project `directory` is in whose agents are working right now. */
export async function workingWorkspaces(directory: string, now = Date.now()): Promise<Set<string>> {
  const project = await projectRootOf(directory);
  const working = new Set<string>();
  for (const { workspaceId, directory: cwd, endedAt } of turns.values()) {
    if (endedAt !== null && now - endedAt > JUST_ENDED_MS) continue;
    if ((await projectRootOf(cwd)) === project) working.add(workspaceId);
  }
  return working;
}
