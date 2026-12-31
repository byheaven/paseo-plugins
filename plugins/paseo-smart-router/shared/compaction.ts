// Shared by three plugins: edit common/shared/compaction.ts, then run `node scripts/sync-common.mjs`.
export const COMPACTION_MESSAGE_PREFIX = "paseo-idle-compact:";

const COMPACTION_COMMAND_PATTERN = /^\/compact(?:\s|$)/i;
const COMPACTION_TURN_ID_PATTERN = /(?:^|:)paseo-idle-compact:/;

export interface CompactionUserItemLike {
  readonly type?: string;
  readonly text?: unknown;
  readonly messageId?: string | null;
  readonly clientMessageId?: string | null;
}

export interface CompactionTimelineRowLike {
  readonly turnId?: string | null;
  readonly item?: CompactionUserItemLike | null;
}

export function isCompactionMessageId(messageId: unknown): boolean {
  return typeof messageId === "string" && messageId.startsWith(COMPACTION_MESSAGE_PREFIX);
}

export function isCompactionTurnId(turnId: unknown): boolean {
  return typeof turnId === "string" && COMPACTION_TURN_ID_PATTERN.test(turnId);
}

export function isCompactionCommandText(text: unknown): boolean {
  return typeof text === "string" && COMPACTION_COMMAND_PATTERN.test(text.trimStart());
}

export function isCompactionUserMessage(
  item: CompactionUserItemLike | null | undefined,
): boolean {
  if (!item || item.type !== "user_message") return false;
  return (
    isCompactionMessageId(item.clientMessageId) ||
    isCompactionMessageId(item.messageId) ||
    isCompactionCommandText(item.text)
  );
}

export function isCompactionTurn(
  entries: readonly CompactionTimelineRowLike[],
  turnId: string | null,
): boolean {
  if (turnId) {
    const turnUsers = entries.filter(
      (row) => row.turnId === turnId && row.item?.type === "user_message",
    );
    if (turnUsers.length > 0) {
      return turnUsers.every((row) => isCompactionUserMessage(row.item));
    }
    if (isCompactionTurnId(turnId)) return true;
  }

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const row = entries[i]!;
    if (row.item?.type !== "user_message") continue;
    if (turnId && row.turnId && row.turnId !== turnId) continue;
    return isCompactionUserMessage(row.item);
  }

  return false;
}

export function collectCompactionTurnIds(
  entries: readonly CompactionTimelineRowLike[],
): Set<string> {
  const compactionTurns = new Set<string>();
  const usersByTurn = new Map<string, CompactionUserItemLike[]>();
  const idTaggedTurns = new Set<string>();

  for (const row of entries) {
    const turnId = typeof row.turnId === "string" && row.turnId.trim() ? row.turnId : null;
    if (!turnId) continue;
    if (isCompactionTurnId(turnId)) {
      idTaggedTurns.add(turnId);
    }
    if (row.item?.type === "user_message") {
      const list = usersByTurn.get(turnId);
      if (list) list.push(row.item);
      else usersByTurn.set(turnId, [row.item]);
    }
  }

  for (const [turnId, users] of usersByTurn.entries()) {
    if (users.length > 0 && users.every((item) => isCompactionUserMessage(item))) {
      compactionTurns.add(turnId);
    }
  }

  for (const turnId of idTaggedTurns) {
    if (!usersByTurn.has(turnId)) {
      compactionTurns.add(turnId);
    }
  }

  return compactionTurns;
}
