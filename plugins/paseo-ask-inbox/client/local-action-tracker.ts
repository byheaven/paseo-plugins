const LOCAL_REPLY_TTL_MS = 30_000;
const LOCAL_PERMISSION_TTL_MS = 15_000;
export const NATIVE_TAP_INTENT_TTL_MS = 6_000;
const CRISP_TAP_MAX_DURATION_MS = 500;
const CRISP_TAP_MAX_DISTANCE_SQ = 100;
const MAX_TRACKED_INTENTS = 64;

export interface NativeTapStartPoint {
  readonly x: number;
  readonly y: number;
  readonly atMs: number;
  readonly multiTouch: boolean;
}

export interface NativeTapEndPoint {
  readonly x: number;
  readonly y: number;
  readonly atMs: number;
}

/**
 * Distinguishes a crisp single-finger tap (<= 10px drift, <= 500ms) from scrolling,
 * dragging, pinching, or long-pressing inside a native embedded AgentChat view.
 */
export function isCrispNativeTap(
  start: NativeTapStartPoint | null | undefined,
  end: NativeTapEndPoint | null | undefined,
): boolean {
  if (!start || !end || start.multiTouch) return false;
  const dt = end.atMs - start.atMs;
  if (dt < 0 || dt > CRISP_TAP_MAX_DURATION_MS) return false;
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  return dx * dx + dy * dy <= CRISP_TAP_MAX_DISTANCE_SQ;
}

interface LocalReplyIntent {
  readonly serverId: string;
  readonly agentId: string;
  readonly text: string;
  readonly clientMessageId: string | null;
  readonly anyText: boolean;
  readonly recordedAtMs: number;
  readonly expiresAtMs: number;
}

interface LocalPermissionIntent {
  readonly serverId: string;
  readonly agentId: string;
  readonly requestId: string;
  readonly recordedAtMs: number;
  readonly expiresAtMs: number;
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
    .filter((entry) => nowMs <= (entry.expiresAtMs ?? entry.recordedAtMs + LOCAL_REPLY_TTL_MS))
    .slice(-MAX_TRACKED_INTENTS);
  state.permissionIntents = state.permissionIntents
    .filter((entry) => nowMs <= (entry.expiresAtMs ?? entry.recordedAtMs + LOCAL_PERMISSION_TTL_MS))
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
    readonly ttlMs?: number;
  },
): void {
  const text = (input.text ?? "").trim();
  const clientMessageId = input.clientMessageId?.trim() || null;
  if (!text && !clientMessageId) return;
  const nowMs = input.nowMs ?? Date.now();
  const ttlMs = input.ttlMs ?? LOCAL_REPLY_TTL_MS;
  const state = getState();
  pruneIntents(state, nowMs);
  state.replyIntents.push({
    serverId,
    agentId,
    text,
    clientMessageId,
    anyText: false,
    recordedAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
  });
}

/**
 * Tight-window fallback strictly for native mobile (`Platform.OS !== "web"`), covering fast sends
 * that clear before Paseo's debounced draft store snapshots the typed text.
 */
export function recordLocalNativeReplyTapIntent(
  serverId: string,
  agentId: string,
  nowMs = Date.now(),
  ttlMs = NATIVE_TAP_INTENT_TTL_MS,
): void {
  if (!serverId || !agentId) return;
  const state = getState();
  pruneIntents(state, nowMs);
  state.replyIntents.push({
    serverId,
    agentId,
    text: "",
    clientMessageId: null,
    anyText: true,
    recordedAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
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
    if (intent.anyText && observedText.length > 0) {
      return true;
    }
    if (
      intent.text &&
      observedText &&
      (observedText === intent.text ||
        observedText.endsWith(intent.text) ||
        (intent.text.length >= 2 && observedText.startsWith(intent.text)))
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
  ttlMs = LOCAL_PERMISSION_TTL_MS,
): void {
  if (!requestId) return;
  const state = getState();
  pruneIntents(state, nowMs);
  state.permissionIntents.push({
    serverId,
    agentId,
    requestId,
    recordedAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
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
