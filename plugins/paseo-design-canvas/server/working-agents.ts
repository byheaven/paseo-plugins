import { projectRootOf } from "./paths";

/** A turn can end before the files it wrote are noticed. */
const JUST_ENDED_MS = 10_000;

/** Agents in a turn, or just out of one, in the order their turns started. */
const turns = new Map<string, { workspaceId: string; directory: string; startedAt: number; endedAt: number | null }>();

export function noteTurnStarted(agent: { id: string; workspaceId: string | null; cwd: string }, now = Date.now()): void {
  turns.delete(agent.id);
  if (agent.workspaceId) turns.set(agent.id, { workspaceId: agent.workspaceId, directory: agent.cwd, startedAt: now, endedAt: null });
}

export function noteTurnEnded(agent: { id: string }, now = Date.now()): void {
  const turn = turns.get(agent.id);
  if (turn) turn.endedAt = now;
  for (const [id, { endedAt }] of turns) if (endedAt !== null && now - endedAt > JUST_ENDED_MS) turns.delete(id);
}

/** When the turn an agent is in started, or null between turns. */
export function turnStartedAt(agent: { id: string }): number | null {
  const turn = turns.get(agent.id);
  return turn && turn.endedAt === null ? turn.startedAt : null;
}

/** Other agents' turns that still go on; those that began after this agent's current one do not count. */
export function turnsAround(agent: { id: string }): Array<{ workspaceId: string; startedAt: number }> {
  const others: Array<{ workspaceId: string; startedAt: number }> = [];
  for (const [id, { workspaceId, startedAt, endedAt }] of turns) {
    if (endedAt !== null) continue;
    if (id === agent.id) break;
    others.push({ workspaceId, startedAt });
  }
  return others;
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
