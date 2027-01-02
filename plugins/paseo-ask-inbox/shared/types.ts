import type { ParentAgentLink } from "./project-classifier";
import type { AskCardData } from "./ask-card";
import type { BotSource } from "./bot-identity";
import type { DecisionFeedbackValue, QuestionFeedbackMap } from "./decision-feedback";
import type { FailureKind } from "./rate-limit";
import type { ErrorRetrySummary } from "./recovery-contract";
import type { GoalConfirmCard } from "./goal-confirm";
import type { PendingSecretRequest } from "./secret-request";
import type { AskCardSpinOffDispatch, AskCardSpinOffTopic } from "./spin-off";

export type MetadataJsonValue =
  | string
  | number
  | boolean
  | null
  | MetadataJsonValue[]
  | { [key: string]: MetadataJsonValue };

export const ASK_INBOX_SCREEN_ID = "ask-inbox";

export const READ_AT_METADATA_KEY = "ask-inbox.readAt";

export const HISTORY_METADATA_KEY = "ask-inbox.history";

export const SCHEDULE_ID_LABEL_KEY = "paseo.schedule-id";


export const ACTIVE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export const HISTORY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export const HISTORY_MAX_ITEMS = 300;

export type InboxViewMode = "pending" | "projects" | "history";

export type HistoryGroupMode = "time" | "project" | "host";

export type HistoryTypeFilter =
  | "all"
  | "questions"
  | "approvals"
  | "reports"
  | "errors"
  | "dismissed";

export interface HistoryQuestionAnswer {
  letters: string[];
  customText: string;
  skipped?: boolean;
}

export interface LinkedFileRef {
  rawUrl: string;
  path: string;
  label: string;
  lineStart?: number;
  lineEnd?: number;
}

export type InboxHistoryAction =
  | "answered"
  | "dismissed"
  | "annotated"
  | "read"
  | "approved"
  | "denied"
  | "retried"
  | "delegated"
  | "acknowledged";

export interface InboxHistoryMetadataRecord {
  kind: PersistedInboxItemKind;
  failureKind?: FailureKind;
  action: InboxHistoryAction;
  handledAt: string;
  replyAtIso?: string;
  title: string;
  projectKey: string;
  projectLabel: string;
  summary: string;
  responsePreview?: string;
  responseText?: string;
  contextText?: string;
  askedPromptText?: string;
  questions?: ParsedQuestion[];
  answers?: Record<string, HistoryQuestionAnswer>;
  cardId?: string;
  openedAt?: string;
  decisionFeedback?: DecisionFeedbackValue | null;
  decisionFeedbackVersion?: number;
  questionFeedback?: QuestionFeedbackMap;
  spinOffTopic?: AskCardSpinOffTopic;
  spinOffDispatch?: AskCardSpinOffDispatch;
  isBot?: boolean;
  scheduleId?: string | null;
}

export interface InboxHistoryEntry {
  id: string;
  ledgerEntryId?: string;
  serverId: string;
  hostLabel: string;
  agentId: string;
  workspaceId: string | null;
  provider: string;
  kind: PersistedInboxItemKind;
  failureKind?: FailureKind;
  action: InboxHistoryAction;
  handledAtMs: number;
  replyAtIso: string | null;
  openedAt?: string;
  title: string;
  projectKey: string;
  projectLabel: string;
  summary: string;
  responsePreview: string;
  responseText: string;
  contextText: string;
  askedPromptText: string;
  questions?: ParsedQuestion[];
  answers?: Record<string, HistoryQuestionAnswer>;
  cardId?: string;
  decisionFeedback?: DecisionFeedbackValue | null;
  decisionFeedbackVersion?: number;
  questionFeedback?: QuestionFeedbackMap;
  spinOffTopic?: AskCardSpinOffTopic;
  spinOffDispatch?: AskCardSpinOffDispatch;
  isBot: boolean;
  scheduleId: string | null;
  archived: boolean;
}

export interface ParsedOption {
  letter: string;
  label: string;
  description?: string;
  recommended: boolean;
}

export interface ParsedQuestion {
  id: string;
  number: number | null;
  title: string;
  options: ParsedOption[];
  multiSelect: boolean;
  allowCustom: boolean;
}

export interface ParsedReplyQuestions {
  questions: ParsedQuestion[];
  precedingContext: string;
  replyPromptSummary: string;
  hasReplyMarker: boolean;
  recommendedFound: boolean;
}

export type ReportBlockKind = "heading" | "paragraph" | "list-item" | "quote" | "code" | "table";

export interface ReportBlock {
  id: string;
  kind: ReportBlockKind;
  level?: number;
  markdown: string;
  quoteText: string;
}

export interface ProjectClassification {
  key: string;
  label: string;
  order: number;
}

export type PersistedInboxItemKind =
  | "structured-question"
  | "text-question"
  | "native-question"
  | "permission"
  | "error"
  | "report";

export type InboxItemKind = PersistedInboxItemKind | "secret-request" | "goal-confirm";

