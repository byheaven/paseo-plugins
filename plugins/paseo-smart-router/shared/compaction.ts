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

export function isCompactionUserMessage(item: CompactionUserItemLike | null | undefined): boolean {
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
