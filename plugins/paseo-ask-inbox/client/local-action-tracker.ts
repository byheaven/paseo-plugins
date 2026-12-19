const LOCAL_REPLY_TTL_MS = 30_000;
const LOCAL_PERMISSION_TTL_MS = 15_000;
const MAX_TRACKED_INTENTS = 64;

interface LocalReplyIntent {
  readonly serverId: string;
  readonly agentId: string;
  readonly text: string;
  readonly clientMessageId: string | null;
  readonly recordedAtMs: number;
}

interface LocalPermissionIntent {
  readonly serverId: string;
  readonly agentId: string;
  readonly requestId: string;
  readonly recordedAtMs: number;
}

export interface ObservedHumanReply {
  readonly text: string;
  readonly clientMessageId?: string | null;
  readonly messageId?: string | null;
}

interface LocalActionTrackerState {
  replyIntents: LocalReplyIntent[];
  permissionIntents: LocalPermissionIntent[];
}

const TRACKER_KEY = Symbol.for("paseo-ask-inbox.local-action-tracker.v1");

function getState(): LocalActionTrackerState {
  const g = globalThis as typeof globalThis & { [TRACKER_KEY]?: LocalActionTrackerState };
  g[TRACKER_KEY] ??= { replyIntents: [], permissionIntents: [] };
  return g[TRACKER_KEY];
}

function pruneIntents(state: LocalActionTrackerState, nowMs: number): void {
  state.replyIntents = state.replyIntents
    .filter((entry) => nowMs - entry.recordedAtMs <= LOCAL_REPLY_TTL_MS)
    .slice(-MAX_TRACKED_INTENTS);
  state.permissionIntents = state.permissionIntents
    .filter((entry) => nowMs - entry.recordedAtMs <= LOCAL_PERMISSION_TTL_MS)
    .slice(-MAX_TRACKED_INTENTS);
}

/**
 * Records a verified local message submission from this device (either via inline annotations
 * with an explicit `clientMessageId`, or via this pane's live composer submitting non-empty text).
 */
export function recordLocalReplyIntent(
  serverId: string,
  agentId: string,
  input: {
    readonly text?: string | null;
    readonly clientMessageId?: string | null;
    readonly nowMs?: number;
  },
): void {
  const text = (input.text ?? "").trim();
  const clientMessageId = input.clientMessageId?.trim() || null;
  if (!text && !clientMessageId) return;
  const nowMs = input.nowMs ?? Date.now();
  const state = getState();
  pruneIntents(state, nowMs);
  state.replyIntents.push({
    serverId,
    agentId,
    text,
    clientMessageId,
    recordedAtMs: nowMs,
  });
}

/**
 * Returns true only when an observed human reply matches a fresh local submission recorded on
 * this device. Cross-device replies fail to match and settle silently without forced navigation.
 */
export function matchesLocalReplyIntent(
  serverId: string,
  agentId: string,
  reply: ObservedHumanReply | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!reply) return false;
  const state = getState();
  pruneIntents(state, nowMs);

  const observedIds = [reply.clientMessageId, reply.messageId]
    .map((id) => id?.trim() || "")
    .filter(Boolean);
  const observedText = reply.text.trim();

  for (let i = state.replyIntents.length - 1; i >= 0; i -= 1) {
    const intent = state.replyIntents[i]!;
    if (intent.serverId !== serverId || intent.agentId !== agentId) continue;
    if (intent.clientMessageId && observedIds.includes(intent.clientMessageId)) {
      return true;
    }
    if (
      intent.text &&
      observedText &&
      (observedText === intent.text || observedText.endsWith(intent.text))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Records a verified local button press targeting a permission or native-question card action.
 * Casual scrolling or touching the conversation area never calls this helper.
 */
export function recordLocalPermissionIntent(
  serverId: string,
  agentId: string,
  requestId: string,
  nowMs = Date.now(),
): void {
  if (!requestId) return;
  const state = getState();
  pruneIntents(state, nowMs);
  state.permissionIntents.push({
    serverId,
    agentId,
    requestId,
    recordedAtMs: nowMs,
  });
}

export function matchesLocalPermissionIntent(
  serverId: string,
  agentId: string,
  requestId: string,
  nowMs = Date.now(),
): boolean {
  if (!requestId) return false;
  const state = getState();
  pruneIntents(state, nowMs);
  return state.permissionIntents.some(
    (intent) =>
      intent.serverId === serverId &&
      intent.agentId === agentId &&
      intent.requestId === requestId,
  );
}

export function resetLocalActionTrackerForTests(): void {
  const g = globalThis as typeof globalThis & { [TRACKER_KEY]?: LocalActionTrackerState };
  g[TRACKER_KEY] = { replyIntents: [], permissionIntents: [] };
}