export type InboxGroupMode = "project" | "host" | "time";

export type InboxTypeFilter =
  | "all"
  | "secrets"
  | "approvals"
  | "errors"
  | "questions"
  | "reports";

export interface InboxItemBase {
  fingerprint: string;
  kind: InboxItemKind;
  serverId: string;
  hostLabel: string;
  agentId: string;
  workspaceId: string | null;
  agentTitle: string;
  workspaceTitle: string | null;
  provider: string;
  projectKey: string;
  projectLabel: string;
  projectOrder: number;
  isBot: boolean;
  scheduleId: string | null;
  askedAt: number;
}

export interface QuestionInboxItemBase extends InboxItemBase {
  questions: ParsedQuestion[];
  precedingContext: string;
  replyPromptSummary: string;
}

export interface StructuredQuestionInboxItem extends QuestionInboxItemBase {
  kind: "structured-question";
  cardId: string;
  createdAtIso: string;
  cardData: AskCardData;
}

export interface TextQuestionInboxItem extends QuestionInboxItemBase {
  kind: "text-question";
  replySource?: "standalone" | ParentAgentLink;
  replyText: string;
  cursor?: ReportTimelineCursor;
  deliveryStatus?: "failed" | "uncertain";
  deliveryError?: string;
  deliveryFailedAt?: string;
  deliveryAttemptId?: string;
  deliveryRevision?: number;
}

export interface NativeQuestionInboxItem extends QuestionInboxItemBase {
  kind: "native-question";
  requestId: string;
  requestName: string;
  rawInput: Record<string, unknown>;
  requiresReloadBeforeRespond?: boolean;
}

export interface PermissionInboxItem extends InboxItemBase {
  kind: "permission";
  requestId: string;
  requestKind: string;
  requestName: string;
  requestTitle: string;
  description: string;
  inputPreview: string;
  rawInput: Record<string, unknown>;
}

export interface ErrorInboxItem extends InboxItemBase {
  scheduleToolFailure?: boolean;
  kind: "error";
  errorMessage: string;
  occurredAtIso: string;
  turnId: string | null;
  failureKind?: FailureKind;
  retrySummary?: ErrorRetrySummary;
}

export interface ReportTimelineCursor {
  epoch: string;
  seq: number;
}

export interface ReportInboxItem extends InboxItemBase {
  kind: "report";
  replyText: string;
  summary: string;
  blocks: ReportBlock[];
  lastReplyAtIso: string;
  cursor?: ReportTimelineCursor;
  replyMessageId?: string;
}

export interface SecretRequestInboxItem extends InboxItemBase {
  kind: "secret-request";
  request: PendingSecretRequest;
}

export interface GoalConfirmInboxItem extends InboxItemBase {
  kind: "goal-confirm";
  cardId: string;
  card: GoalConfirmCard;
}

export type QuestionInboxItem =
  | StructuredQuestionInboxItem
  | TextQuestionInboxItem
  | NativeQuestionInboxItem;

export type PersistedInboxItem =
  | QuestionInboxItem
  | PermissionInboxItem
  | ErrorInboxItem
  | ReportInboxItem;

export type InboxItem = PersistedInboxItem | SecretRequestInboxItem | GoalConfirmInboxItem;

/**
 * Scheduled summaries (`report`) are non-blocking FYI reads; every other kind
 * blocks an agent or requires explicit human intervention.
 */
export function isBlockingInboxItem(item: Pick<InboxItem, "kind">): boolean {
  return item.kind !== "report";
}

export function partitionInboxAttentionCounts(
  items: readonly Pick<InboxItem, "kind">[],
): { readonly blockingCount: number; readonly reportCount: number } {
  let blockingCount = 0;
  let reportCount = 0;
  for (const item of items) {
    if (isBlockingInboxItem(item)) blockingCount += 1;
    else reportCount += 1;
  }
  return { blockingCount, reportCount };
}

export interface PrimaryReturnTarget {
  serverId: string;
  agentId: string;
  label: string;
}

export interface PrimaryReturnCandidate extends PrimaryReturnTarget {
  source: BotSource;
}

export interface HostIssue {
  serverId: string;
  label: string;
  reason: "timeout" | "failed";
  showingCache?: boolean;
}

export interface SyncingHostNotice {
  serverId: string;
  label: string;
  kind: "syncing";
  showingCache?: boolean;
}

export interface QuestionAnswerSelection {
  letters: string[];
  customText: string;
  useCustom: boolean;
  skipped?: boolean;
}

export type InboxAnswerDraft = Record<string, QuestionAnswerSelection>;

export interface ProjectedTimelineRow {
  seqStart?: number;
  timestamp: string;
  turnId?: string | null;
  item: {
    type: string;
    text?: unknown;
    name?: string;
    mcp?: { server?: string | null; tool?: string | null };
    detail?: unknown;
    clientMessageId?: string | null;
    messageId?: string | null;
  };
}
