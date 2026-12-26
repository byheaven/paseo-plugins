/** A turn can end before the files it wrote are noticed. */
const JUST_ENDED_MS = 10_000;

/** Agents in a turn, or just out of one, with their workspace. */
const turns = new Map<string, { workspaceId: string; endedAt: number | null }>();

export function noteTurnStarted(agent: { id: string; workspaceId: string | null }): void {
  if (agent.workspaceId) turns.set(agent.id, { workspaceId: agent.workspaceId, endedAt: null });
}

export function noteTurnEnded(agent: { id: string }, now = Date.now()): void {
  const turn = turns.get(agent.id);
  if (turn) turn.endedAt = now;
  for (const [id, { endedAt }] of turns) if (endedAt !== null && now - endedAt > JUST_ENDED_MS) turns.delete(id);
}

export function hasWorkingAgent(workspaceId: string, now = Date.now()): boolean {
  return [...turns.values()].some(
    (turn) => turn.workspaceId === workspaceId && (turn.endedAt === null || now - turn.endedAt <= JUST_ENDED_MS),
  );
}
