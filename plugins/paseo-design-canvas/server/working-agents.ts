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

/** The turns that began before this agent's and still go on. */
export function earlierTurns(agent: { id: string }): Array<{ workspaceId: string; startedAt: number }> {
  const earlier: Array<{ workspaceId: string; startedAt: number }> = [];
  for (const [id, { workspaceId, startedAt, endedAt }] of turns) {
    if (id === agent.id) break;
    if (endedAt === null) earlier.push({ workspaceId, startedAt });
  }
  return earlier;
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
