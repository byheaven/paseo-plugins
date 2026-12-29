import { buildStructuredCardFingerprint } from "./drafts";
import { fingerprintString } from "./question-parser";
import type { InboxItem, InboxViewMode } from "./types";

export type InboxNavigationViewParam = "pending" | "projects" | "history" | "auto";

export function inboxNoticeParams(
  data: Readonly<Record<string, unknown>> | undefined,
): Record<string, string> {
  // Use the tap time so reopening the same notification also refreshes an already mounted screen.
  const params: Record<string, string> = { notice: "1", view: "pending", focusAt: String(Date.now()) };
  for (const key of ["serverId", "agentId", "fingerprint", "cardId"]) {
    const value = data?.[key];
    if (typeof value === "string" && value) params[key] = value;
  }
  return params;
}

export interface InboxNotice {
  readonly serverId: string;
  readonly agentId: string;
  readonly fingerprint: string;
  readonly cardId?: string;
}

export function resolveInboxNotice(
  params: Readonly<Record<string, string>>,
  screenHostId: string,
): InboxNotice | null {
  // Legacy declarative notices carry only agentId and sometimes cardId. Sidebar links have focusAt.
  const legacy = params.agentId && (params.cardId || (!params.focusAt && !params.fingerprint));
  if (params.notice !== "1" && !legacy) return null;
  const serverId = params.serverId || (params.fingerprint ? "" : screenHostId);
  const { agentId = "", cardId } = params;
  const fingerprint = params.fingerprint ||
    (cardId && agentId ? buildStructuredCardFingerprint(serverId, agentId, cardId) : "");
  return { serverId, agentId, cardId, fingerprint };
}

export function findInboxItem(
  items: readonly InboxItem[],
  { serverId, agentId, cardId, fingerprint }: Partial<InboxNotice>,
): InboxItem | undefined {
  if (!agentId && !fingerprint && !cardId) return;
  const hashed = fingerprint?.startsWith("hash:");
  if (fingerprint === "") return;
  if (hashed && (!serverId || !agentId)) return;
  const matches = items.filter((item) =>
    (!serverId || item.serverId === serverId) &&
    (!agentId || item.agentId === agentId) &&
    (!fingerprint || (hashed
      ? `hash:${fingerprintString(item.fingerprint)}` === fingerprint
      : item.fingerprint === fingerprint)) &&
    (!cardId || (item.kind === "structured-question" && item.cardId === cardId)),
  );
  return (!fingerprint && !cardId) || matches.length === 1 ? matches[0] : undefined;
}

interface SidebarLayout {
  readonly compact: boolean;
  readonly platform: string;
}

export function hasHoverPreview({ compact, platform }: SidebarLayout): boolean {
  return !compact && platform === "web";
}

/** Reports need a Mark read control. Without a hover preview, only the Inbox has one. */
export function opensInInbox(
  item: Pick<InboxItem, "kind">,
  layout: SidebarLayout,
  hostCanMutate: boolean,
): boolean {
  return !hostCanMutate || (item.kind === "report" && !hasHoverPreview(layout));
}

const ADVANCE_TAP_GUARD_MS = 600;

/** The next report puts its button under the same finger, so a double tap must not read both. */
export function isTapFromPreviousItem(shownAtMs: number, nowMs: number): boolean {
  return nowMs - shownAtMs < ADVANCE_TAP_GUARD_MS;
}

export function noticePresentation(item: InboxItem, items: readonly InboxItem[]): "request" | "chat" {
  // AgentChat can identify the conversation, but not an individual request within its native form.
  if (item.kind !== "permission" && item.kind !== "native-question") return "chat";
  const competing = items.some((candidate) =>
    candidate.serverId === item.serverId && candidate.agentId === item.agentId &&
    (candidate.kind === "permission" || candidate.kind === "native-question") &&
    candidate.requestId !== item.requestId,
  );
  return competing ? "request" : "chat";
}

export function resolveSidebarTargetView(params: {
  readonly isLoading: boolean;
  readonly pendingCount: number;
}): InboxViewMode {
  return !params.isLoading && params.pendingCount === 0 ? "history" : "pending";
}

export function resolveEntryParamViewMode(params: {
  readonly viewParam: unknown;
  readonly hasAgentTarget: boolean;
  readonly isLoading: boolean;
  readonly pendingCount: number;
}): { readonly settled: boolean; readonly viewMode: InboxViewMode | null } {
  if (params.hasAgentTarget) {
    return { settled: true, viewMode: "pending" };
  }
  if (params.viewParam === "history") {
    return { settled: true, viewMode: "history" };
  }
  if (params.viewParam === "projects") {
    return { settled: true, viewMode: "projects" };
  }
  if (params.viewParam === "pending") {
    return { settled: true, viewMode: "pending" };
  }
  if (params.viewParam === "auto") {
    if (params.isLoading) {
      return { settled: false, viewMode: null };
    }
    return {
      settled: true,
      viewMode: params.pendingCount === 0 ? "history" : "pending",
    };
  }
  return { settled: true, viewMode: null };
}
