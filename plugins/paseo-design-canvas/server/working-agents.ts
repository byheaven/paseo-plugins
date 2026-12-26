import { projectRootOf } from "./paths";

/** A turn can end before the files it wrote are noticed. */
const JUST_ENDED_MS = 10_000;

interface Turn {
  workspaceId: string;
  directory: string;
  order: number;
  startedAt: number;
  endedAt: number | null;
}

let started = 0;

/** Agents in a turn, or just out of one. */
const turns = new Map<string, Turn>();

export function noteTurnStarted(agent: { id: string; workspaceId: string | null; cwd: string }, now = Date.now()): void {
  if (!agent.workspaceId) return;
  started += 1;
  turns.set(agent.id, { workspaceId: agent.workspaceId, directory: agent.cwd, order: started, startedAt: now, endedAt: null });
}

export function noteTurnEnded(agent: { id: string }, now = Date.now()): void {
  const turn = turns.get(agent.id);
  if (turn) turn.endedAt = now;
  for (const [id, { endedAt }] of turns) if (endedAt !== null && now - endedAt > JUST_ENDED_MS) turns.delete(id);
}

/** Where an agent is: its turn's start, or its end between turns, and the other turns that still go on. */
export function turnBoundary(agent: { id: string }): {
  at: number;
  /** When the turn that just ended had started; null in a turn, or when its start was missed. */
  endedTurnFrom: number | null;
  others: ReadonlyArray<{ workspaceId: string; startedAt: number }>;
} {
  const own = turns.get(agent.id);
  const inTurn = own?.endedAt === null;
  // One that began after this turn did not find a design any earlier than this turn does.
  const others = [...turns].flatMap(([id, turn]) =>
    id !== agent.id && turn.endedAt === null && !(inTurn && turn.order > own.order) ? [turn] : [],
  );
  return {
    at: own?.endedAt ?? own?.startedAt ?? Date.now(),
    endedTurnFrom: own && !inTurn ? own.startedAt : null,
    others,
  };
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
