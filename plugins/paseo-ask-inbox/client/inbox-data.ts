import { getPaseoClient, useHosts, type PluginHostSummary } from "@getpaseo/plugin/client";
import { focusManager, useQueries } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import {
  ERROR_ACK_AT_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  QUESTION_DISMISSED_AT_METADATA_KEY,
  askCardSpinOffDispatchSchema,
  askCardSpinOffTopicSchema,
  formatPermissionDisplayTitle,
  cardOpenedAt,
  formatPermissionInputPreview,
  isPendingCardVisible,
  isQuestionReplyDismissed,
  isReplyOwnedByStructuredCard,
  parseLastErrorMetadata,
  parseMetadataTimestampMs,
  parsePendingCardsMetadata,
  type AskCardData,
  type PermissionTitleLike,
} from "../shared/ask-card";
import { isConnectionOrTimeoutError } from "../shared/delivery-error";
import { ASK_INBOX_RECEIPT_UNKNOWN, ASK_INBOX_SEND_REJECTED } from "../shared/rpc";
import { LIVE_SETTLEMENT_GRACE_MS } from "../shared/inbox-cache";
import { isCompactionUserMessage } from "../shared/compaction";
import {
  hasActiveRecoveryClaim,
  hasActiveRecoveryMetadata,
  isRateLimitErrorItem,
} from "../shared/recovery-contract";
import type { FailureKind } from "../shared/rate-limit";
import {
  createDecisionFeedbackOpId,
  formatChosenAnswerSnapshot,
  sanitizeFeedbackText,
  type DecisionFeedbackValue,
} from "../shared/decision-feedback";
import {
  activeQuestionFeedbackFromDraft,
  buildStructuredCardFingerprint,
  questionDraftPayload,
} from "../shared/drafts";
import {
  acknowledgmentForShownError,
  classifyInboxError,
} from "../shared/error-occurrence";
import {
  buildHistoryAnswersFromDraft,
  historyQuestionAnswerSchema,
  historyQuestionSchema,
  inferHistoryAnswersFromResponseText,
  isValidHistoryAction,
  mergeHostHistoryEntries,
  normalizeHistoryLedgerRecord,
  trimHistoryPreview,
  type HistoryLedgerRecord,
} from "../shared/history";
import {
  formatQuestionSnapshotMarkdown,
  resolveHistoryDetailFromTimeline,
  type ResolvedHistoryDetail,
} from "../shared/history-resolver";
import type { PendingReportReadOp } from "../shared/inbox-cache";
import {
  shortHostLabel,
  sortInboxItems,
  type HostInboxSnapshot,
} from "../shared/inbox-snapshot";
import {
  botDisplayName,
  isHiddenHelperAgent,
  isLiveBotChat,
  pickPrimary,
  residentBot,
  type BotIdentity,
} from "../shared/bot-identity";
import {
  classifyBusinessProject,
  extractScheduleId,
  isTruncatedPromptTitle,
  resolveScheduledDisplayTitle,
} from "../shared/project-classifier";
import { createReplySourceResolver, isUserFacingReply, previouslyVerifiedQuestion } from "../shared/reply-source";
import { findExplicitCardAnswer, firstHumanReply } from "../shared/human-reply";
import { completeAnswerText } from "../shared/question-deck";
import {
  fingerprintString,
  isSystemEnvelope,
  parseReplyQuestions,
  summarizeQuestionTitle,
} from "../shared/question-parser";
import {
  dedupeAnswerDisplayPrefixes,
  stripOptionLetterPrefix,
  stripQuestionNumberPrefix,
} from "../shared/question-prefix";
import {
  extractLatestAssistantReply,
  isNoReplyText,
  parseReportBlocks,
  summarizeReport,
} from "../shared/report-blocks";
import {
  SCHEDULE_OUTCOME_METADATA_KEY,
  resolveScheduleOutcome,
} from "../shared/schedule-outcome";
import {
  ACTIVE_WINDOW_MS,
  HISTORY_MAX_ITEMS,
  HISTORY_METADATA_KEY,
  HISTORY_WINDOW_MS,
  READ_AT_METADATA_KEY,
  partitionInboxAttentionCounts,
  type ErrorInboxItem,
  type HistoryQuestionAnswer,
  type HostIssue,
  type InboxAnswerDraft,
  type InboxHistoryAction,
  type InboxHistoryEntry,
  type InboxHistoryMetadataRecord,
  type InboxItem,
  type MetadataJsonValue,
  type NativeQuestionInboxItem,
  type ParsedQuestion,
  type PermissionInboxItem,
  type PersistedInboxItem,
  type PersistedInboxItemKind,
  type PrimaryReturnTarget,
  type ProjectClassification,
  type ProjectedTimelineRow,
  type QuestionInboxItem,
  type ReportInboxItem,
  type StructuredQuestionInboxItem,
  type SyncingHostNotice,
  type TextQuestionInboxItem,
} from "../shared/types";
import {
  HOST_SYNC_SOFT_TIMEOUT_MS,
  attachWebInboxCacheLifecycle,
  clearPendingReportRead,
  clearSettledInboxItems,
  deriveCrossHostInboxView,
  getAllHostInboxSlots,
  getCrossHostStoreVersion,
  getDismissedAgentsMap,
  getHostInboxSlot,
  getHostSnapshotPosition,
  getKnownHostDisplayLabel,
  getKnownHostSummary,
  getLatestFailedDeliveryRevision,
  getPendingReadOpsMap,
  getPendingReportReadOps,
  getSettledAtMap,
  isHostSubscriptionActive,
  isHostSubscriptionUnsupported,
  markHostSyncFailed,
  markHostSyncTimeout,
  markHostSyncing,
  receiveHostSnapshot,
  recordDismissedAgentQuestions,
  recordPendingReportRead,
  recordSettledInboxItem,
  subscribeCrossHostStore,
  syncKnownHostSummaries,
  type DerivedHostState,
  type DerivedCrossHostInbox,
} from "./cross-host-store";
import {
  applyLocalDecisionFeedbackRecord,
  isHostPerQuestionFeedbackSupported,
  markHostDecisionFeedbackSupported,
  markHostPerQuestionFeedbackSupported,
} from "./decision-feedback-store";
import { desktopDockBadge } from "./dock-badge";
import {
  deleteLocalDraft,
  getDraftPayload,
  reconcileLocalDraftsWithActiveItems,
} from "./draft-store";
import { hasProvisionalSettledCard } from "./settled-card-store";
import {
  buildNativePermissionAllowResponse,
  buildNativePermissionDismissResponse,
  buildNativeQuestionItem,
  extractPersistedCodexAsyncQuestions,
  resolveNativeAnswerValue,
} from "./native-questions";
import type { ObservedHumanReply } from "./local-action-tracker";
import {
  actOnCardOnHost,
  appendHistoryOnHost,
  appendHistoryOnHostStrict,
  clearScheduleMetaCache,
  ensureHostSubscription,
  fetchHostHistoryLedger,
  fetchHostScheduleMap,
  handoffErroredAgentOnHost,
  hasHostRpcBundle,
  hostSupportsAsyncOutbox,
  refreshHostInboxOnServer,
  refreshHostSecretSnapshot,
  removeDismissedHistoryOnHost,
  respondPermissionOnHost,
  sendTextQuestionOnHost,
  setDecisionFeedbackOnHost,
  setQuestionFeedbackOnHost,
  settleReportOnHost,
  type ClientScheduleMeta,
} from "./rpc-bridge";
import {
  hasPendingSecretRequest,
  subscribeSecretRuntimeStore,
  useCrossHostSecretInboxItems,
} from "./secret-runtime-store";
import {
  isGoalConfirmCardDefinitivelyClosed,
  subscribeGoalConfirmStore,
  useCrossHostGoalConfirmInboxItems,
} from "./goal-confirm-store";
import { webInboxCacheStorageAdapter } from "./web";

type PaseoApi = ReturnType<typeof getPaseoClient>;
type PaseoAgent = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];

const PAGE_LIMIT = 200;
const MAX_PAGES = 100;
const TIMELINE_CONCURRENCY = 4;
const TIMELINE_CACHE_LIMIT = 200;
const TAIL_SLICE_LIMIT = 15;
const BACKFILL_SLICE_LIMIT = 30;
const FALLBACK_GRACE_MS = 1_200;
const HISTORY_HOST_TIMEOUT_MS = 6_000;
const LEGACY_BACKSTOP_REFETCH_MS = 25_000;
const INVALIDATE_DEBOUNCE_MS = 650;

interface CachedTimelineScan {
  cacheKey: string;
  item: PersistedInboxItem | null;
}

const timelineScanCache = new Map<string, CachedTimelineScan>();
const fallbackInFlight = new Map<string, Promise<void>>();
const dismissedFingerprints = new Map<string, number>();
const optimisticHandledFingerprints = new Map<string, number>();
const optimisticHandledRevisions = new Map<string, number>();
const optimisticDismissedAgents = new Map<string, number>();
const storeListeners = new Set<() => void>();
let localStoreVersion = 0;

function notifyLocalStore() {
  localStoreVersion += 1;
  for (const listener of storeListeners) listener();
}

function agentSuppressionKey(serverId: string, agentId: string): string {
  return `${serverId}/${agentId}`;
}

function suppressAgentQuestions(serverId: string, agentId: string, untilMs: number): number | undefined {
  const key = agentSuppressionKey(serverId, agentId);
  const previous = optimisticDismissedAgents.get(key);
  optimisticDismissedAgents.set(key, Math.max(previous ?? 0, untilMs));
  timelineScanCache.delete(key);
  notifyLocalStore();
  return previous;
}

function restoreAgentQuestionSuppression(
  serverId: string,
  agentId: string,
  previous: number | undefined,
): void {
  const key = agentSuppressionKey(serverId, agentId);
  if (previous === undefined) optimisticDismissedAgents.delete(key);
  else optimisticDismissedAgents.set(key, previous);
  notifyLocalStore();
}

function clearAgentQuestionClientState(
  serverId: string,
  agentId: string,
  cardId?: string,
): void {
  const key = agentSuppressionKey(serverId, agentId);
  optimisticDismissedAgents.delete(key);
  timelineScanCache.delete(key);
  const prefixes = cardId
    ? [`card:${serverId}:${agentId}:${cardId}`, `text:${serverId}:${agentId}:`]
    : [
        `card:${serverId}:${agentId}:`,
        `text:${serverId}:${agentId}:`,
        `native:${serverId}:${agentId}:`,
      ];
  const matchesTarget = (fp: string) =>
    cardId
      ? fp === `card:${serverId}:${agentId}:${cardId}` ||
        fp.startsWith(`text:${serverId}:${agentId}:`)
      : prefixes.some((prefix) => fp.startsWith(prefix));
  for (const fp of Array.from(dismissedFingerprints.keys())) {
    if (matchesTarget(fp)) dismissedFingerprints.delete(fp);
  }
  for (const fp of Array.from(optimisticHandledFingerprints.keys())) {
    if (matchesTarget(fp)) optimisticHandledFingerprints.delete(fp);
  }
  clearSettledInboxItems({
    serverId,
    fingerprintPrefixes: prefixes,
    clearAgentDismissalForAgentId: agentId,
  });
  notifyLocalStore();
}

function subscribeLocalStore(listener: () => void): () => void {
  storeListeners.add(listener);
  return () => {
    storeListeners.delete(listener);
  };
}

function getLocalStoreVersion(): number {
  return localStoreVersion;
}

export function dismissInboxItem(fingerprint: string): void {
  dismissedFingerprints.set(fingerprint, Date.now());
  notifyLocalStore();
}

export function clearDismissedInboxItem(fingerprint: string): void {
  if (dismissedFingerprints.delete(fingerprint)) {
    notifyLocalStore();
  }
}

export function markInboxItemAnswered(fingerprint: string, deliveryRevision?: number): void {
  if (
    deliveryRevision !== undefined &&
    deliveryRevision > 0 &&
    getLatestFailedDeliveryRevision(fingerprint) > deliveryRevision
  ) {
    return;
  }
  optimisticHandledFingerprints.set(fingerprint, Date.now());
  if (deliveryRevision !== undefined && deliveryRevision > 0) {
    optimisticHandledRevisions.set(fingerprint, deliveryRevision);
  }
  notifyLocalStore();
}

export function clearOptimisticAnswered(fingerprint: string): void {
  optimisticHandledRevisions.delete(fingerprint);
  if (optimisticHandledFingerprints.delete(fingerprint)) {
    notifyLocalStore();
  }
}

function isLocallySuppressed(
  map: ReadonlyMap<string, number>,
  item: InboxItem,
  isLiveHost: boolean,
  nowMs: number,
): boolean {
  const ts = map.get(item.fingerprint);
  if (ts === undefined) return false;
  if (!isLiveHost) return true;
  if (item.kind === "structured-question") {
    const reopenedMs = parseMetadataTimestampMs(item.cardData.reopenedAt);
    if (reopenedMs > 0 && reopenedMs >= ts) {
      return false;
    }
    const failedMs = parseMetadataTimestampMs(item.cardData.deliveryFailedAt);
    const rev = item.cardData.deliveryRevision ?? 0;
    if (
      (failedMs > 0 && failedMs >= ts) ||
      (rev > 0 && rev > (optimisticHandledRevisions.get(item.fingerprint) ?? 0))
    ) {
      receipts.delete(`${item.fingerprint}:${cardOpenedAt(item.cardData)}`);
      return false;
    }
  } else if (item.kind === "text-question") {
    const failedMs = parseMetadataTimestampMs(item.deliveryFailedAt);
    const rev = item.deliveryRevision ?? 0;
    if (
      (failedMs > 0 && failedMs >= ts) ||
      (rev > 0 && rev > (optimisticHandledRevisions.get(item.fingerprint) ?? 0))
    ) {
      receipts.delete(item.fingerprint);
      return false;
    }
  }
  return nowMs - ts <= LIVE_SETTLEMENT_GRACE_MS;
}

export function clearDismissedItems(): void {
  if (dismissedFingerprints.size === 0) return;
  dismissedFingerprints.clear();
  notifyLocalStore();
}

export function getDismissedCount(): number {
  return dismissedFingerprints.size;
}

function borrowClient(serverId: string): PaseoApi | null {
  try {
    return getPaseoClient(serverId);
  } catch {
    return null;
  }
}

export function assertHostOnlineForMutation(
  serverId: string,
  fallbackHostLabel?: string,
): void {
  const host = getKnownHostSummary(serverId);
  const slot = getHostInboxSlot(serverId);
  const label = getKnownHostDisplayLabel(serverId, host?.label || fallbackHostLabel || serverId);
  if ((host && host.status !== "online") || slot?.phase === "cached" || slot?.snapshotFreshness === "cached") {
    throw new Error("暂时只能保存草稿，恢复同步后请手动发送");
  }
  if (slot?.phase === "timeout" || slot?.phase === "failed") {
    throw new Error(`暂时无法同步 ${label} 的收件箱，已保留草稿`);
  }
}

function parseIsoMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function agentActivityMs(agent: PaseoAgent): number {
  return Math.max(
    parseIsoMs(agent.updatedAt),
    parseIsoMs(agent.lastUserMessageAt),
    parseIsoMs(agent.createdAt),
  );
}

function getAgentMetadata(agent: PaseoAgent | null | undefined): Record<string, unknown> | null {
  const raw = (agent as (PaseoAgent & { metadata?: unknown }) | null | undefined)?.metadata;
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}

function readPersistedReadAtMs(
  primaryMeta: Record<string, unknown> | null,
  secondaryMeta: Record<string, unknown> | null,
): number {
  return Math.max(
    parseIsoMs(primaryMeta?.[READ_AT_METADATA_KEY]),
    parseIsoMs(secondaryMeta?.[READ_AT_METADATA_KEY]),
  );
}

function readPersistedQuestionDismissedAtMs(
  primaryMeta: Record<string, unknown> | null,
  secondaryMeta: Record<string, unknown> | null,
): number {
  return Math.max(
    parseMetadataTimestampMs(primaryMeta?.[QUESTION_DISMISSED_AT_METADATA_KEY]),
    parseMetadataTimestampMs(secondaryMeta?.[QUESTION_DISMISSED_AT_METADATA_KEY]),
  );
}

function hasAssistantMessage(rows: readonly ProjectedTimelineRow[]): boolean {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const item = rows[i]?.item;
    if (item?.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
      return true;
    }
  }
  return false;
}

async function fetchSlimTailTimeline(handle: ReturnType<PaseoApi["agents"]["ref"]>) {
  const page = await handle.timeline.refetch({
    direction: "tail",
    limit: TAIL_SLICE_LIMIT,
    projection: "projected",
    wholeTurns: false,
  });
  if (!page || page.error || page.gap || page.staleCursor || !Array.isArray(page.entries)) {
    return null;
  }
  let rows = page.entries as unknown as ProjectedTimelineRow[];
  if (!hasAssistantMessage(rows) && rows.length >= TAIL_SLICE_LIMIT && page.hasOlder && page.startCursor) {
    const older = await handle.timeline
      .refetch({
        direction: "before",
        cursor: page.startCursor,
        limit: BACKFILL_SLICE_LIMIT,
        projection: "projected",
        wholeTurns: false,
      })
      .catch(() => null);
    if (older && !older.error && Array.isArray(older.entries) && older.entries.length > 0) {
      rows = [...(older.entries as unknown as ProjectedTimelineRow[]), ...rows];
    }
  }
  return { agent: page.agent, rows, epoch: page.epoch };
}

function withSoftTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("HOST_TIMEOUT")), timeoutMs);
    }),
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

async function listAllAgents(client: PaseoApi) {
  const entries: Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await client.agents.list({
      includeBackground: true,
      sort: [{ key: "created_at", direction: "desc" }],
      page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
    });
    entries.push(...result.entries);
    const nextCursor = result.pageInfo.hasMore ? (result.pageInfo.nextCursor ?? undefined) : undefined;
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  return entries;
}

async function listActiveWorkspaceMap(client: PaseoApi): Promise<Map<string, string> | null> {
  const map = new Map<string, string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await client.workspaces.list({
      includeBackground: true,
      page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
    });
    for (const ws of result.entries) {
      const wsObj = ws as { id: string; title?: string | null; name?: string | null };
      map.set(wsObj.id, wsObj.title?.trim() || wsObj.name?.trim() || "");
    }
    const nextCursor = result.pageInfo.hasMore ? (result.pageInfo.nextCursor ?? undefined) : undefined;
    if (!nextCursor) return map;
    if (seenCursors.has(nextCursor)) return null;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  return null;
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const current = cursor;
      cursor += 1;
      results[current] = await worker(items[current]!);
    }
  });
  await Promise.all(lanes);
  return results;
}

function setBoundedCache(key: string, value: CachedTimelineScan) {
  if (timelineScanCache.size >= TIMELINE_CACHE_LIMIT) {
    const oldestKey = timelineScanCache.keys().next().value;
    if (oldestKey !== undefined) timelineScanCache.delete(oldestKey);
  }
  timelineScanCache.set(key, value);
}

export async function scanHostInboxFallbackSnapshot(
  host: PluginHostSummary,
  nowMs: number,
  options?: { readonly onClaimSuppressed?: () => void },
): Promise<HostInboxSnapshot> {
  const client = borrowClient(host.serverId);
  if (!client) {
    throw new Error(`Host unavailable: ${host.label}`);
  }

  const [agentEntries, activeWorkspaces, scheduleMap] = await Promise.all([
    listAllAgents(client),
    listActiveWorkspaceMap(client).catch(() => null),
    fetchHostScheduleMap(host.serverId).catch(() => new Map<string, ClientScheduleMeta>()),
  ]);

  const hostDisplay = getKnownHostDisplayLabel(host.serverId, host.label);
  const workspaceByAgentId = new Map<string, string | null>();
  for (const entry of agentEntries) {
    workspaceByAgentId.set(entry.agent.id, entry.agent.workspaceId ?? null);
  }
  const items: PersistedInboxItem[] = [];
  const rateLimitedAgentIds: string[] = [];
  const botChats: Array<{ bot: BotIdentity; target: PrimaryReturnTarget }> = [];
  const textCandidates: Array<{
    agent: PaseoAgent;
    agentTitle: string;
    workspaceTitle: string | null;
    projectName: string | null;
    project: ProjectClassification;
    isBot: boolean;
    scheduleId: string | null;
    pendingCards: readonly AskCardData[];
    listReadAtRaw: string;
    listDismissedAtRaw: string;
  }> = [];

  for (const entry of agentEntries) {
    const agent = entry.agent;
    if (agent.archivedAt) continue;

    const meta = getAgentMetadata(agent);
    const bot = residentBot(agent);
    const isBot = bot !== null;
    if (isHiddenHelperAgent(agent)) continue;

    if (!isBot && activeWorkspaces && agent.workspaceId && !activeWorkspaces.has(agent.workspaceId)) {
      continue;
    }

    const rawWsTitle =
      (agent.workspaceId ? activeWorkspaces?.get(agent.workspaceId) : undefined) ||
      entry.project?.workspaceName?.trim() ||
      entry.project?.projectName?.trim() ||
      null;
    const wsTitle = isBot && rawWsTitle?.toLowerCase() === "bot" ? null : rawWsTitle;
    const agentTitle = agent.title?.trim() || wsTitle || agent.id.slice(0, 8);
    const scheduleId = extractScheduleId(agent.labels);

    if (bot && isLiveBotChat(agent)) {
      botChats.push({
        bot,
        target: {
          serverId: host.serverId,
          agentId: agent.id,
          label: botDisplayName(bot, { agentTitle, workspaceTitle: wsTitle }),
        },
      });
    }

    const project = classifyBusinessProject({
      cwd: agent.cwd,
      projectName: entry.project?.projectName,
      workspaceTitle: wsTitle,
      agentTitle,
      bot,
    });

    const pendingApprovals = (agent.pendingPermissions ?? []).filter(
      (req) => req.kind !== "question",
    );
    let approvalCount = 0;
    for (const req of pendingApprovals) {
      const rawInput =
        req.input && typeof req.input === "object" && !Array.isArray(req.input)
          ? (req.input as Record<string, unknown>)
          : {};
      const requestTitle = formatPermissionDisplayTitle(req as PermissionTitleLike);
      const permissionItem: PermissionInboxItem = {
        fingerprint: `perm:${host.serverId}:${agent.id}:${req.id}`,
        kind: "permission",
        serverId: host.serverId,
        hostLabel: hostDisplay,
        agentId: agent.id,
        workspaceId: agent.workspaceId ?? null,
        agentTitle,
        workspaceTitle: wsTitle,
        provider: agent.provider,
        projectKey: project.key,
        projectLabel: project.label,
        projectOrder: project.order,
        isBot,
        scheduleId,
        askedAt: agentActivityMs(agent) || nowMs,
        requestId: req.id,
        requestKind: req.kind,
        requestName: req.name,
        requestTitle,
        description: req.description?.trim() || "",
        inputPreview: formatPermissionInputPreview(requestTitle, rawInput),
        rawInput,
      };
      items.push(permissionItem);
      approvalCount += 1;
    }

    const pendingQuestions = (agent.pendingPermissions ?? []).filter(
      (req) => req.kind === "question",
    );
    let nativeCount = 0;
    for (const req of pendingQuestions) {
      const nativeItem = buildNativeQuestionItem({
        serverId: host.serverId,
        hostLabel: hostDisplay,
        agentId: agent.id,
        workspaceId: agent.workspaceId ?? null,
        agentTitle,
        workspaceTitle: wsTitle,
        provider: agent.provider,
        project,
        isBot,
        scheduleId,
        askedAt: agentActivityMs(agent) || nowMs,
        request: req,
      });
      if (nativeItem) {
        items.push(nativeItem);
        nativeCount += 1;
      }
    }

    if (nativeCount === 0 && agent.status === "closed") {
      const persisted = extractPersistedCodexAsyncQuestions({
        serverId: host.serverId,
        hostLabel: hostDisplay,
        agentId: agent.id,
        workspaceId: agent.workspaceId ?? null,
        agentTitle,
        workspaceTitle: wsTitle,
        provider: agent.provider,
        project,
        isBot,
        scheduleId,
        askedAt: agentActivityMs(agent) || nowMs,
        persistence: (agent as PaseoAgent & { persistence?: unknown }).persistence,
      });
      for (const nativeItem of persisted) {
        items.push(nativeItem);
        nativeCount += 1;
      }
    }

    const activityAt = agentActivityMs(agent);
    const pendingCards = parsePendingCardsMetadata(meta);
    for (const pendingCard of pendingCards) {
      if (!isPendingCardVisible(pendingCard, agent.status)) continue;
      if (
        hasProvisionalSettledCard(
          host.serverId,
          agent.id,
          pendingCard.cardId,
          cardOpenedAt(pendingCard),
        )
      ) {
        continue;
      }
      const cardCreatedMs = parseIsoMs(pendingCard.createdAt) || activityAt || nowMs;
      const structuredItem: StructuredQuestionInboxItem = {
        fingerprint: `card:${host.serverId}:${agent.id}:${pendingCard.cardId}`,
        kind: "structured-question",
        serverId: host.serverId,
        hostLabel: hostDisplay,
        agentId: agent.id,
        workspaceId: agent.workspaceId ?? null,
        agentTitle,
        workspaceTitle: wsTitle,
        provider: agent.provider,
        projectKey: project.key,
        projectLabel: project.label,
        projectOrder: project.order,
        isBot,
        scheduleId,
        askedAt: cardCreatedMs,
        questions: pendingCard.questions,
        precedingContext: pendingCard.context ?? "",
        replyPromptSummary: pendingCard.summary ?? "",
        cardId: pendingCard.cardId,
        createdAtIso: pendingCard.createdAt,
        cardData: pendingCard,
      };
      items.push(structuredItem);
    }

    if (agent.status === "running" || agent.status === "initializing") continue;
    if (activityAt > 0 && nowMs - activityAt > ACTIVE_WINDOW_MS) continue;

    if (hasActiveRecoveryMetadata(meta)) continue;
    if (hasActiveRecoveryClaim(meta, nowMs)) {
      options?.onClaimSuppressed?.();
      continue;
    }

    const errorDisposition = await classifyInboxError({
      agent,
      hostServerId: host.serverId,
      nowMs,
      activeWindowMs: ACTIVE_WINDOW_MS,
      knownWorkspaceByAgentId: workspaceByAgentId,
      lookupParentWorkspaceId: async (parentId) =>
        (await client.agents.ref(parentId).refresh())?.agent.workspaceId ?? null,
    });
    if (errorDisposition.kind === "suppressed_same_workspace_child") {
      continue;
    }
    if (errorDisposition.kind === "surface") {
      const error = errorDisposition.error;
      const stored = parseLastErrorMetadata(meta?.[LAST_ERROR_METADATA_KEY]);
      const freshFailureAt = error.occurredAt || parseIsoMs(agent.updatedAt);
      if (
        !stored &&
        freshFailureAt > 0 &&
        freshFailureAt <= nowMs + 1_000 &&
        nowMs - freshFailureAt < 3_000
      ) {
        options?.onClaimSuppressed?.();
        continue;
      }
      const occurredAtIso = error.occurredAt ? new Date(error.occurredAt).toISOString() : "";
      if (error.failureKind === "rate_limit") {
        rateLimitedAgentIds.push(agent.id);
        continue;
      }
      items.push({
        fingerprint: `err:${host.serverId}:${agent.id}:${occurredAtIso}:${fingerprintString(error.message)}`,
        kind: "error",
        serverId: host.serverId,
        hostLabel: hostDisplay,
        agentId: agent.id,
        workspaceId: agent.workspaceId ?? null,
        agentTitle,
        workspaceTitle: wsTitle,
        provider: agent.provider,
        projectKey: project.key,
        projectLabel: project.label,
        projectOrder: project.order,
        isBot,
        scheduleId,
        askedAt: error.occurredAt,
        errorMessage: error.message,
        occurredAtIso,
        turnId: error.turnId,
        failureKind: error.failureKind,
        ...(error.retrySummary ? { retrySummary: error.retrySummary } : {}),
      });
      continue;
    }

    if (nativeCount > 0 || approvalCount > 0) continue;
    const listReadAtRaw =
      typeof meta?.[READ_AT_METADATA_KEY] === "string"
        ? (meta[READ_AT_METADATA_KEY] as string)
        : typeof meta?.[READ_AT_METADATA_KEY] === "number"
          ? String(meta[READ_AT_METADATA_KEY])
          : "";
    const listDismissedAtRaw =
      typeof meta?.[QUESTION_DISMISSED_AT_METADATA_KEY] === "string"
        ? (meta[QUESTION_DISMISSED_AT_METADATA_KEY] as string)
        : typeof meta?.[QUESTION_DISMISSED_AT_METADATA_KEY] === "number"
          ? String(meta[QUESTION_DISMISSED_AT_METADATA_KEY])
          : "";

    textCandidates.push({
      agent,
      agentTitle,
      workspaceTitle: wsTitle,
      projectName: entry.project?.projectName ?? null,
      project,
      isBot,
      scheduleId,
      pendingCards,
      listReadAtRaw,
      listDismissedAtRaw,
    });
  }

  const sources = createReplySourceResolver(client, host.serverId, {
    entries: agentEntries, candidates: textCandidates, connectedClient: borrowClient,
  });
  const textResults = await runWithConcurrency(
    textCandidates,
    TIMELINE_CONCURRENCY,
    async ({
      agent,
      agentTitle,
      workspaceTitle,
      projectName,
      project,
      isBot,
      scheduleId,
      pendingCards,
      listReadAtRaw,
      listDismissedAtRaw,
    }): Promise<PersistedInboxItem | null> => {
      const agentKey = `${host.serverId}/${agent.id}`;
      const source = await sources.resolve(agent);
      const cached = timelineScanCache.get(agentKey);
      const retained = source === undefined ? previouslyVerifiedQuestion(agent, cached?.item) : null;
      const replySource = source ?? retained?.replySource ?? null;
      const knownSchedule = scheduleId ? scheduleMap.get(scheduleId) : undefined;
      const pendingCardIdsKey = pendingCards
        .map((card) => `${card.cardId}:${card.originTurnId ?? ""}`)
        .join(",");
      const listScheduleOutcomeRaw = JSON.stringify(
        getAgentMetadata(agent)?.[SCHEDULE_OUTCOME_METADATA_KEY] ?? null,
      );
      const cacheKey = `${JSON.stringify([replySource, agent.workspaceId])}|${isBot}|${agent.updatedAt ?? ""}|${agent.lastUserMessageAt ?? ""}|${agent.status}|${scheduleId ?? ""}|${knownSchedule?.name ?? ""}|${knownSchedule?.archiveOnFinish ?? ""}|${listReadAtRaw}|${listDismissedAtRaw}|${listScheduleOutcomeRaw}|${pendingCardIdsKey}`;
      if (cached && cached.cacheKey === cacheKey) {
        return cached.item
          ? {
              ...cached.item,
              hostLabel: hostDisplay,
              isBot,
              scheduleId: cached.item.scheduleId ?? scheduleId,
            }
          : null;
      }

      try {
        const handle = client.agents.ref(agent.id);
        if (
          agent.status === "closed" &&
          agent.provider === "codex" &&
          (agent as PaseoAgent & { persistence?: unknown }).persistence === undefined
        ) {
          const refreshed = await handle.refresh();
          const fullAgent = refreshed?.agent;
          if (!fullAgent) return null;
          if (!fullAgent.archivedAt) {
            const liveReq = (fullAgent.pendingPermissions ?? []).find(
              (req) => req.kind === "question",
            );
            if (liveReq) {
              const liveNative = buildNativeQuestionItem({
                serverId: host.serverId,
                hostLabel: hostDisplay,
                agentId: agent.id,
                workspaceId: agent.workspaceId ?? null,
                agentTitle,
                workspaceTitle,
                provider: agent.provider,
                project,
                isBot,
                scheduleId,
                askedAt: agentActivityMs(agent) || nowMs,
                request: liveReq,
              });
              if (liveNative) {
                setBoundedCache(agentKey, { cacheKey, item: liveNative });
                return liveNative;
              }
            }
            const persisted = extractPersistedCodexAsyncQuestions({
              serverId: host.serverId,
              hostLabel: hostDisplay,
              agentId: agent.id,
              workspaceId: agent.workspaceId ?? null,
              agentTitle,
              workspaceTitle,
              provider: agent.provider,
              project,
              isBot,
              scheduleId,
              askedAt: agentActivityMs(agent) || nowMs,
              persistence: (fullAgent as PaseoAgent & { persistence?: unknown }).persistence,
            });
            if (persisted[0]) {
              setBoundedCache(agentKey, { cacheKey, item: persisted[0] });
              return persisted[0];
            }
          }
        }

        if (!replySource) {
          if (source === null) setBoundedCache(agentKey, { cacheKey, item: null });
          else timelineScanCache.delete(agentKey);
          return null;
        }
        const tail = await fetchSlimTailTimeline(handle);
        if (!tail) return retained;
        if (tail.agent?.archivedAt || tail.agent?.status === "running") {
          setBoundedCache(agentKey, { cacheKey, item: null });
          return null;
        }

        const timelineRows = tail.rows;
        const latestReply = extractLatestAssistantReply(
          timelineRows,
          parseIsoMs(tail.agent?.lastUserMessageAt ?? agent.lastUserMessageAt),
        );
        if (retained && (!latestReply || retained.askedAt !== latestReply.repliedAtMs ||
            retained.replyText !== latestReply.replyText)) {
          timelineScanCache.delete(agentKey);
          return null;
        }
        if (!latestReply) {
          setBoundedCache(agentKey, { cacheKey, item: null });
          return null;
        }

        const firstPromptText = timelineRows.find(
          (row) =>
            row.item.type === "user_message" &&
            typeof row.item.text === "string" &&
            !isCompactionUserMessage(row.item),
        )?.item.text;
        const promptString = typeof firstPromptText === "string" ? firstPromptText : "";
        const effectiveScheduleId = scheduleId ?? extractScheduleId(tail.agent?.labels);
        const effectiveSchedule = effectiveScheduleId
          ? scheduleMap.get(effectiveScheduleId)
          : undefined;

        const liveMeta = getAgentMetadata(tail.agent as PaseoAgent | undefined);
        const listMeta = getAgentMetadata(agent);
        if (
          isReplyOwnedByStructuredCard(liveMeta, latestReply.turnId, latestReply.repliedAtMs) ||
          isReplyOwnedByStructuredCard(listMeta, latestReply.turnId, latestReply.repliedAtMs)
        ) {
          setBoundedCache(agentKey, { cacheKey, item: null });
          return null;
        }

        const parsedQuestion = parseReplyQuestions(latestReply.replyText);
        if (parsedQuestion) {
          const dismissedAtMs = readPersistedQuestionDismissedAtMs(liveMeta, listMeta);
          if (isQuestionReplyDismissed(latestReply.repliedAtMs, dismissedAtMs)) {
            setBoundedCache(agentKey, { cacheKey, item: null });
            return null;
          }
          const resolvedTitle = effectiveScheduleId
            ? resolveScheduledDisplayTitle({
                rawTitle: agentTitle,
                scheduleName: effectiveSchedule?.name,
              })
            : agentTitle;
          const resolvedWsTitle =
            workspaceTitle && isTruncatedPromptTitle(workspaceTitle) ? null : workspaceTitle;
          const resolvedProject = classifyBusinessProject({
            cwd: agent.cwd,
            projectName,
            workspaceTitle: resolvedWsTitle,
            agentTitle: resolvedTitle,
            bot: residentBot(agent),
            promptText: promptString,
            contentPreview: latestReply.replyText,
          });
          const item: TextQuestionInboxItem = {
            fingerprint: `text:${host.serverId}:${agent.id}:${latestReply.repliedAtMs}:${fingerprintString(latestReply.replyText)}`,
            kind: "text-question",
            replySource,
            serverId: host.serverId,
            hostLabel: hostDisplay,
            agentId: agent.id,
            workspaceId: agent.workspaceId ?? null,
            agentTitle: resolvedTitle,
            workspaceTitle: resolvedWsTitle,
            provider: agent.provider,
            projectKey: resolvedProject.key,
            projectLabel: resolvedProject.label,
            projectOrder: resolvedProject.order,
            isBot,
            scheduleId: effectiveScheduleId,
            askedAt: latestReply.repliedAtMs,
            questions: parsedQuestion.questions,
            precedingContext: parsedQuestion.precedingContext,
            replyPromptSummary: parsedQuestion.replyPromptSummary,
            replyText: latestReply.replyText,
            ...(tail.epoch && latestReply.seqStart !== undefined
              ? { cursor: { epoch: tail.epoch, seq: latestReply.seqStart } }
              : {}),
          };
          setBoundedCache(agentKey, { cacheKey, item });
          return item;
        }

        const scheduleOutcome = resolveScheduleOutcome({
          agent: {
            labels: tail.agent?.labels ?? agent.labels,
            metadata: liveMeta ?? listMeta,
          },
          replyText: latestReply.replyText,
          turnId: latestReply.turnId,
        });
        const surfacedReportText =
          scheduleOutcome.kind === "needs_human" &&
          (!latestReply.replyText.trim() || isNoReplyText(latestReply.replyText)) &&
          scheduleOutcome.record?.reason?.trim()
            ? scheduleOutcome.record.reason.trim()
            : latestReply.replyText;
        if (
          effectiveScheduleId &&
          !effectiveSchedule?.archiveOnFinish &&
          scheduleOutcome.kind !== "noop" &&
          !isNoReplyText(surfacedReportText)
        ) {
          const readAtMs = readPersistedReadAtMs(liveMeta, listMeta);
          if (readAtMs > 0 && latestReply.repliedAtMs <= readAtMs + 1000) {
            setBoundedCache(agentKey, { cacheKey, item: null });
            return null;
          }

          const blocks = parseReportBlocks(surfacedReportText);
          if (blocks.length > 0) {
            const resolvedTitle = resolveScheduledDisplayTitle({
              rawTitle: agentTitle,
              scheduleName: effectiveSchedule?.name,
              blocks,
            });
            const resolvedWsTitle =
              workspaceTitle && isTruncatedPromptTitle(workspaceTitle) ? null : workspaceTitle;
            const resolvedProject = classifyBusinessProject({
              cwd: agent.cwd,
              projectName,
              workspaceTitle: resolvedWsTitle,
              agentTitle: resolvedTitle,
              bot: residentBot(agent),
              promptText: promptString,
              contentPreview: surfacedReportText,
            });
            const reportItem: ReportInboxItem = {
              fingerprint: `report:${host.serverId}:${agent.id}:${latestReply.repliedAtMs}:${fingerprintString(surfacedReportText)}`,
              kind: "report",
              serverId: host.serverId,
              hostLabel: hostDisplay,
              agentId: agent.id,
              workspaceId: agent.workspaceId ?? null,
              agentTitle: resolvedTitle,
              workspaceTitle: resolvedWsTitle,
              provider: agent.provider,
              projectKey: resolvedProject.key,
              projectLabel: resolvedProject.label,
              projectOrder: resolvedProject.order,
              isBot,
              scheduleId: effectiveScheduleId,
              askedAt: latestReply.repliedAtMs,
              replyText: surfacedReportText,
              summary: summarizeReport(blocks, surfacedReportText),
              blocks,
              lastReplyAtIso: latestReply.repliedAtIso,
              ...(tail.epoch && latestReply.seqStart !== undefined
                ? { cursor: { epoch: tail.epoch, seq: latestReply.seqStart } }
                : {}),
              ...(latestReply.messageId ? { replyMessageId: latestReply.messageId } : {}),
            };
            setBoundedCache(agentKey, { cacheKey, item: reportItem });
            return reportItem;
          }
        }

        setBoundedCache(agentKey, { cacheKey, item: null });
        return null;
      } catch {
        return retained;
      }
    },
  ).finally(sources.dispose);

  for (const item of textResults) {
    if (item) items.push(item);
  }

  sortInboxItems(items);
  return {
    serverId: host.serverId,
    hostLabel: hostDisplay,
    generatedAtMs: nowMs,
    revision: nowMs,
    ...(rateLimitedAgentIds.length > 0 ? { rateLimitedAgentIds: rateLimitedAgentIds.sort() } : {}),
    items,
    primaryReturnTarget: pickPrimary(botChats)?.target ?? null,
    primaryReturnCandidates: botChats
      .filter(({ bot }) => bot.isPrimary)
      .map(({ bot, target }) => ({ ...target, source: bot.source })),
  };
}

const FALLBACK_CLAIM_RECHECK_MS = 2_000;
const fallbackClaimRecheckTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearFallbackClaimRecheck(serverId: string): void {
  const existing = fallbackClaimRecheckTimers.get(serverId);
  if (existing !== undefined) {
    clearTimeout(existing);
    fallbackClaimRecheckTimers.delete(serverId);
  }
}

function scheduleFallbackClaimRecheck(host: PluginHostSummary): void {
  if (fallbackClaimRecheckTimers.has(host.serverId)) return;
  if (isHostSubscriptionActive(host.serverId)) return;
  fallbackClaimRecheckTimers.set(
    host.serverId,
    setTimeout(() => {
      fallbackClaimRecheckTimers.delete(host.serverId);
      const latestHost = getKnownHostSummary(host.serverId);
      if (latestHost && latestHost.status !== "online") return;
      if (isHostSubscriptionActive(host.serverId)) return;
      void runHostFallbackScan(latestHost ?? host);
    }, FALLBACK_CLAIM_RECHECK_MS),
  );
}

function runHostFallbackScan(host: PluginHostSummary, force = false): Promise<void> {
  const existing = fallbackInFlight.get(host.serverId);
  if (existing && !force) return existing;

  markHostSyncing(host.serverId, "fallback");
  const start = getHostSnapshotPosition(host.serverId);
  let run!: Promise<void>;
  const superseded = () =>
    fallbackInFlight.get(host.serverId) !== run || start !== getHostSnapshotPosition(host.serverId);
  run = (async () => {
    try {
      let hasClaimSuppressed = false;
      const snapshot = await withSoftTimeout(
        scanHostInboxFallbackSnapshot(host, Date.now(), {
          onClaimSuppressed: () => {
            hasClaimSuppressed = true;
          },
        }),
        HOST_SYNC_SOFT_TIMEOUT_MS,
      );
      // An RPC or a push can overtake the slower local scan.
      if (superseded()) return;
      receiveHostSnapshot(snapshot, "fallback");
      reconcileLocalDraftsWithActiveItems(
        snapshot.serverId,
        new Set(snapshot.items.map((item) => item.fingerprint)),
      );
      if (hasClaimSuppressed) {
        scheduleFallbackClaimRecheck(host);
      } else {
        clearFallbackClaimRecheck(host.serverId);
      }
    } catch (error) {
      if (superseded()) return;
      if (error instanceof Error && error.message === "HOST_TIMEOUT") {
        markHostSyncTimeout(host.serverId);
      } else {
        markHostSyncFailed(
          host.serverId,
          error instanceof Error ? error.message : "fallback scan failed",
          "fallback",
        );
      }
    } finally {
      if (fallbackInFlight.get(host.serverId) === run) {
        fallbackInFlight.delete(host.serverId);
      }
    }
  })();

  fallbackInFlight.set(host.serverId, run);
  return run;
}

async function refreshHostSlot(host: PluginHostSummary, force = true): Promise<void> {
  if (!isHostSubscriptionUnsupported(host.serverId) && hasHostRpcBundle(host.serverId)) {
    markHostSyncing(host.serverId, "rpc");
    const started = getHostInboxSlot(host.serverId);
    try {
      const snapshot = await refreshHostInboxOnServer(host.serverId, force, HOST_SYNC_SOFT_TIMEOUT_MS);
      if (snapshot) return;
      const current = getHostInboxSlot(host.serverId);
      if (current !== started && current?.phase === "ready") return;
      // Keep the last authoritative snapshot read-only on transient RPC errors for outbox-capable
      // hosts; raw metadata fallback cannot observe durable server outbox entries.
      if (
        !isHostSubscriptionUnsupported(host.serverId) &&
        (hostSupportsAsyncOutbox(host.serverId) || current?.snapshot?.supportsAsyncOutbox === true)
      ) {
        return;
      }
    } catch (error) {
      if (getHostInboxSlot(host.serverId) !== started) return;
      if (error instanceof Error && error.message === "HOST_SNAPSHOT_TIMEOUT") {
        markHostSyncTimeout(host.serverId);
        return;
      }
    }
  }
  await runHostFallbackScan(host, force);
}

export function noticeSnapshotUpdate(serverId: string, start: ReturnType<typeof getHostSnapshotPosition>) {
  const latest = getHostSnapshotPosition(serverId);
  if (!latest || latest === start) return "none";
  if (!start || latest.instanceId !== start.instanceId || latest.revision !== start.revision ||
      latest.generatedAtMs > start.generatedAtMs) return latest.source;
  return latest.source === "subscription" ? "replay" : "none";
}

export async function refreshNoticeHost(host: PluginHostSummary): Promise<boolean> {
  if (host.status !== "online") return false;
  const { serverId } = host;
  const before = getHostInboxSlot(serverId)?.snapshot;
  ensureHostSubscription(serverId);
  const snapshot = await refreshHostInboxOnServer(serverId, true, HOST_SYNC_SOFT_TIMEOUT_MS);
  if (snapshot) return true;
  if (hasHostRpcBundle(serverId) && !isHostSubscriptionUnsupported(serverId)) return false;
  await runHostFallbackScan(host, true);
  const current = getHostInboxSlot(serverId);
  return current?.phase === "ready" && current.snapshot !== before;
}

// The sidebar and the open screen subscribe to the same foreground transition.
const foregroundReads = new Set<string>();

function refreshForegroundHost(host: PluginHostSummary) {
  if (foregroundReads.has(host.serverId)) return;
  foregroundReads.add(host.serverId);
  void refreshNoticeHost(host)
    .catch(() => {})
    .finally(() => foregroundReads.delete(host.serverId));
}

function refreshHostById(serverId: string, force = true): void {
  const knownHost = getKnownHostSummary(serverId);
  if (knownHost && knownHost.status !== "online") {
    return;
  }
  if (!isHostSubscriptionUnsupported(serverId) && hasHostRpcBundle(serverId)) {
    void refreshHostInboxOnServer(serverId, force, HOST_SYNC_SOFT_TIMEOUT_MS).catch(() => {});
    return;
  }
  const slot = getHostInboxSlot(serverId);
  const label = knownHost?.label ?? slot?.snapshot?.hostLabel ?? serverId;
  void runHostFallbackScan({ serverId, label, status: "online" });
}

export interface CrossHostInboxState {
  workspaceActivityByHost: DerivedCrossHostInbox["workspaceActivityByHost"];
  rateLimitedAgentKeys: ReadonlySet<string>;
  pendingAnnotationAgentKeys: ReadonlySet<string>;
  items: InboxItem[];
  primaryReturnTarget: PrimaryReturnTarget | null;
  onlineHostLabels: Array<{ serverId: string; label: string }>;
  syncingHostLabels: string[];
  syncingHosts: SyncingHostNotice[];
  hostIssues: HostIssue[];
  hostStates: ReadonlyMap<string, DerivedHostState>;
  isLoading: boolean;
  isFetching: boolean;
  hasConnectingHosts: boolean;
  canRefreshOnlineHosts: boolean;
  refetch: () => void;
}

const LEGACY_SUBSCRIPTIONS = new Map<string, { count: number; release: () => void }>();

function attachLegacyHostInvalidation(host: PluginHostSummary): () => void {
  const existing = LEGACY_SUBSCRIPTIONS.get(host.serverId);
  if (existing) {
    existing.count += 1;
    return () => {
      existing.count -= 1;
      if (existing.count <= 0) {
        LEGACY_SUBSCRIPTIONS.delete(host.serverId);
        existing.release();
      }
    };
  }

  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribeDirectory: (() => void) | null = null;
  let unsubscribeUpdates: (() => void) | null = null;

  const schedule = () => {
    if (disposed || isHostSubscriptionActive(host.serverId)) return;
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      if (!disposed && !isHostSubscriptionActive(host.serverId)) {
        desktopDockBadge.notifyHostActivity();
        void runHostFallbackScan(host);
      }
    }, INVALIDATE_DEBOUNCE_MS);
  };

  const client = borrowClient(host.serverId);
  if (client) {
    unsubscribeUpdates = client.agents.subscribe(() => {
      schedule();
    });
    void client.agents
      .list({ subscribe: {}, includeBackground: true, page: { limit: 1 } })
      .then(({ subscription }) => {
        if (disposed) {
          void subscription.release().catch(() => {});
          return;
        }
        const stop = subscription.subscribe({ snapshot: schedule, update: schedule });
        unsubscribeDirectory = () => {
          stop();
          void subscription.release().catch(() => {});
        };
      })
      .catch(() => {});
  }

  const backstop = setInterval(() => {
    if (!disposed && focusManager.isFocused() && !isHostSubscriptionActive(host.serverId)) {
      void runHostFallbackScan(host);
    }
  }, LEGACY_BACKSTOP_REFETCH_MS);

  const entry = {
    count: 1,
    release: () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      clearInterval(backstop);
      unsubscribeDirectory?.();
      unsubscribeUpdates?.();
    },
  };
  LEGACY_SUBSCRIPTIONS.set(host.serverId, entry);

  return () => {
    entry.count -= 1;
    if (entry.count <= 0) {
      LEGACY_SUBSCRIPTIONS.delete(host.serverId);
      entry.release();
    }
  };
}

export function useCrossHostInbox(): CrossHostInboxState {
  const hosts = useHosts();
  const inactiveHosts = useRef(new Set<string>());
  const localVersion = useSyncExternalStore(
    subscribeLocalStore,
    getLocalStoreVersion,
    getLocalStoreVersion,
  );
  const storeVersion = useSyncExternalStore(
    subscribeCrossHostStore,
    getCrossHostStoreVersion,
    getCrossHostStoreVersion,
  );

  const onlineHosts = useMemo(
    () =>
      hosts
        .filter((host) => host.status === "online")
        .slice()
        .sort((a, b) => a.serverId.localeCompare(b.serverId)),
    [hosts],
  );

  const hostSyncKey = useMemo(() => {
    void storeVersion;
    return onlineHosts
      .map((host) => {
        const slot = getHostInboxSlot(host.serverId);
        const unsupported = isHostSubscriptionUnsupported(host.serverId) ? "u" : "s";
        const active = isHostSubscriptionActive(host.serverId) ? "a" : "i";
        const phase = slot?.phase ?? "none";
        const freshness = slot?.snapshotFreshness ?? (slot?.snapshot ? "legacy" : "none");
        return `on:${host.serverId}:${unsupported}:${active}:${phase}:${freshness}`;
      })
      .join("|");
  }, [onlineHosts, storeVersion]);

  useEffect(() => desktopDockBadge.attach(), []);
  useEffect(() => attachWebInboxCacheLifecycle(webInboxCacheStorageAdapter), []);

  // Child notification effects can request the new online installation in this same commit.
  useLayoutEffect(() => {
    syncKnownHostSummaries(hosts);
  }, [hosts]);

  useEffect(() => {
    return focusManager.subscribe((focused) => {
      if (!focused) return;
      for (const host of onlineHosts) refreshForegroundHost(host);
    });
  }, [onlineHosts]);

  useEffect(() => {
    const nowMs = Date.now();
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const cleanups: Array<() => void> = [];

    const previousInactive = inactiveHosts.current;
    inactiveHosts.current = new Set();
    for (const host of onlineHosts) {
      ensureHostSubscription(host.serverId);
      const slot = getHostInboxSlot(host.serverId);
      const unsupported = isHostSubscriptionUnsupported(host.serverId);

      if (unsupported) {
        if (!slot || slot.phase === "cached" || (slot.source !== "fallback" && slot.phase !== "ready")) {
          void runHostFallbackScan(host);
        }
        cleanups.push(attachLegacyHostInvalidation(host));
        continue;
      }

      if (!slot || slot.phase === "cached") {
        markHostSyncing(host.serverId, "subscription", nowMs);
      }

      if (!isHostSubscriptionActive(host.serverId)) {
        inactiveHosts.current.add(host.serverId);
        if (slot?.phase === "ready" && !previousInactive.has(host.serverId)) {
          void refreshHostInboxOnServer(host.serverId, false, HOST_SYNC_SOFT_TIMEOUT_MS).catch(
            () => {},
          );
        }
      }

      const activeSlot = getHostInboxSlot(host.serverId);
      const activeIsLive =
        activeSlot?.snapshotFreshness === "live" ||
        (activeSlot?.phase === "ready" && activeSlot.snapshotFreshness !== "cached");
      if (activeSlot && activeSlot.phase === "syncing" && !activeIsLive) {
        const elapsed = Math.max(0, nowMs - activeSlot.startedAtMs);
        const fallbackDelay = Math.max(0, FALLBACK_GRACE_MS - elapsed);
        const softTimeoutDelay = Math.max(0, HOST_SYNC_SOFT_TIMEOUT_MS - elapsed);

        timers.push(
          setTimeout(() => {
            const latest = getHostInboxSlot(host.serverId);
            if (latest?.phase === "ready" && latest.snapshotFreshness !== "cached") return;
            if (isHostSubscriptionUnsupported(host.serverId) || !hasHostRpcBundle(host.serverId)) {
              void runHostFallbackScan(host);
            } else {
              void refreshHostSlot(host, false);
            }
          }, fallbackDelay),
        );

        timers.push(
          setTimeout(() => {
            const latest = getHostInboxSlot(host.serverId);
            if (!latest || (latest.phase === "syncing" && latest.snapshotFreshness !== "live")) {
              markHostSyncTimeout(host.serverId);
            }
          }, softTimeoutDelay),
        );
      }
    }

    return () => {
      for (const timer of timers) clearTimeout(timer);
      for (const cleanup of cleanups) cleanup();
    };
  }, [hostSyncKey, onlineHosts]);

  useEffect(() => {
    void syncPendingReportReads();
  }, [storeVersion]);

  const derived = useMemo(() => {
    void storeVersion;
    return deriveCrossHostInboxView({
      hosts,
      slots: getAllHostInboxSlots(),
      settledAt: getSettledAtMap(),
      dismissedAgents: getDismissedAgentsMap(),
      pendingReadOps: getPendingReadOpsMap(),
    });
  }, [hosts, storeVersion]);

  const secretItems = useCrossHostSecretInboxItems();
  const goalConfirmItems = useCrossHostGoalConfirmInboxItems();

  const visibleItems = useMemo(() => {
    void localVersion;
    const nowMs = Date.now();
    const filteredBase = derived.items.filter((item) => {
      const isLiveHost = derived.hostStates.get(item.serverId)?.canMutate === true;
      if (
        isLocallySuppressed(dismissedFingerprints, item, isLiveHost, nowMs) ||
        isLocallySuppressed(optimisticHandledFingerprints, item, isLiveHost, nowMs)
      ) {
        return false;
      }
      if (item.kind === "text-question") {
        // Suppress same-turn duplicate plain-text question when a dedicated goal-confirm card is live.
        if (
          goalConfirmItems.some(
            (gc) =>
              gc.serverId === item.serverId &&
              gc.agentId === item.agentId &&
              item.askedAt >= gc.askedAt - 15_000 &&
              item.askedAt <= gc.askedAt + 10 * 60_000,
          )
        ) {
          return false;
        }
        const suppressedUntil = optimisticDismissedAgents.get(
          agentSuppressionKey(item.serverId, item.agentId),
        );
        if (
          suppressedUntil !== undefined &&
          item.askedAt <= suppressedUntil &&
          (!isLiveHost || nowMs - suppressedUntil <= LIVE_SETTLEMENT_GRACE_MS)
        ) {
          return false;
        }
      }
      return true;
    });
    if (secretItems.length === 0 && goalConfirmItems.length === 0) return filteredBase;
    return sortInboxItems([...secretItems, ...goalConfirmItems, ...filteredBase]);
  }, [derived.items, derived.hostStates, localVersion, secretItems, goalConfirmItems]);

  useEffect(() => {
    const nowMs = Date.now();
    let earliestRemainingMs = Number.POSITIVE_INFINITY;
    let pruned = false;
    for (const item of derived.items) {
      const isLiveHost = derived.hostStates.get(item.serverId)?.canMutate === true;
      if (!isLiveHost) continue;
      for (const map of [dismissedFingerprints, optimisticHandledFingerprints]) {
        const ts = map.get(item.fingerprint);
        if (ts === undefined) continue;
        const reopenedMs =
          item.kind === "structured-question"
            ? parseMetadataTimestampMs(item.cardData.reopenedAt)
            : 0;
        if ((reopenedMs > 0 && reopenedMs >= ts) || nowMs - ts > LIVE_SETTLEMENT_GRACE_MS) {
          map.delete(item.fingerprint);
          pruned = true;
        } else {
          const remaining = ts + LIVE_SETTLEMENT_GRACE_MS - nowMs;
          if (remaining > 0 && remaining < earliestRemainingMs) {
            earliestRemainingMs = remaining;
          }
        }
      }
      if (item.kind === "text-question") {
        const key = agentSuppressionKey(item.serverId, item.agentId);
        const ts = optimisticDismissedAgents.get(key);
        if (ts !== undefined && item.askedAt <= ts) {
          if (nowMs - ts > LIVE_SETTLEMENT_GRACE_MS) {
            optimisticDismissedAgents.delete(key);
            pruned = true;
          } else {
            const remaining = ts + LIVE_SETTLEMENT_GRACE_MS - nowMs;
            if (remaining > 0 && remaining < earliestRemainingMs) {
              earliestRemainingMs = remaining;
            }
          }
        }
      }
    }
    if (pruned) {
      notifyLocalStore();
      return;
    }
    if (!Number.isFinite(earliestRemainingMs)) return;
    const timer = setTimeout(() => {
      notifyLocalStore();
    }, Math.max(20, Math.ceil(earliestRemainingMs) + 25));
    return () => clearTimeout(timer);
  }, [derived.items, derived.hostStates, localVersion]);

  const { blockingCount } = useMemo(
    () => partitionInboxAttentionCounts(visibleItems),
    [visibleItems],
  );

  useEffect(() => {
    if (derived.isLoading && visibleItems.length === 0) return;
    desktopDockBadge.setInboxCount(blockingCount);
  }, [derived.isLoading, visibleItems.length, blockingCount]);

  useEffect(() => {
    if (storeVersion > 0) {
      desktopDockBadge.notifyHostActivity();
    }
  }, [storeVersion]);

  const refetch = useCallback(() => {
    timelineScanCache.clear();
    clearScheduleMetaCache();
    for (const host of onlineHosts) {
      void refreshHostSlot(host, true);
      void refreshHostSecretSnapshot(host.serverId, false);
    }
  }, [onlineHosts]);

  return {
    items: visibleItems,
    primaryReturnTarget: derived.primaryReturnTarget,
    onlineHostLabels: derived.onlineHostLabels,
    syncingHostLabels: derived.syncingHostLabels,
    syncingHosts: derived.syncingHosts,
    hostIssues: derived.hostIssues,
    hostStates: derived.hostStates,
    workspaceActivityByHost: derived.workspaceActivityByHost,
    rateLimitedAgentKeys: derived.rateLimitedAgentKeys,
    pendingAnnotationAgentKeys: derived.pendingAnnotationAgentKeys,
    isLoading: derived.isLoading && visibleItems.length === 0,
    isFetching: derived.isFetching,
    hasConnectingHosts: derived.hasConnectingHosts,
    canRefreshOnlineHosts: derived.canRefreshOnlineHosts,
    refetch,
  };
}

function trimText(value: string, maxLen: number): string {
  const cleaned = value.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

function buildHistoryRecords(params: {
  item: PersistedInboxItem;
  action: InboxHistoryAction;
  responseText?: string;
  responsePreview?: string;
  replyAtIso?: string;
  handledAtMs?: number;
  answers?: Record<string, HistoryQuestionAnswer>;
}): {
  metadataRecord: Record<string, MetadataJsonValue>;
  ledgerRecord: HistoryLedgerRecord;
} {
  const handledAtMs = params.handledAtMs || Date.now();
  const handledAt = new Date(handledAtMs).toISOString();
  const title = trimText(params.item.agentTitle, 120);
  const summary = trimText(
    params.item.kind === "report"
      ? params.item.summary
      : params.item.kind === "permission"
        ? params.item.description || params.item.inputPreview || params.item.requestTitle
        : params.item.kind === "error"
          ? params.item.errorMessage
          : summarizeQuestionTitle(
              params.item.questions[0]
                ? stripQuestionNumberPrefix(
                    params.item.questions[0].title,
                    params.item.questions[0].number,
                  )
                : "已回复",
            ),
    180,
  );

  const responseText = (params.responseText ?? params.responsePreview ?? "").trim();
  const responsePreview = trimHistoryPreview(params.responsePreview ?? responseText);

  let contextText = "";
  let askedPromptText = "";
  let questions: QuestionInboxItem["questions"] | undefined;
  let answers: Record<string, HistoryQuestionAnswer> | undefined;
  let cardId: string | undefined;
  let errorFailureKind: FailureKind | undefined;

  if (
    params.item.kind === "structured-question" ||
    params.item.kind === "text-question" ||
    params.item.kind === "native-question"
  ) {
    questions = params.item.questions;
    contextText = params.item.precedingContext.trim();
    askedPromptText = formatQuestionSnapshotMarkdown(params.item);
    if (params.item.kind === "structured-question") {
      cardId = params.item.cardId;
    } else if (params.item.kind === "native-question") {
      cardId = params.item.requestId;
    }
    const resolvedAnswers =
      params.answers && Object.keys(params.answers).length > 0
        ? params.answers
        : responseText
          ? inferHistoryAnswersFromResponseText(params.item.questions, responseText)
          : undefined;
    if (resolvedAnswers && Object.keys(resolvedAnswers).length > 0) {
      answers = resolvedAnswers;
    }
  } else if (params.item.kind === "permission") {
    cardId = params.item.requestId;
    const lines = [`**待审批：${params.item.requestTitle}**`];
    if (params.item.description) lines.push(params.item.description);
    if (params.item.inputPreview) lines.push(`\`\`\`\n${params.item.inputPreview}\n\`\`\``);
    askedPromptText = lines.join("\n\n");
  } else if (params.item.kind === "error") {
    const rateLimited = isRateLimitErrorItem(params.item);
    errorFailureKind = rateLimited ? "rate_limit" : "error";
    askedPromptText = `${rateLimited ? "**额度受限**" : "**执行出错**"}\n\n${params.item.errorMessage}`;
  } else if (params.item.kind === "report") {
    askedPromptText = params.item.replyText.slice(0, 16_000);
  }

  const deterministicAnchor =
    cardId ||
    params.replyAtIso ||
    (params.item.kind === "text-question" && params.item.askedAt > 0
      ? new Date(params.item.askedAt).toISOString()
      : params.item.kind === "error" && params.item.occurredAtIso
        ? params.item.occurredAtIso
        : String(handledAtMs));

  const openedAt =
    params.item.kind === "structured-question"
      ? cardOpenedAt(params.item.cardData)
      : params.item.kind === "text-question" && params.item.askedAt > 0
        ? new Date(params.item.askedAt).toISOString()
        : undefined;

  const metadataRecord: Record<string, MetadataJsonValue> = {
    kind: params.item.kind,
    ...(errorFailureKind ? { failureKind: errorFailureKind } : {}),
    action: params.action,
    handledAt,
    title,
    projectKey: params.item.projectKey,
    projectLabel: params.item.projectLabel,
    summary,
    isBot: params.item.isBot,
    scheduleId: params.item.scheduleId,
    ...(params.replyAtIso ? { replyAtIso: params.replyAtIso } : {}),
    ...(openedAt ? { openedAt } : {}),
    ...(responsePreview ? { responsePreview } : {}),
    ...(responseText ? { responseText: responseText.slice(0, 4000) } : {}),
    ...(contextText ? { contextText: contextText.slice(0, 2400) } : {}),
    ...(askedPromptText ? { askedPromptText } : {}),
    ...(questions && questions.length > 0
      ? { questions: questions as unknown as MetadataJsonValue }
      : {}),
    ...(answers ? { answers: answers as unknown as MetadataJsonValue } : {}),
    ...(cardId ? { cardId } : {}),
  };

  const ledgerRecord = normalizeHistoryLedgerRecord({
    id: `${params.item.agentId}:${deterministicAnchor}:${params.action}`,
    agentId: params.item.agentId,
    workspaceId: params.item.workspaceId,
    provider: params.item.provider,
    kind: params.item.kind,
    ...(errorFailureKind ? { failureKind: errorFailureKind } : {}),
    action: params.action,
    handledAtMs,
    replyAtIso: params.replyAtIso ?? null,
    title,
    projectKey: params.item.projectKey,
    projectLabel: params.item.projectLabel,
    summary,
    responsePreview,
    responseText: responseText.slice(0, 16_000),
    contextText: contextText.slice(0, 8_000),
    askedPromptText: askedPromptText.slice(0, 16_000),
    ...(questions && questions.length > 0 ? { questions } : {}),
    ...(answers ? { answers } : {}),
    ...(cardId ? { cardId } : {}),
    ...(openedAt ? { openedAt } : {}),
    isBot: params.item.isBot,
    scheduleId: params.item.scheduleId,
  });

  return { metadataRecord, ledgerRecord };
}

const VALID_HISTORY_KINDS = new Set<string>([
  "structured-question",
  "text-question",
  "native-question",
  "permission",
  "error",
  "report",
]);

function parseHistoryRecord(raw: unknown): InboxHistoryMetadataRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const kind = typeof obj.kind === "string" ? obj.kind : "";
  const action = typeof obj.action === "string" ? obj.action : "";
  const handledAt = typeof obj.handledAt === "string" ? obj.handledAt : "";
  if (!VALID_HISTORY_KINDS.has(kind) || !isValidHistoryAction(action) || !handledAt) {
    return null;
  }

  let questions: InboxHistoryMetadataRecord["questions"];
  if (Array.isArray(obj.questions)) {
    const parsedQuestions = obj.questions
      .map((q) => historyQuestionSchema.safeParse(q))
      .filter((r) => r.success)
      .map((r) => r.data);
    if (parsedQuestions.length > 0) {
      questions = parsedQuestions.map((q, idx) => {
        const displayNumber = q.number ?? (parsedQuestions.length > 1 ? idx + 1 : null);
        return {
          ...q,
          title: stripQuestionNumberPrefix(q.title, displayNumber),
          options: q.options.map((opt) => ({
            ...opt,
            label: stripOptionLetterPrefix(opt.label, opt.letter),
          })),
        };
      });
    }
  }

  let answers: InboxHistoryMetadataRecord["answers"];
  if (obj.answers && typeof obj.answers === "object" && !Array.isArray(obj.answers)) {
    const parsedAnswers: Record<string, HistoryQuestionAnswer> = {};
    for (const [k, v] of Object.entries(obj.answers as Record<string, unknown>)) {
      const checked = historyQuestionAnswerSchema.safeParse(v);
      if (checked.success) parsedAnswers[k] = checked.data;
    }
    if (Object.keys(parsedAnswers).length > 0) answers = parsedAnswers;
  }

  const failureKind: FailureKind | undefined =
    obj.failureKind === "rate_limit" || obj.failureKind === "error" ? obj.failureKind : undefined;

  const parsedSpinOffTopic = askCardSpinOffTopicSchema.safeParse(obj.spinOffTopic);
  const parsedSpinOffDispatch = askCardSpinOffDispatchSchema.safeParse(obj.spinOffDispatch);

  return {
    kind: kind as PersistedInboxItemKind,
    ...(failureKind ? { failureKind } : {}),
    action,
    handledAt,
    ...(typeof obj.replyAtIso === "string" ? { replyAtIso: obj.replyAtIso } : {}),
    title: typeof obj.title === "string" ? obj.title : "",
    projectKey: typeof obj.projectKey === "string" ? obj.projectKey : "other",
    projectLabel: typeof obj.projectLabel === "string" ? obj.projectLabel : "其他",
    summary:
      typeof obj.summary === "string"
        ? questions?.[0]
          ? stripQuestionNumberPrefix(obj.summary, questions[0].number ?? 1)
          : obj.summary
        : "",
    ...(typeof obj.responsePreview === "string"
      ? { responsePreview: dedupeAnswerDisplayPrefixes(obj.responsePreview) }
      : {}),
    ...(typeof obj.responseText === "string" ? { responseText: obj.responseText } : {}),
    ...(typeof obj.contextText === "string" ? { contextText: obj.contextText } : {}),
    ...(typeof obj.askedPromptText === "string" ? { askedPromptText: obj.askedPromptText } : {}),
    ...(questions ? { questions } : {}),
    ...(answers ? { answers } : {}),
    ...(typeof obj.cardId === "string" && obj.cardId.trim() ? { cardId: obj.cardId.trim() } : {}),
    ...(typeof obj.openedAt === "string" && obj.openedAt.trim()
      ? { openedAt: obj.openedAt.trim() }
      : {}),
    ...(parsedSpinOffTopic.success ? { spinOffTopic: parsedSpinOffTopic.data } : {}),
    ...(parsedSpinOffDispatch.success ? { spinOffDispatch: parsedSpinOffDispatch.data } : {}),
    isBot: obj.isBot === true,
    scheduleId: typeof obj.scheduleId === "string" ? obj.scheduleId : null,
  };
}

function buildNativeResponsePreview(item: NativeQuestionInboxItem, draft: InboxAnswerDraft): string {
  const parts: string[] = [];
  for (let i = 0; i < item.questions.length; i++) {
    const q = item.questions[i]!;
    const value = resolveNativeAnswerValue(q, draft);
    if (value) {
      parts.push(item.questions.length > 1 ? `${i + 1}. ${value}` : value);
    }
  }
  return parts.join(" · ");
}

export async function fetchHostHistoryEntries(
  host: PluginHostSummary,
  options: { client?: PaseoApi | null } = {},
): Promise<InboxHistoryEntry[]> {
  const client = options.client !== undefined ? options.client : borrowClient(host.serverId);
  const nowMs = Date.now();
  const deadlineMs = nowMs + HISTORY_HOST_TIMEOUT_MS;
  const hostDisplay = getKnownHostDisplayLabel(host.serverId, host.label);

  const [ledgerSnapshot, agentListResult, scheduleMap] = await Promise.all([
    fetchHostHistoryLedger(host.serverId, { rpcTimeoutMs: HISTORY_HOST_TIMEOUT_MS }).catch(
      () => null,
    ),
    client
      ? withSoftTimeout(
          client.agents.list({
            includeBackground: true,
            filter: { includeArchived: true },
            sort: [{ key: "updated_at", direction: "desc" }],
            page: { limit: PAGE_LIMIT },
          }),
          HISTORY_HOST_TIMEOUT_MS,
        ).catch(() => null)
      : Promise.resolve(null),
    fetchHostScheduleMap(host.serverId).catch(() => new Map<string, ClientScheduleMeta>()),
  ]);

  if (ledgerSnapshot?.supportsDecisionFeedback === true) {
    markHostDecisionFeedbackSupported(host.serverId, true);
  }
  if (ledgerSnapshot?.supportsPerQuestionFeedback === true) {
    markHostPerQuestionFeedbackSupported(host.serverId, true);
  }
  const effectiveHostLabel = ledgerSnapshot?.hostLabel || hostDisplay;
  const archivedByAgentId = new Map<string, boolean>();
  const isBotByAgentId = new Map<string, boolean>();
  const rawHistoryRows: Array<{
    entry: InboxHistoryEntry;
    needsTimelineResolve: boolean;
    agent: PaseoAgent;
    projectName: string | null;
    workspaceName: string | null;
    bot: BotIdentity | null;
    scheduleName?: string;
  }> = [];

  for (const row of agentListResult?.entries ?? []) {
    const agent = row.agent;
    archivedByAgentId.set(agent.id, Boolean(agent.archivedAt));
    const bot = residentBot(agent);
    isBotByAgentId.set(agent.id, bot !== null);
    if (isHiddenHelperAgent(agent)) continue;
    const meta = getAgentMetadata(agent);
    const record = parseHistoryRecord(meta?.[HISTORY_METADATA_KEY]);
    const readAtIso =
      typeof meta?.[READ_AT_METADATA_KEY] === "string"
        ? (meta[READ_AT_METADATA_KEY] as string)
        : null;
    const readAtMs = parseIsoMs(readAtIso);

    if (!record && readAtMs <= 0) continue;

    const handledAtMs = record ? parseIsoMs(record.handledAt) : readAtMs;
    if (handledAtMs <= 0 || nowMs - handledAtMs > HISTORY_WINDOW_MS) continue;

    const scheduleId = record?.scheduleId ?? extractScheduleId(agent.labels);
    const scheduleName = scheduleId ? scheduleMap.get(scheduleId)?.name : undefined;
    const rawTitle = agent.title?.trim() || row.project?.workspaceName?.trim() || agent.id.slice(0, 8);
    const fallbackTitle = resolveScheduledDisplayTitle({ rawTitle, scheduleName });
    const fallbackProject = classifyBusinessProject({
      cwd: agent.cwd,
      projectName: row.project?.projectName,
      workspaceTitle: row.project?.workspaceName,
      agentTitle: fallbackTitle,
      bot,
    });

    const resolvedTitle =
      record?.title && !isTruncatedPromptTitle(record.title) ? record.title : fallbackTitle;

    rawHistoryRows.push({
      needsTimelineResolve: isTruncatedPromptTitle(resolvedTitle),
      agent,
      projectName: row.project?.projectName ?? null,
      workspaceName: row.project?.workspaceName ?? null,
      bot,
      scheduleName,
      entry: {
        id: record?.cardId
          ? `${host.serverId}:${agent.id}:${record.cardId}:${record.action}`
          : `${host.serverId}:${agent.id}:${handledAtMs}`,
        serverId: host.serverId,
        hostLabel: effectiveHostLabel,
        agentId: agent.id,
        workspaceId: agent.workspaceId ?? null,
        provider: agent.provider,
        kind: record ? record.kind : "report",
        ...(record?.failureKind ? { failureKind: record.failureKind } : {}),
        action: record ? record.action : "read",
        handledAtMs,
        replyAtIso: record?.replyAtIso ?? readAtIso,
        title: resolvedTitle,
        projectKey: record?.projectKey || fallbackProject.key,
        projectLabel: record?.projectLabel || fallbackProject.label,
        summary: record?.summary || (readAtIso ? "已标为已读的定时汇报" : ""),
        responsePreview: record?.responsePreview ?? "",
        responseText: record?.responseText ?? record?.responsePreview ?? "",
        contextText: record?.contextText ?? "",
        askedPromptText: record?.askedPromptText ?? "",
        ...(record?.questions ? { questions: record.questions } : {}),
        ...(record?.answers ? { answers: record.answers } : {}),
        ...(record?.cardId ? { cardId: record.cardId } : {}),
        ...(record?.openedAt ? { openedAt: record.openedAt } : {}),
        ...(record?.spinOffTopic ? { spinOffTopic: record.spinOffTopic } : {}),
        ...(record?.spinOffDispatch ? { spinOffDispatch: record.spinOffDispatch } : {}),
        isBot: bot !== null,
        scheduleId,
        archived: Boolean(agent.archivedAt),
      },
    });
  }

  const ledgerEntries: InboxHistoryEntry[] = (ledgerSnapshot?.entries ?? []).map((rec) => ({
    id: `${host.serverId}:${rec.id}`,
    ledgerEntryId: rec.id,
    serverId: host.serverId,
    hostLabel: effectiveHostLabel,
    agentId: rec.agentId,
    workspaceId: rec.workspaceId,
    provider: rec.provider,
    kind: rec.kind,
    ...(rec.failureKind ? { failureKind: rec.failureKind } : {}),
    action: rec.action,
    handledAtMs: rec.handledAtMs,
    replyAtIso: rec.replyAtIso,
    title: rec.title,
    projectKey: rec.projectKey,
    projectLabel: rec.projectLabel,
    summary: rec.summary,
    responsePreview: rec.responsePreview || trimHistoryPreview(rec.responseText),
    responseText: rec.responseText || rec.responsePreview,
    contextText: rec.contextText,
    askedPromptText: rec.askedPromptText,
    ...(rec.questions ? { questions: rec.questions } : {}),
    ...(rec.answers ? { answers: rec.answers } : {}),
    ...(rec.cardId ? { cardId: rec.cardId } : {}),
    ...(rec.openedAt ? { openedAt: rec.openedAt } : {}),
    ...(rec.decisionFeedback !== undefined ? { decisionFeedback: rec.decisionFeedback } : {}),
    ...(rec.decisionFeedbackVersion !== undefined
      ? { decisionFeedbackVersion: rec.decisionFeedbackVersion }
      : {}),
    ...(rec.questionFeedback ? { questionFeedback: rec.questionFeedback } : {}),
    ...(rec.spinOffTopic ? { spinOffTopic: rec.spinOffTopic } : {}),
    ...(rec.spinOffDispatch ? { spinOffDispatch: rec.spinOffDispatch } : {}),
    isBot: isBotByAgentId.get(rec.agentId) ?? rec.isBot,
    scheduleId: rec.scheduleId,
    archived: archivedByAgentId.get(rec.agentId) ?? false,
  }));

  // The ledger owns titles, projects and summaries for matched events. Only surviving
  // legacy rows can use those fields from a timeline, even if both records have feedback.
  const merged = mergeHostHistoryEntries({
    ledgerEntries,
    legacyEntries: rawHistoryRows.map(({ entry }) => entry),
    archivedByAgentId,
  });
  if (!client) return merged;
  const unresolved = new Map(
    rawHistoryRows.filter((row) => row.needsTimelineResolve).map((row) => [row.entry.id, row]),
  );
  if (!unresolved.size) return merged;
  return runWithConcurrency(merged, TIMELINE_CONCURRENCY, async (entry) => {
    const itemRow = unresolved.get(entry.id);
    if (!itemRow || entry.ledgerEntryId !== undefined) return entry;
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) return entry;
    try {
      const tail = await withSoftTimeout(
        fetchSlimTailTimeline(client.agents.ref(itemRow.agent.id)),
        remainingMs,
      );
      if (!tail) return entry;
      const rows = tail.rows;
      const firstPrompt = rows.find(
        (r) =>
          r.item.type === "user_message" &&
          typeof r.item.text === "string" &&
          !isCompactionUserMessage(r.item),
      )?.item.text;
      const promptText = typeof firstPrompt === "string" ? firstPrompt : "";
      let latestAssistant = "";
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i]!;
        if (
          r.item.type === "assistant_message" &&
          typeof r.item.text === "string" &&
          r.item.text.trim() &&
          !isSystemEnvelope(r.item.text)
        ) {
          latestAssistant = r.item.text;
          break;
        }
      }
      const blocks = latestAssistant ? parseReportBlocks(latestAssistant) : [];
      const title = resolveScheduledDisplayTitle({
        rawTitle: entry.title,
        scheduleName: itemRow.scheduleName,
        blocks,
      });
      const project = classifyBusinessProject({
        cwd: itemRow.agent.cwd,
        projectName: itemRow.projectName,
        workspaceTitle:
          itemRow.workspaceName && !isTruncatedPromptTitle(itemRow.workspaceName)
            ? itemRow.workspaceName
            : null,
        agentTitle: title,
        bot: itemRow.bot,
        promptText,
        contentPreview: latestAssistant,
      });
      const summary =
        entry.summary && entry.summary !== "已标为已读的定时汇报"
          ? entry.summary
          : blocks.length > 0
            ? summarizeReport(blocks, latestAssistant)
            : entry.summary;
      return {
        ...entry,
        title,
        projectKey: project.key,
        projectLabel: project.label,
        summary,
      };
    } catch {
      return entry;
    }
  });
}

export interface InboxHistoryState {
  entries: InboxHistoryEntry[];
  isLoading: boolean;
  isFetching: boolean;
  refetch: () => void;
}

export function deriveInboxHistoryLoading(params: {
  readonly enabled: boolean;
  readonly entryCount: number;
  readonly queryStates: ReadonlyArray<{ readonly isPending: boolean }>;
}): boolean {
  if (!params.enabled || params.entryCount > 0 || params.queryStates.length === 0) {
    return false;
  }
  const anyPending = params.queryStates.some((q) => q.isPending);
  const anyResolved = params.queryStates.some((q) => !q.isPending);
  return !anyResolved && anyPending;
}

export function useInboxHistory(enabled: boolean): InboxHistoryState {
  const hosts = useHosts();
  const onlineHosts = useMemo(
    () =>
      hosts
        .filter((host) => host.status === "online")
        .slice()
        .sort((a, b) => a.serverId.localeCompare(b.serverId)),
    [hosts],
  );

  const queries = useQueries({
    queries: onlineHosts.map((host) => ({
      queryKey: ["paseo-ask-inbox", "history", host.serverId],
      enabled,
      staleTime: 0,
      retry: false,
      queryFn: () => fetchHostHistoryEntries(host).catch(() => [] as InboxHistoryEntry[]),
    })),
  });

  const entries = useMemo(() => {
    const merged: InboxHistoryEntry[] = [];
    for (const q of queries) {
      if (q.data) merged.push(...q.data);
    }
    return merged.sort((a, b) => b.handledAtMs - a.handledAtMs).slice(0, HISTORY_MAX_ITEMS);
  }, [queries]);

  const anyFetching = queries.some((q) => q.isFetching);

  const refetch = useCallback(() => {
    for (const q of queries) {
      void q.refetch();
    }
  }, [queries]);

  return {
    entries,
    isLoading: deriveInboxHistoryLoading({
      enabled,
      entryCount: entries.length,
      queryStates: queries,
    }),
    isFetching: anyFetching,
    refetch,
  };
}

export async function fetchAgentHistoryContent(
  entry: InboxHistoryEntry,
): Promise<ResolvedHistoryDetail | null> {
  const fallbackFromSnapshot = (): ResolvedHistoryDetail | null => {
    if (!entry.askedPromptText && !(entry.questions && entry.questions.length > 0)) return null;
    return {
      askedText: entry.askedPromptText,
      userReplyText: entry.responseText || entry.responsePreview,
      followUpText: "",
      matchedOriginal: true,
      ...(entry.questions ? { recoveredQuestions: entry.questions } : {}),
      ...(entry.contextText ? { recoveredContext: entry.contextText } : {}),
    };
  };

  const client = borrowClient(entry.serverId);
  if (!client) return fallbackFromSnapshot();

  const timeline = client.agents.ref(entry.agentId).timeline;
  const firstPage = await withSoftTimeout(
    timeline.refetch({
      direction: "tail",
      limit: 60,
      projection: "projected",
      wholeTurns: false,
    }),
    HISTORY_HOST_TIMEOUT_MS,
  ).catch(() => null);
  if (!firstPage || firstPage.error || !Array.isArray(firstPage.entries)) {
    return fallbackFromSnapshot();
  }

  let combinedRows = firstPage.entries as unknown as ProjectedTimelineRow[];
  const resolveOpts = {
    kind: entry.kind,
    replyAtIso: entry.replyAtIso,
    handledAtMs: entry.handledAtMs,
    askedPromptText: entry.askedPromptText,
    cardId: entry.cardId,
  };
  let resolved = resolveHistoryDetailFromTimeline(combinedRows, resolveOpts);
  let cursor = firstPage.hasOlder ? firstPage.startCursor : null;

  for (let pageIndex = 0; pageIndex < 4 && cursor && (!resolved || !resolved.matchedOriginal); pageIndex++) {
    const olderPage = await withSoftTimeout(
      timeline.refetch({
        direction: "before",
        cursor,
        limit: 80,
        projection: "projected",
        wholeTurns: false,
      }),
      HISTORY_HOST_TIMEOUT_MS,
    ).catch(() => null);
    if (!olderPage || olderPage.error || !Array.isArray(olderPage.entries) || olderPage.entries.length === 0) {
      break;
    }
    const olderRows = olderPage.entries as unknown as ProjectedTimelineRow[];
    combinedRows = [...olderRows, ...combinedRows];
    resolved = resolveHistoryDetailFromTimeline(combinedRows, resolveOpts);
    cursor = olderPage.hasOlder ? olderPage.startCursor : null;
  }

  return resolved ?? fallbackFromSnapshot();
}

export async function markHistoryReportUnread(entry: InboxHistoryEntry): Promise<void> {
  assertHostOnlineForMutation(entry.serverId, entry.hostLabel);
  const client = borrowClient(entry.serverId);
  if (!client) {
    throw new Error(`主机 ${entry.hostLabel} 当前不可达`);
  }
  const handle = client.agents.ref(entry.agentId);
  await handle.setMetadata({ [READ_AT_METADATA_KEY]: null });

  const prefix = `report:${entry.serverId}:${entry.agentId}:`;
  for (const fp of Array.from(optimisticHandledFingerprints.keys())) {
    if (fp.startsWith(prefix)) optimisticHandledFingerprints.delete(fp);
  }
  for (const fp of Array.from(dismissedFingerprints.keys())) {
    if (fp.startsWith(prefix)) dismissedFingerprints.delete(fp);
  }
  clearSettledInboxItems({
    serverId: entry.serverId,
    fingerprintPrefixes: [prefix],
  });
  timelineScanCache.delete(`${entry.serverId}/${entry.agentId}`);
  notifyLocalStore();
  refreshHostById(entry.serverId, true);
}

const ANSWER_RECEIPT_TIMEOUT_MS = 15_000;
const unknownReceiptMessage = "尚未确认是否送达，已保留原答。请查看会话，避免重复发送。";

// Inline, popover and inbox can display the same question at once, even from different installations.
const receiptKey = Symbol.for("paseo-ask-inbox.pendingAnswerReceipts");
const receipts = ((globalThis as typeof globalThis & {
  [receiptKey]?: Map<string, "sending" | "unknown">;
})[receiptKey] ??= new Map<string, "sending" | "unknown">());
const attemptKey = Symbol.for("paseo-ask-inbox.pendingAnswerAttempts");
const receiptAttempts = ((globalThis as typeof globalThis & {
  [attemptKey]?: Map<string, symbol>;
})[attemptKey] ??= new Map<string, symbol>());

function extractSendRejectedMessage(error: unknown): string | null {
  const message = error instanceof Error ? error.message : String(error);
  const rejected = message.indexOf(ASK_INBOX_SEND_REJECTED);
  if (rejected < 0) return null;
  return message.slice(rejected + ASK_INBOX_SEND_REJECTED.length).trim() || "目标未接收回复，请重试";
}

async function awaitAnswerReceipt<T>(
  serverId: string,
  fingerprint: string,
  send: () => Promise<T>,
): Promise<T> {
  const prior = receipts.get(fingerprint);
  if (prior === "sending") throw new Error("正在发送，请稍候");
  if (prior === "unknown") {
    refreshHostById(serverId);
    throw new Error(unknownReceiptMessage);
  }
  const attempt = Symbol("answer-receipt");
  receipts.set(fingerprint, "sending");
  receiptAttempts.set(fingerprint, attempt);
  function finish(state: "clear" | "unknown") {
    if (receiptAttempts.get(fingerprint) !== attempt) return;
    receiptAttempts.delete(fingerprint);
    if (state === "unknown") receipts.set(fingerprint, "unknown");
    else receipts.delete(fingerprint);
  }

  const request = Promise.resolve().then(send);
  try {
    const result = await withSoftTimeout(request, ANSWER_RECEIPT_TIMEOUT_MS);
    finish("clear");
    return result;
  } catch (error) {
    const reason = extractSendRejectedMessage(error);
    if (reason !== null) {
      finish("clear");
      throw new Error(reason);
    }
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes(ASK_INBOX_RECEIPT_UNKNOWN) && !isConnectionOrTimeoutError(error)) {
      finish("clear");
      throw error;
    }
    if (message === "HOST_TIMEOUT") {
      // Only this attempt's eventual host response can release its soft-timeout lock.
      receipts.set(fingerprint, "unknown");
      void request.then(
        () => {
          finish("clear");
          refreshHostById(serverId, true);
        },
        lateError => finish(extractSendRejectedMessage(lateError) === null ? "unknown" : "clear"),
      );
    } else {
      finish("unknown");
    }
    refreshHostById(serverId);
    throw new Error(unknownReceiptMessage);
  }
}

async function respondToNativeQuestion(
  handle: ReturnType<PaseoApi["agents"]["ref"]>,
  item: NativeQuestionInboxItem,
  response: ReturnType<typeof buildNativePermissionAllowResponse>,
): Promise<void> {
  // respondToPermission only writes to the transport. Wait for the exact request to leave the host.
  let confirm!: () => void;
  const resolved = new Promise<void>(resolve => { confirm = resolve; });
  let finished = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const observe = (agent: PaseoAgent | undefined) => {
    if (!agent || agent.id !== item.agentId || agent.archivedAt || agent.status === "closed") return;
    if (!agent.pendingPermissions?.some(request => request.id === item.requestId)) {
      finished = true;
      confirm();
    }
  };
  const unsubscribe = handle.subscribe(update => {
    if (update.kind === "upsert") observe(update.agent);
  });
  // Borrowed handles need not have an agent directory subscription. Only reread this request.
  const verify = async (delayMs: number) => {
    const host = getKnownHostSummary(item.serverId);
    if (finished || (host && host.status !== "online")) return;
    const current = await handle.refresh().catch(() => null);
    observe(current?.agent);
    if (!finished) retry = setTimeout(() => void verify(Math.min(1_000, delayMs * 3)), delayMs);
  };
  try {
    const write = handle.respondToPermission({ requestId: item.requestId, response });
    await withSoftTimeout(write.then(() => {
      void verify(60);
      return resolved;
    }), HOST_SYNC_SOFT_TIMEOUT_MS);
  } finally {
    finished = true;
    if (retry !== undefined) clearTimeout(retry);
    unsubscribe();
  }
}

function refreshAfterAnswer(serverId: string): void {
  if (!isHostSubscriptionActive(serverId)) refreshHostById(serverId);
}

async function persistSubmittedDecisionFeedback(params: {
  readonly serverId: string;
  readonly agentId: string;
  readonly cardId?: string;
  readonly ledgerEntryId: string;
  readonly openedAt?: string;
  readonly settledAt?: string;
  readonly decisionFeedback?: DecisionFeedbackValue;
}): Promise<boolean | undefined> {
  if (params.decisionFeedback !== "skip_next_time") return undefined;
  try {
    const res = await setDecisionFeedbackOnHost(params.serverId, {
      agentId: params.agentId,
      ...(params.cardId ? { cardId: params.cardId } : {}),
      ledgerEntryId: params.ledgerEntryId,
      ...(params.openedAt ? { openedAt: params.openedAt } : {}),
      ...(params.settledAt ? { settledAt: params.settledAt } : {}),
      feedback: params.decisionFeedback,
      expectedVersion: 0,
      opId: createDecisionFeedbackOpId(),
    });
    if ((res.ok || res.conflict) && res.key) {
      applyLocalDecisionFeedbackRecord(params.serverId, {
        key: res.key,
        agentId: params.agentId,
        ...(params.cardId ? { cardId: params.cardId } : {}),
        ledgerEntryId: params.ledgerEntryId,
        ...(params.openedAt ? { openedAt: params.openedAt } : {}),
        ...(params.settledAt ? { settledAt: params.settledAt } : {}),
        feedback: res.feedback,
        version: res.version,
        updatedAtMs: res.updatedAtMs,
      });
    }
    return res.ok;
  } catch {
    return false;
  }
}

export async function toggleDecisionFeedbackOnHost(params: {
  readonly serverId: string;
  readonly hostLabel?: string;
  readonly agentId: string;
  readonly cardId?: string;
  readonly ledgerEntryId?: string;
  readonly openedAt?: string;
  readonly settledAt?: string;
  readonly nextFeedback: DecisionFeedbackValue | null;
  readonly expectedVersion?: number;
}): Promise<{
  readonly ok: boolean;
  readonly conflict?: boolean;
  readonly feedback: DecisionFeedbackValue | null;
  readonly version: number;
}> {
  assertHostOnlineForMutation(params.serverId, params.hostLabel);
  const res = await setDecisionFeedbackOnHost(params.serverId, {
    agentId: params.agentId,
    ...(params.cardId ? { cardId: params.cardId } : {}),
    ...(params.ledgerEntryId ? { ledgerEntryId: params.ledgerEntryId } : {}),
    ...(params.openedAt ? { openedAt: params.openedAt } : {}),
    ...(params.settledAt ? { settledAt: params.settledAt } : {}),
    feedback: params.nextFeedback,
    ...(params.expectedVersion !== undefined ? { expectedVersion: params.expectedVersion } : {}),
    opId: createDecisionFeedbackOpId(),
  });
  if ((res.ok || res.conflict) && res.key) {
    applyLocalDecisionFeedbackRecord(params.serverId, {
      key: res.key,
      agentId: params.agentId,
      ...(params.cardId ? { cardId: params.cardId } : {}),
      ...(params.ledgerEntryId ? { ledgerEntryId: params.ledgerEntryId } : {}),
      ...(params.openedAt ? { openedAt: params.openedAt } : {}),
      ...(params.settledAt ? { settledAt: params.settledAt } : {}),
      feedback: res.feedback,
      version: res.version,
      updatedAtMs: res.updatedAtMs,
    });
  }
  if (!res.ok && !res.conflict) {
    throw new Error(res.error || "保存标注失败");
  }
  return {
    ok: res.ok,
    ...(res.conflict ? { conflict: true } : {}),
    feedback: res.feedback,
    version: res.version,
  };
}

async function persistSubmittedQuestionFeedback(params: {
  readonly serverId: string;
  readonly agentId: string;
  readonly cardId?: string;
  readonly ledgerEntryId: string;
  readonly openedAt?: string;
  readonly settledAt?: string;
  readonly questions: readonly ParsedQuestion[];
  readonly answers?: Readonly<Record<string, HistoryQuestionAnswer>>;
  readonly questionFeedback?: Readonly<Record<string, DecisionFeedbackValue>>;
}): Promise<boolean | undefined> {
  const entries = Object.entries(params.questionFeedback ?? {}).filter(
    ([, val]) => val === "skip_next_time",
  );
  if (entries.length === 0) return undefined;
  if (!isHostPerQuestionFeedbackSupported(params.serverId)) return false;
  const items = entries.flatMap(([qId, val]) => {
    const qIdx = params.questions.findIndex((q) => q.id === qId);
    if (qIdx < 0) return [];
    const q = params.questions[qIdx]!;
    const chosenAnswer = formatChosenAnswerSnapshot(q, params.answers?.[q.id]);
    const cleanTitle = sanitizeFeedbackText(q.title, 240);
    return [
      {
        questionId: q.id,
        questionIndex: qIdx,
        ...(cleanTitle ? { questionTitle: cleanTitle } : {}),
        ...(chosenAnswer ? { chosenAnswer } : {}),
        feedback: val,
        expectedVersion: 0,
        opId: createDecisionFeedbackOpId(),
      },
    ];
  });
  if (items.length === 0) return undefined;
  try {
    const res = await setQuestionFeedbackOnHost(params.serverId, {
      agentId: params.agentId,
      ...(params.cardId ? { cardId: params.cardId } : {}),
      ledgerEntryId: params.ledgerEntryId,
      ...(params.openedAt ? { openedAt: params.openedAt } : {}),
      ...(params.settledAt ? { settledAt: params.settledAt } : {}),
      items,
    });
    for (const item of res.results) {
      if ((item.ok || item.conflict) && item.key) {
        const matched = items.find((it) => it.questionId === item.questionId);
        applyLocalDecisionFeedbackRecord(params.serverId, {
          key: item.key,
          ...(item.parentKey ? { parentKey: item.parentKey } : {}),
          agentId: params.agentId,
          ...(params.cardId ? { cardId: params.cardId } : {}),
          ledgerEntryId: params.ledgerEntryId,
          ...(params.openedAt ? { openedAt: params.openedAt } : {}),
          ...(params.settledAt ? { settledAt: params.settledAt } : {}),
          questionId: item.questionId,
          ...(matched?.questionIndex !== undefined ? { questionIndex: matched.questionIndex } : {}),
          ...(matched?.questionTitle ? { questionTitle: matched.questionTitle } : {}),
          ...(matched?.chosenAnswer ? { chosenAnswer: matched.chosenAnswer } : {}),
          feedback: item.feedback,
          version: item.version,
          updatedAtMs: item.updatedAtMs,
        });
      }
    }
    return res.ok;
  } catch {
    return false;
  }
}

export async function toggleQuestionDecisionFeedbackOnHost(params: {
  readonly serverId: string;
  readonly hostLabel?: string;
  readonly agentId: string;
  readonly cardId?: string;
  readonly ledgerEntryId?: string;
  readonly openedAt?: string;
  readonly settledAt?: string;
  readonly questionId: string;
  readonly questionIndex?: number;
  readonly questionTitle?: string;
  readonly chosenAnswer?: string;
  readonly nextFeedback: DecisionFeedbackValue | null;
  readonly expectedVersion?: number;
  readonly questionRecordActive?: boolean;
  readonly alsoRevokeLegacyCard?: { readonly expectedVersion: number };
}): Promise<{
  readonly ok: boolean;
  readonly conflict?: boolean;
  readonly feedback: DecisionFeedbackValue | null;
  readonly version: number;
}> {
  assertHostOnlineForMutation(params.serverId, params.hostLabel);
  const revokeOnlyLegacy =
    params.nextFeedback === null &&
    params.alsoRevokeLegacyCard !== undefined &&
    params.questionRecordActive === false;

  if (revokeOnlyLegacy) {
    return toggleDecisionFeedbackOnHost({
      serverId: params.serverId,
      hostLabel: params.hostLabel,
      agentId: params.agentId,
      cardId: params.cardId,
      ledgerEntryId: params.ledgerEntryId,
      openedAt: params.openedAt,
      settledAt: params.settledAt,
      nextFeedback: null,
      expectedVersion: params.alsoRevokeLegacyCard.expectedVersion,
    });
  }

  const cleanTitle = sanitizeFeedbackText(params.questionTitle, 240);
  const cleanAnswer = sanitizeFeedbackText(params.chosenAnswer, 240);
  const res = await setQuestionFeedbackOnHost(params.serverId, {
    agentId: params.agentId,
    ...(params.cardId ? { cardId: params.cardId } : {}),
    ...(params.ledgerEntryId ? { ledgerEntryId: params.ledgerEntryId } : {}),
    ...(params.openedAt ? { openedAt: params.openedAt } : {}),
    ...(params.settledAt ? { settledAt: params.settledAt } : {}),
    items: [
      {
        questionId: params.questionId,
        ...(params.questionIndex !== undefined ? { questionIndex: params.questionIndex } : {}),
        ...(cleanTitle ? { questionTitle: cleanTitle } : {}),
        ...(cleanAnswer ? { chosenAnswer: cleanAnswer } : {}),
        feedback: params.nextFeedback,
        ...(params.expectedVersion !== undefined
          ? { expectedVersion: params.expectedVersion }
          : {}),
        opId: createDecisionFeedbackOpId(),
      },
    ],
  });
  const first = res.results[0];
  if (first && (first.ok || first.conflict) && first.key) {
    applyLocalDecisionFeedbackRecord(params.serverId, {
      key: first.key,
      ...(first.parentKey ? { parentKey: first.parentKey } : {}),
      agentId: params.agentId,
      ...(params.cardId ? { cardId: params.cardId } : {}),
      ...(params.ledgerEntryId ? { ledgerEntryId: params.ledgerEntryId } : {}),
      ...(params.openedAt ? { openedAt: params.openedAt } : {}),
      ...(params.settledAt ? { settledAt: params.settledAt } : {}),
      questionId: first.questionId,
      ...(params.questionIndex !== undefined ? { questionIndex: params.questionIndex } : {}),
      ...(cleanTitle ? { questionTitle: cleanTitle } : {}),
      ...(cleanAnswer ? { chosenAnswer: cleanAnswer } : {}),
      feedback: first.feedback,
      version: first.version,
      updatedAtMs: first.updatedAtMs,
    });
  }
  if (!res.ok && !res.conflict) {
    throw new Error(res.error || "保存标注失败");
  }
  if (params.nextFeedback === null && params.alsoRevokeLegacyCard && res.ok) {
    await toggleDecisionFeedbackOnHost({
      serverId: params.serverId,
      hostLabel: params.hostLabel,
      agentId: params.agentId,
      cardId: params.cardId,
      ledgerEntryId: params.ledgerEntryId,
      openedAt: params.openedAt,
      settledAt: params.settledAt,
      nextFeedback: null,
      expectedVersion: params.alsoRevokeLegacyCard.expectedVersion,
    }).catch(() => {});
  }
  return {
    ok: res.ok,
    ...(res.conflict ? { conflict: true } : {}),
    feedback: first?.feedback ?? params.nextFeedback,
    version: first?.version ?? (params.expectedVersion ?? 0),
  };
}

export async function sendInboxAnswer(
  item: QuestionInboxItem,
  draft: InboxAnswerDraft,
  questionFeedback?: Readonly<Record<string, DecisionFeedbackValue>>,
  dispatchSpinOff?: boolean,
): Promise<{
  status: "sent" | "stale";
  message?: string;
  feedbackSaved?: boolean;
  spinOffStatus?: "pending" | "sent" | "failed";
  spinOffBotName?: string;
  spinOffError?: string;
  spinOffUnsupported?: boolean;
}> {
  assertHostOnlineForMutation(item.serverId, item.hostLabel);
  if (item.kind === "structured-question") {
    return submitInlineAskCardAnswer({
      serverId: item.serverId,
      agentId: item.agentId,
      cardData: item.cardData,
      draft,
      questionFeedback,
      dispatchSpinOff,
    });
  }
  const client = borrowClient(item.serverId);
  if (!client) {
    throw new Error(`主机 ${item.hostLabel} 当前不可达`);
  }

  const handle = client.agents.ref(item.agentId);

  if (item.kind === "native-question") {
    const response = buildNativePermissionAllowResponse(item, draft);
    let refreshed = await handle.refresh();
    let stillPending = refreshed?.agent.pendingPermissions?.some(
      (req) => req.id === item.requestId,
    );
    if (
      !stillPending &&
      (item.requiresReloadBeforeRespond || refreshed?.agent.status === "closed")
    ) {
      refreshed = await handle.reload();
      stillPending = refreshed?.agent.pendingPermissions?.some(
        (req) => req.id === item.requestId,
      );
    }
    if (!stillPending) {
      deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
      recordSettledInboxItem(item.serverId, item.fingerprint);
      refreshHostById(item.serverId, true);
      return { status: "stale", message: "该提问已被处理，已从收件箱移除" };
    }
    await awaitAnswerReceipt(item.serverId, item.fingerprint, () =>
      respondToNativeQuestion(handle, item, response),
    );
    deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
    recordSettledInboxItem(item.serverId, item.fingerprint);
    const nativeResponse = buildNativeResponsePreview(item, draft);
    const nativeAnswers = buildHistoryAnswersFromDraft(item.questions, draft);
    const { metadataRecord, ledgerRecord } = buildHistoryRecords({
      item,
      action: "answered",
      responseText: nativeResponse,
      responsePreview: nativeResponse,
      answers: nativeAnswers,
    });
    void Promise.all([
      handle.setMetadata({ [HISTORY_METADATA_KEY]: metadataRecord }).catch(() => {}),
      appendHistoryOnHost(item.serverId, ledgerRecord).catch(() => false),
    ]);
    const feedbackSaved = await persistSubmittedQuestionFeedback({
      serverId: item.serverId,
      agentId: item.agentId,
      cardId: ledgerRecord.cardId,
      ledgerEntryId: ledgerRecord.id,
      openedAt: ledgerRecord.openedAt,
      settledAt: new Date(ledgerRecord.handledAtMs).toISOString(),
      questions: item.questions,
      answers: nativeAnswers,
      questionFeedback,
    });
    timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
    refreshAfterAnswer(item.serverId);
    return { status: "sent", ...(feedbackSaved !== undefined ? { feedbackSaved } : {}) };
  }

  const answerText = completeAnswerText(item.questions, draft);
  const textAnswers = buildHistoryAnswersFromDraft(item.questions, draft);

  if (hostSupportsAsyncOutbox(item.serverId)) {
    const validQuestionIds = new Set(item.questions.map((q) => q.id));
    const filteredQuestionFeedback: Record<string, DecisionFeedbackValue> = {};
    for (const [qId, val] of Object.entries(questionFeedback ?? {})) {
      if (val === "skip_next_time" && validQuestionIds.has(qId)) {
        filteredQuestionFeedback[qId] = val;
      }
    }
    const hasQuestionFeedback = Object.keys(filteredQuestionFeedback).length > 0;
    const hostSupportsPerQuestion = isHostPerQuestionFeedbackSupported(item.serverId);
    const shouldSendQuestionFeedback = hasQuestionFeedback && hostSupportsPerQuestion;
    const feedbackOpId = shouldSendQuestionFeedback ? createDecisionFeedbackOpId() : undefined;
    const submittedDraftPayload = questionDraftPayload(draft, 0);

    const outcome = await awaitAnswerReceipt(item.serverId, item.fingerprint, () =>
      sendTextQuestionOnHost(item.serverId, {
        agentId: item.agentId,
        fingerprint: item.fingerprint,
        askedAt: item.askedAt,
        replyText: item.replyText,
        ...(item.cursor ? { cursor: item.cursor } : {}),
        answerText,
        ...(Object.keys(textAnswers).length > 0 ? { answers: textAnswers } : {}),
        ...(shouldSendQuestionFeedback
          ? { questionFeedback: filteredQuestionFeedback, feedbackOpId }
          : {}),
        draftPayload: submittedDraftPayload,
      }),
    );

    timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
    if (outcome.status === "stale") {
      deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
      recordSettledInboxItem(item.serverId, item.fingerprint);
      refreshHostById(item.serverId, true);
      return { status: "stale", message: outcome.message ?? "该对话已有新回复，未重复发送" };
    }

    const ackRevision = outcome.deliveryRevision;
    if (
      ackRevision !== undefined &&
      ackRevision > 0 &&
      getLatestFailedDeliveryRevision(item.fingerprint) > ackRevision
    ) {
      throw new Error("回复投递失败，请查看错误提示后重试");
    }
    deleteLocalDraft(item.fingerprint, { serverId: item.serverId, skipRemoteSync: true });
    recordSettledInboxItem(item.serverId, item.fingerprint, undefined, ackRevision);
    markInboxItemAnswered(item.fingerprint, ackRevision);
    refreshAfterAnswer(item.serverId);
    return {
      status: "sent",
      ...(hasQuestionFeedback && !hostSupportsPerQuestion ? { feedbackSaved: false } : {}),
    };
  }

  const tail = await fetchSlimTailTimeline(handle);
  if (!tail) {
    throw new Error("发送前无法核对最新对话状态，请重试");
  }
  if (tail.agent?.archivedAt || tail.agent?.status === "running") {
    deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
    recordSettledInboxItem(item.serverId, item.fingerprint);
    timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
    refreshHostById(item.serverId, true);
    return { status: "stale", message: "该会话正在运行或已归档，未发送" };
  }
  const latestReply = extractLatestAssistantReply(
    tail.rows,
    parseIsoMs(tail.agent?.lastUserMessageAt),
  );
  if (!latestReply || latestReply.replyText !== item.replyText) {
    deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
    recordSettledInboxItem(item.serverId, item.fingerprint);
    timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
    refreshHostById(item.serverId, true);
    return { status: "stale", message: "该对话已有新回复，未重复发送" };
  }

  await awaitAnswerReceipt(item.serverId, item.fingerprint, () =>
    handle.send(answerText, {
      messageId: `ask-inbox:text-answer:${item.fingerprint}`,
      activeTurnBehavior: "queue",
    }),
  );
  deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
  recordSettledInboxItem(item.serverId, item.fingerprint);
  const { metadataRecord, ledgerRecord } = buildHistoryRecords({
    item,
    action: "answered",
    responseText: answerText,
    responsePreview: answerText,
    replyAtIso: latestReply.repliedAtIso,
    answers: textAnswers,
  });
  void Promise.all([
    handle.setMetadata({ [HISTORY_METADATA_KEY]: metadataRecord }).catch(() => {}),
    appendHistoryOnHost(item.serverId, ledgerRecord).catch(() => false),
  ]);
  const feedbackSaved = await persistSubmittedQuestionFeedback({
    serverId: item.serverId,
    agentId: item.agentId,
    ledgerEntryId: ledgerRecord.id,
    openedAt: ledgerRecord.openedAt,
    settledAt: new Date(ledgerRecord.handledAtMs).toISOString(),
    questions: item.questions,
    answers: textAnswers,
    questionFeedback,
  });
  timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
  refreshAfterAnswer(item.serverId);
  return { status: "sent", ...(feedbackSaved !== undefined ? { feedbackSaved } : {}) };
}

function isReportMarkedRead(agent: PaseoAgent | undefined, item: ReportInboxItem): boolean {
  const readAtMs = readPersistedReadAtMs(getAgentMetadata(agent), null);
  return readAtMs > 0 && item.askedAt > 0 && item.askedAt <= readAtMs + 1000;
}

export type ReportReplyOutcome = "replied" | "closed" | "open";
export type LiveItemSettlementOutcome = "replied" | "resolved" | "closed" | "open";
export interface LiveItemSettlementResult {
  readonly outcome: LiveItemSettlementOutcome;
  readonly reply?: ObservedHumanReply;
}

/**
 * Settles a report the user answered inside its own conversation. Paseo's composer tells plugins
 * nothing about sending, so only a message its host recorded counts as sent.
 */
export function watchReportConversation(
  item: Pick<ReportInboxItem, "serverId" | "agentId" | "askedAt" | "lastReplyAtIso">,
  onActivity: () => void,
): () => void {
  const client = borrowClient(item.serverId);
  if (!client) return () => {};
  const handle = client.agents.ref(item.agentId);
  const stopTimeline =
    typeof handle.timeline?.subscribe === "function"
      ? handle.timeline.subscribe((event) => {
          const inner = event.event;
          if (inner.type === "timeline") {
            if (inner.item.type === "user_message") onActivity();
          } else if (
            inner.type === "turn_started" ||
            inner.type === "subscription_restored" ||
            inner.type === "replacement"
          ) {
            onActivity();
          }
        })
      : null;
  const stopAgent =
    typeof handle.subscribe === "function"
      ? handle.subscribe((update) => {
          if (update.kind === "remove") {
            onActivity();
            return;
          }
          const agent = update.agent as PaseoAgent;
          if (
            agent.archivedAt ||
            parseIsoMs(agent.lastUserMessageAt) > item.askedAt ||
            isReportMarkedRead(agent, item as ReportInboxItem)
          ) {
            onActivity();
          }
        })
      : null;
  return () => {
    stopTimeline?.();
    stopAgent?.();
  };
}

/** Watches live conversation events for any Inbox item displayed in single-column AgentChat. */
export function watchLiveItemConversation(
  item: InboxItem,
  onActivity: () => void,
): () => void {
  if (item.kind === "secret-request") {
    return subscribeSecretRuntimeStore(() => {
      if (!hasPendingSecretRequest(item.serverId, item.request.requestId)) {
        onActivity();
      }
    });
  }
  if (item.kind === "goal-confirm") {
    return subscribeGoalConfirmStore(() => {
      if (isGoalConfirmCardDefinitivelyClosed(item.serverId, item.cardId)) {
        onActivity();
      }
    });
  }
  if (item.kind === "report") {
    return watchReportConversation(item, onActivity);
  }
  const client = borrowClient(item.serverId);
  if (!client) return () => {};
  const handle = client.agents.ref(item.agentId);

  if (item.kind === "permission" || item.kind === "native-question") {
    const stopAgent =
      typeof handle.subscribe === "function"
        ? handle.subscribe((update) => {
            if (update.kind === "remove") {
              onActivity();
              return;
            }
            const agent = update.agent as PaseoAgent;
            if (agent.archivedAt) {
              onActivity();
              return;
            }
            const pending = Array.isArray(agent.pendingPermissions)
              ? agent.pendingPermissions
              : [];
            const stillPresent = pending.some((req) => req.id === item.requestId);
            if (!stillPresent) {
              // Dormant Codex questions have empty pendingPermissions until reloaded.
              if (
                item.kind === "native-question" &&
                item.requiresReloadBeforeRespond &&
                agent.status === "closed"
              ) {
                return;
              }
              onActivity();
            }
          })
        : null;
    return () => {
      stopAgent?.();
    };
  }

  const stopTimeline =
    typeof handle.timeline?.subscribe === "function"
      ? handle.timeline.subscribe((event) => {
          const inner = event.event;
          if (inner.type === "timeline") {
            if (inner.item.type === "user_message") onActivity();
          } else if (
            inner.type === "turn_started" ||
            inner.type === "subscription_restored" ||
            inner.type === "replacement"
          ) {
            onActivity();
          }
        })
      : null;

  const stopAgent =
    typeof handle.subscribe === "function"
      ? handle.subscribe((update) => {
          if (update.kind === "remove") {
            onActivity();
            return;
          }
          const agent = update.agent as PaseoAgent;
          const meta = getAgentMetadata(agent);
          if (item.kind === "structured-question") {
            const pendingCards = parsePendingCardsMetadata(meta);
            if (agent.archivedAt || !pendingCards.some((card) => card.cardId === item.cardId)) {
              onActivity();
            }
            return;
          }
          if (agent.archivedAt || parseIsoMs(agent.lastUserMessageAt) > item.askedAt) {
            onActivity();
            return;
          }
          if (item.kind === "text-question") {
            const dismissedAtMs = readPersistedQuestionDismissedAtMs(meta, null);
            if (
              agent.status === "running" ||
              isQuestionReplyDismissed(item.askedAt, dismissedAtMs)
            ) {
              onActivity();
            }
            return;
          }
          if (item.kind === "error") {
            const ack = acknowledgmentForShownError(
              agent,
              {
                message: item.errorMessage,
                occurredAt: item.askedAt,
                turnId: item.turnId,
              },
              Date.now(),
            );
            if (!ack || agent.status === "running") {
              onActivity();
            }
          }
        })
      : null;

  return () => {
    stopTimeline?.();
    stopAgent?.();
  };
}

function historyMetadataMatchesEvent(
  meta: Record<string, unknown> | null,
  kind: string,
  replyAtIso: string,
): boolean {
  const raw = meta?.[HISTORY_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  if (rec.kind !== kind || typeof rec.replyAtIso !== "string") return false;
  if (rec.replyAtIso === replyAtIso) return true;
  const recMs = parseIsoMs(rec.replyAtIso);
  const targetMs = parseIsoMs(replyAtIso);
  return recMs > 0 && targetMs > 0 && Math.abs(recMs - targetMs) <= 1000;
}

export async function probeLiveItemSettlement(
  item: InboxItem,
): Promise<LiveItemSettlementOutcome> {
  return (await probeLiveItemSettlementDetails(item)).outcome;
}

export async function probeLiveItemSettlementDetails(
  item: InboxItem,
): Promise<LiveItemSettlementResult> {
  if (item.kind === "secret-request") {
    return {
      outcome: hasPendingSecretRequest(item.serverId, item.request.requestId) ? "open" : "closed",
    };
  }
  if (item.kind === "goal-confirm") {
    return {
      outcome: isGoalConfirmCardDefinitivelyClosed(item.serverId, item.cardId) ? "closed" : "open",
    };
  }
  if (item.kind === "report") {
    return settleReportIfRepliedDetailed(item);
  }
  const client = borrowClient(item.serverId);
  if (!client) {
    throw new Error(`主机 ${item.hostLabel} 当前不可达`);
  }
  const handle = client.agents.ref(item.agentId);

  const closeItem = (): LiveItemSettlementResult => {
    deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
    recordSettledInboxItem(item.serverId, item.fingerprint);
    timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
    refreshHostById(item.serverId, true);
    return { outcome: "closed" };
  };

  let refreshed: Awaited<ReturnType<typeof handle.refresh>> | null;
  try {
    refreshed = await handle.refresh();
  } catch (error) {
    if (isNotFoundError(error)) {
      return closeItem();
    }
    throw error;
  }

  const agent = refreshed?.agent as PaseoAgent | undefined;
  if (!agent || agent.archivedAt) {
    return closeItem();
  }

  const meta = getAgentMetadata(agent);

  if (item.kind === "permission" || item.kind === "native-question") {
    const stillPending = (agent.pendingPermissions ?? []).some((req) => req.id === item.requestId);
    if (stillPending) return { outcome: "open" };
    if (
      item.kind === "native-question" &&
      item.requiresReloadBeforeRespond &&
      agent.status === "closed"
    ) {
      const persisted = extractPersistedCodexAsyncQuestions({
        serverId: item.serverId,
        hostLabel: item.hostLabel,
        agentId: item.agentId,
        workspaceId: item.workspaceId,
        agentTitle: item.agentTitle,
        workspaceTitle: item.workspaceTitle,
        provider: item.provider,
        project: { key: item.projectKey, label: item.projectLabel, order: item.projectOrder },
        isBot: item.isBot,
        scheduleId: item.scheduleId,
        askedAt: item.askedAt,
        persistence: (agent as PaseoAgent & { persistence?: unknown }).persistence,
      });
      if (persisted.some((candidate) => candidate.requestId === item.requestId)) {
        return { outcome: "open" };
      }
    }
    deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
    recordSettledInboxItem(item.serverId, item.fingerprint);
    timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
    refreshHostById(item.serverId, true);
    return { outcome: "resolved" };
  }

  if (item.kind === "structured-question") {
    // Only the host retires a replaced card. A plain follow-up alone never answers one.
    const pendingCards = parsePendingCardsMetadata(meta);
    if (pendingCards.some((card) => card.cardId === item.cardId)) {
      return { outcome: "open" };
    }
    const explicitReply = await findExplicitCardAnswer(handle.timeline, {
      createdAt: item.createdAtIso,
      cardId: item.cardId,
    }).catch(() => undefined);
    deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
    recordSettledInboxItem(item.serverId, item.fingerprint);
    timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
    refreshHostById(item.serverId, true);
    if (explicitReply) {
      return {
        outcome: "replied",
        reply: {
          text: explicitReply.text,
          clientMessageId: explicitReply.clientMessageId,
          messageId: explicitReply.messageId,
        },
      };
    }
    return { outcome: "closed" };
  }

  if (item.kind === "text-question") {
    // An uncertain text-question is an active FIFO head blocker; only server receipt reconciliation
    // or explicit user recovery may close it, never subsequent chat turns or legacy dismissals.
    if (item.deliveryStatus === "uncertain") {
      return { outcome: "open" };
    }
    if (!parseReplyQuestions(item.replyText) || !(await isUserFacingReply(client, agent, {
      hostServerId: item.serverId, connectedClient: borrowClient, tracked: item,
    }))) {
      return closeItem();
    }
    const askedAtIso = new Date(item.askedAt).toISOString();
    const reply = await firstHumanReply(handle.timeline, {
      createdAt: askedAtIso,
      ...(item.cursor ? { cursor: item.cursor } : {}),
      anchorText: item.replyText,
    }).catch(() => undefined);
    if (reply) {
      const savedDraftPayload = getDraftPayload(item.fingerprint, "question");
      const savedDraftFeedback = savedDraftPayload?.decisionFeedback;
      const savedDraftQuestionFeedback = activeQuestionFeedbackFromDraft(
        savedDraftPayload?.questionFeedback,
      );
      deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
      recordSettledInboxItem(item.serverId, item.fingerprint);
      const handledAtMs = parseIsoMs(reply.repliedAt) || Date.now();
      let feedbackLedgerId = `${item.agentId}:${askedAtIso}:answered`;
      let feedbackOpenedAt: string | undefined = askedAtIso;
      if (!historyMetadataMatchesEvent(meta, "text-question", askedAtIso)) {
        const { metadataRecord, ledgerRecord } = buildHistoryRecords({
          item,
          action: "answered",
          responseText: reply.text,
          responsePreview: reply.text,
          replyAtIso: askedAtIso,
          handledAtMs,
        });
        feedbackLedgerId = ledgerRecord.id;
        feedbackOpenedAt = ledgerRecord.openedAt;
        await Promise.all([
          handle.setMetadata({ [HISTORY_METADATA_KEY]: metadataRecord }).catch(() => {}),
          appendHistoryOnHost(item.serverId, ledgerRecord).catch(() => false),
        ]);
      }
      if (Object.keys(savedDraftQuestionFeedback).length > 0) {
        const inferredAnswers = inferHistoryAnswersFromResponseText(item.questions, reply.text);
        void persistSubmittedQuestionFeedback({
          serverId: item.serverId,
          agentId: item.agentId,
          ledgerEntryId: feedbackLedgerId,
          openedAt: feedbackOpenedAt,
          settledAt: new Date(handledAtMs).toISOString(),
          questions: item.questions,
          answers: inferredAnswers,
          questionFeedback: savedDraftQuestionFeedback,
        });
      } else if (savedDraftFeedback === "skip_next_time") {
        void persistSubmittedDecisionFeedback({
          serverId: item.serverId,
          agentId: item.agentId,
          ledgerEntryId: feedbackLedgerId,
          openedAt: feedbackOpenedAt,
          settledAt: new Date(handledAtMs).toISOString(),
          decisionFeedback: savedDraftFeedback,
        });
      }
      timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
      refreshHostById(item.serverId, true);
      return {
        outcome: "replied",
        reply: {
          text: reply.text,
          clientMessageId: reply.clientMessageId,
          messageId: reply.messageId,
        },
      };
    }
    const dismissedAtMs = readPersistedQuestionDismissedAtMs(meta, null);
    if (isQuestionReplyDismissed(item.askedAt, dismissedAtMs)) {
      return closeItem();
    }
    // Check whether a machine follow-up produced a newer non-question assistant reply,
    // superseding the original text-question without a human reply.
    const tail = await fetchSlimTailTimeline(handle).catch(() => null);
    if (tail && tail.rows.length > 0) {
      const latestReply = extractLatestAssistantReply(
        tail.rows,
        parseIsoMs(tail.agent?.lastUserMessageAt ?? agent.lastUserMessageAt),
      );
      if (
        latestReply &&
        (latestReply.repliedAtMs > item.askedAt + 1_000 ||
          latestReply.replyText.trim() !== item.replyText.trim()) &&
        !parseReplyQuestions(latestReply.replyText)
      ) {
        return closeItem();
      }
    }
    return { outcome: "open" };
  }

  // item.kind === "error"
  const occurredMs = parseIsoMs(item.occurredAtIso) || (item.askedAt > 0 ? item.askedAt : 0);
  const occurredAtIso =
    item.occurredAtIso || (occurredMs > 0 ? new Date(occurredMs).toISOString() : "");
  // Never fall back to Unix epoch for undated legacy errors, or the original task prompt
  // would be falsely treated as a post-error recovery reply.
  const reply =
    occurredMs > 0 && occurredAtIso
      ? await firstHumanReply(handle.timeline, {
          createdAt: occurredAtIso,
        }).catch(() => undefined)
      : undefined;
  if (reply) {
    deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
    recordSettledInboxItem(item.serverId, item.fingerprint);
    if (!historyMetadataMatchesEvent(meta, "error", occurredAtIso)) {
      const { metadataRecord, ledgerRecord } = buildHistoryRecords({
        item,
        action: "retried",
        responseText: reply.text,
        responsePreview: reply.text,
        replyAtIso: occurredAtIso,
        handledAtMs: parseIsoMs(reply.repliedAt) || Date.now(),
      });
      await Promise.all([
        handle.setMetadata({ [HISTORY_METADATA_KEY]: metadataRecord }).catch(() => {}),
        appendHistoryOnHost(item.serverId, ledgerRecord).catch(() => false),
      ]);
    }
    timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
    refreshHostById(item.serverId, true);
    return {
      outcome: "replied",
      reply: {
        text: reply.text,
        clientMessageId: reply.clientMessageId,
        messageId: reply.messageId,
      },
    };
  }
  const ack = await confirmErrorOccurrence(agent, item);
  if (!ack) {
    return closeItem();
  }
  return { outcome: "open" };
}

export async function reloadAgentForNativeQuestion(
  item: NativeQuestionInboxItem,
): Promise<"live" | "stale"> {
  assertHostOnlineForMutation(item.serverId, item.hostLabel);
  const client = borrowClient(item.serverId);
  if (!client) {
    throw new Error(`主机 ${item.hostLabel} 当前不可达`);
  }
  const handle = client.agents.ref(item.agentId);
  const refreshed = await handle.reload();
  const stillPending = refreshed?.agent.pendingPermissions?.some(
    (req) => req.id === item.requestId,
  );
  if (stillPending) {
    refreshHostById(item.serverId, true);
    return "live";
  }
  deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
  recordSettledInboxItem(item.serverId, item.fingerprint);
  timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
  refreshHostById(item.serverId, true);
  return "stale";
}

export function hasHostClient(serverId: string): boolean {
  return Boolean(borrowClient(serverId));
}

function isNotFoundError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /not found|unknown agent|no such agent|404/i.test(msg);
}

function monotonicReadAtIso(agent: PaseoAgent | undefined, replyAtIso: string): string {
  const existingRaw = getAgentMetadata(agent)?.[READ_AT_METADATA_KEY];
  const existingMs = parseIsoMs(existingRaw);
  const targetMs = parseIsoMs(replyAtIso);
  if (existingMs > targetMs && existingMs > 0) {
    return typeof existingRaw === "string" && existingRaw.trim()
      ? existingRaw
      : new Date(existingMs).toISOString();
  }
  return replyAtIso;
}

export async function settleReportIfReplied(item: ReportInboxItem): Promise<ReportReplyOutcome> {
  return (await settleReportIfRepliedDetailed(item)).outcome as ReportReplyOutcome;
}

async function settleReportIfRepliedDetailed(
  item: ReportInboxItem,
): Promise<LiveItemSettlementResult> {
  const createdAt = item.lastReplyAtIso || new Date(item.askedAt).toISOString();
  if (hasHostRpcBundle(item.serverId)) {
    const rpc = await settleReportOnHost(item.serverId, {
      agentId: item.agentId,
      action: "replied",
      replyAtIso: createdAt,
      ...(item.cursor ? { cursor: item.cursor } : {}),
      reportTitle: item.agentTitle,
      reportSummary: item.summary,
      reportText: item.replyText,
    });
    if (rpc.supported) {
      if (rpc.result.status === "open") return { outcome: "open" };
      recordSettledInboxItem(item.serverId, item.fingerprint);
      timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
      refreshHostById(item.serverId, true);
      return rpc.result.status === "replied"
        ? {
            outcome: "replied",
            ...(typeof rpc.result.replyText === "string"
              ? {
                  reply: {
                    text: rpc.result.replyText,
                    clientMessageId: rpc.result.replyClientMessageId ?? null,
                  },
                }
              : {}),
          }
        : { outcome: "closed" };
    }
  }

  const client = borrowClient(item.serverId);
  if (!client) {
    throw new Error(`主机 ${item.hostLabel} 当前不可达`);
  }
  const handle = client.agents.ref(item.agentId);
  const [refreshed, reply] = await Promise.all([
    handle.refresh(),
    firstHumanReply(handle.timeline, {
      createdAt,
      cursor: item.cursor,
      anchorText: item.replyText,
    }),
  ]);
  const agent = refreshed?.agent as PaseoAgent | undefined;
  const alreadyRead = isReportMarkedRead(agent, item);
  if (!reply) return { outcome: !agent || agent.archivedAt || alreadyRead ? "closed" : "open" };

  if (!alreadyRead) {
    const nextReadAtIso = monotonicReadAtIso(agent, createdAt);
    const { metadataRecord, ledgerRecord } = buildHistoryRecords({
      item,
      action: "annotated",
      responseText: reply.text,
      replyAtIso: createdAt,
      // The host's own time gives every device that saw this reply the same history entry.
      handledAtMs: parseIsoMs(reply.repliedAt),
    });
    await handle.setMetadata({
      [READ_AT_METADATA_KEY]: nextReadAtIso,
      [HISTORY_METADATA_KEY]: metadataRecord,
    });
    if (hasHostRpcBundle(item.serverId)) {
      const historyResult = await appendHistoryOnHostStrict(item.serverId, ledgerRecord);
      if (historyResult.supported && !historyResult.ok) {
        throw new Error("HOST_HISTORY_APPEND_FAILED");
      }
    }
  }
  recordSettledInboxItem(item.serverId, item.fingerprint);
  timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
  refreshHostById(item.serverId, true);
  return {
    outcome: "replied",
    reply: {
      text: reply.text,
      clientMessageId: reply.clientMessageId,
      messageId: reply.messageId,
    },
  };
}

export async function markReportAsRead(
  item: ReportInboxItem,
  handledAtMs?: number,
): Promise<{ status: "sent" | "stale" | "queued"; message?: string }> {
  const result = await settleReportRead(item, handledAtMs);
  if (result.status !== "queued") refreshHostById(item.serverId);
  return result;
}

async function settleReportRead(
  item: ReportInboxItem,
  handledAtMs?: number,
): Promise<{ status: "sent" | "stale" | "queued"; message?: string }> {
  const queueOffline = () => {
    recordPendingReportRead(item, handledAtMs);
    return { status: "queued" as const, message: `已阅，${item.hostLabel} 上线后自动同步` };
  };
  const finish = (stale = false) => {
    recordSettledInboxItem(item.serverId, item.fingerprint);
    timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
    return stale
      ? { status: "stale" as const, message: "该汇报已处理，已从收件箱移除" }
      : { status: "sent" as const };
  };

  const host = getKnownHostSummary(item.serverId);
  const slot = getHostInboxSlot(item.serverId);
  if (
    (host && host.status !== "online") ||
    slot?.phase === "failed" ||
    slot?.phase === "timeout"
  ) {
    return queueOffline();
  }

  const client = borrowClient(item.serverId);
  if (!client && !hasHostRpcBundle(item.serverId)) {
    return queueOffline();
  }

  try {
    if (hasHostRpcBundle(item.serverId)) {
      const rpc = await settleReportOnHost(item.serverId, {
        agentId: item.agentId,
        action: "read",
        replyAtIso: item.lastReplyAtIso,
        ...(item.cursor ? { cursor: item.cursor } : {}),
        reportTitle: item.agentTitle,
        reportSummary: item.summary,
        reportText: item.replyText,
        ...(handledAtMs ? { handledAtMs } : {}),
      });
      if (rpc.supported) {
        return finish(rpc.result.status === "already-settled" || rpc.result.status === "not-found");
      }
    }

    if (!client) {
      return queueOffline();
    }

    const handle = client.agents.ref(item.agentId);
    let refreshed: Awaited<ReturnType<typeof handle.refresh>> | null;
    try {
      refreshed = await handle.refresh();
    } catch (error) {
      if (isNotFoundError(error)) return finish(true);
      throw error;
    }

    const agent = refreshed?.agent as PaseoAgent | undefined;
    if (!agent || agent.archivedAt || isReportMarkedRead(agent, item)) {
      return finish(true);
    }

    const nextReadAtIso = monotonicReadAtIso(agent, item.lastReplyAtIso);
    const { metadataRecord, ledgerRecord } = buildHistoryRecords({
      item,
      action: "read",
      replyAtIso: item.lastReplyAtIso,
      handledAtMs,
    });
    await handle.setMetadata({
      [READ_AT_METADATA_KEY]: nextReadAtIso,
      [HISTORY_METADATA_KEY]: metadataRecord,
    });
    if (hasHostRpcBundle(item.serverId)) {
      const historyResult = await appendHistoryOnHostStrict(item.serverId, ledgerRecord);
      if (historyResult.supported && !historyResult.ok) {
        throw new Error("HOST_HISTORY_APPEND_FAILED");
      }
    }
    return finish();
  } catch (error) {
    if (isConnectionOrTimeoutError(error)) {
      return queueOffline();
    }
    throw error;
  }
}

const syncingReads = new Set<string>();

export async function syncPendingReportReads(): Promise<void> {
  const byHost = new Map<string, PendingReportReadOp[]>();
  for (const op of getPendingReportReadOps()) {
    if (syncingReads.has(op.fingerprint)) continue;
    if (!hasHostRpcBundle(op.serverId) && !borrowClient(op.serverId)) continue;
    const slot = getHostInboxSlot(op.serverId);
    if (slot?.phase === "failed" || slot?.phase === "timeout") continue;
    syncingReads.add(op.fingerprint);
    const ops = byHost.get(op.serverId) ?? [];
    ops.push(op);
    byHost.set(op.serverId, ops);
  }
  await Promise.all(Array.from(byHost, async ([serverId, ops]) => {
    let changed = false;
    await runWithConcurrency(ops, TIMELINE_CONCURRENCY, async op => {
      try {
        if (getPendingReadOpsMap().get(op.fingerprint) !== op) return;
        const syntheticItem: ReportInboxItem = {
          fingerprint: op.fingerprint,
          kind: "report",
          serverId: op.serverId,
          hostLabel: op.hostLabel || op.serverId,
          agentId: op.agentId,
          workspaceId: op.workspaceId,
          agentTitle: op.agentTitle || op.agentId,
          workspaceTitle: null,
          provider: op.provider,
          projectKey: op.projectKey,
          projectLabel: op.projectLabel,
          projectOrder: 99,
          isBot: op.isBot,
          scheduleId: op.scheduleId,
          askedAt: op.askedAt,
          replyText: op.replyText,
          summary: op.summary,
          blocks: [],
          lastReplyAtIso: op.lastReplyAtIso,
          ...(op.cursor ? { cursor: op.cursor } : {}),
        };
        const result = await settleReportRead(syntheticItem, op.readAtMs);
        if (result.status !== "queued") {
          changed = true;
          clearPendingReportRead(op.fingerprint);
        }
      } catch {
        // Still pending; the next host transition or refresh retries.
      } finally {
        syncingReads.delete(op.fingerprint);
      }
    });
    if (changed) refreshHostById(serverId);
  }));
}

export async function dismissNativeQuestion(
  item: NativeQuestionInboxItem,
): Promise<"dismissed" | "stale"> {
  assertHostOnlineForMutation(item.serverId, item.hostLabel);
  const client = borrowClient(item.serverId);
  if (!client) {
    throw new Error(`主机 ${item.hostLabel} 当前不可达`);
  }
  const dismissedAtMs = Math.max(Date.now(), item.askedAt);
  const previous = suppressAgentQuestions(item.serverId, item.agentId, dismissedAtMs);
  try {
    const handle = client.agents.ref(item.agentId);
    let refreshed: Awaited<ReturnType<typeof handle.refresh>> | null;
    try {
      refreshed = await handle.refresh();
    } catch (error) {
      if (isNotFoundError(error)) {
        restoreAgentQuestionSuppression(item.serverId, item.agentId, previous);
        deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
        recordSettledInboxItem(item.serverId, item.fingerprint);
        timelineScanCache.delete(agentSuppressionKey(item.serverId, item.agentId));
        refreshHostById(item.serverId, true);
        return "stale";
      }
      throw error;
    }
    let stillPending = refreshed?.agent.pendingPermissions?.some(
      (req) => req.id === item.requestId,
    );
    if (
      !stillPending &&
      (item.requiresReloadBeforeRespond || refreshed?.agent.status === "closed")
    ) {
      refreshed = await handle.reload();
      stillPending = refreshed?.agent.pendingPermissions?.some(
        (req) => req.id === item.requestId,
      );
    }
    if (!stillPending) {
      // Request was already resolved or answered elsewhere; never overwrite authoritative history
      // with a fabricated `dismissed` entry or broaden dismissal timestamps.
      restoreAgentQuestionSuppression(item.serverId, item.agentId, previous);
      deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
      recordSettledInboxItem(item.serverId, item.fingerprint);
      timelineScanCache.delete(agentSuppressionKey(item.serverId, item.agentId));
      refreshHostById(item.serverId, true);
      return "stale";
    }
    await handle.respondToPermission({
      requestId: item.requestId,
      response: buildNativePermissionDismissResponse(),
    });
    deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
    recordSettledInboxItem(item.serverId, item.fingerprint);
    recordDismissedAgentQuestions(item.serverId, item.agentId, dismissedAtMs);
    const dismissedAtIso = new Date(dismissedAtMs).toISOString();
    const { metadataRecord, ledgerRecord } = buildHistoryRecords({
      item,
      action: "dismissed",
      replyAtIso: new Date(item.askedAt).toISOString(),
    });
    await Promise.all([
      handle
        .setMetadata({
          [QUESTION_DISMISSED_AT_METADATA_KEY]: dismissedAtIso,
          [HISTORY_METADATA_KEY]: metadataRecord,
        })
        .catch(() => {}),
      appendHistoryOnHost(item.serverId, ledgerRecord).catch(() => false),
    ]);
    timelineScanCache.delete(agentSuppressionKey(item.serverId, item.agentId));
    refreshHostById(item.serverId, true);
    return "dismissed";
  } catch (error) {
    restoreAgentQuestionSuppression(item.serverId, item.agentId, previous);
    throw error;
  }
}

export async function dismissTextQuestion(item: TextQuestionInboxItem): Promise<void> {
  if (item.deliveryStatus === "uncertain") {
    throw new Error("该回复回执待确认，请先核对状态、确认重发或退回修改");
  }
  assertHostOnlineForMutation(item.serverId, item.hostLabel);
  const client = borrowClient(item.serverId);
  if (!client) {
    throw new Error(`主机 ${item.hostLabel} 当前不可达`);
  }
  const dismissedAtMs = Math.max(Date.now(), item.askedAt);
  const previous = suppressAgentQuestions(item.serverId, item.agentId, dismissedAtMs);
  try {
    const handle = client.agents.ref(item.agentId);
    const { metadataRecord, ledgerRecord } = buildHistoryRecords({
      item,
      action: "dismissed",
      replyAtIso: new Date(item.askedAt).toISOString(),
    });
    await handle.setMetadata({
      [QUESTION_DISMISSED_AT_METADATA_KEY]: new Date(dismissedAtMs).toISOString(),
      [HISTORY_METADATA_KEY]: metadataRecord,
    });
    void appendHistoryOnHost(item.serverId, ledgerRecord).catch(() => false);
    deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
    recordSettledInboxItem(item.serverId, item.fingerprint);
    recordDismissedAgentQuestions(item.serverId, item.agentId, dismissedAtMs);
    timelineScanCache.delete(agentSuppressionKey(item.serverId, item.agentId));
    refreshHostById(item.serverId, true);
  } catch (error) {
    restoreAgentQuestionSuppression(item.serverId, item.agentId, previous);
    throw error;
  }
}

export async function dismissStructuredQuestion(item: StructuredQuestionInboxItem) {
  assertHostOnlineForMutation(item.serverId, item.hostLabel);
  return dismissInlineAskCard({ serverId: item.serverId, agentId: item.agentId, cardData: item.cardData });
}

export async function submitInlineAskCardAnswer(params: {
  serverId: string;
  agentId: string;
  cardData: AskCardData;
  draft: InboxAnswerDraft;
  questionFeedback?: Readonly<Record<string, DecisionFeedbackValue>>;
  dispatchSpinOff?: boolean;
}): Promise<{
  status: "sent" | "stale";
  answerText: string;
  message?: string;
  feedbackSaved?: boolean;
  spinOffStatus?: "pending" | "sent" | "failed";
  spinOffBotName?: string;
  spinOffError?: string;
  spinOffUnsupported?: boolean;
}> {
  const { serverId, agentId, cardData, draft, questionFeedback, dispatchSpinOff } = params;
  assertHostOnlineForMutation(serverId);
  const answerText = completeAnswerText(cardData.questions, draft, {
    includeOptionLabels: true,
  });
  const structuredAnswers = buildHistoryAnswersFromDraft(cardData.questions, draft);
  const cardFp = buildStructuredCardFingerprint(serverId, agentId, cardData.cardId);
  // An answer of unknown fate blocks a second one, but not after the card was opened again.
  const openedAt = cardOpenedAt(cardData);
  const receipt = `${cardFp}:${openedAt}`;
  const validQuestionIds = new Set(cardData.questions.map((q) => q.id));
  const filteredQuestionFeedback: Record<string, DecisionFeedbackValue> = {};
  for (const [qId, val] of Object.entries(questionFeedback ?? {})) {
    if (val === "skip_next_time" && validQuestionIds.has(qId)) {
      filteredQuestionFeedback[qId] = val;
    }
  }
  const hasQuestionFeedback = Object.keys(filteredQuestionFeedback).length > 0;
  const hostSupportsPerQuestion = isHostPerQuestionFeedbackSupported(serverId);
  const shouldSendQuestionFeedback = hasQuestionFeedback && hostSupportsPerQuestion;
  const feedbackOpId = shouldSendQuestionFeedback ? createDecisionFeedbackOpId() : undefined;
  const shouldDispatchSpinOff = Boolean(dispatchSpinOff && cardData.spinOffTopic);
  const asyncCapable = hostSupportsAsyncOutbox(serverId);
  const submittedDraftPayload = asyncCapable
    ? questionDraftPayload(draft, 0, undefined, openedAt, undefined, shouldDispatchSpinOff)
    : undefined;
  const outcome = await awaitAnswerReceipt(serverId, receipt, async () => {
    const result = await actOnCardOnHost(serverId, {
      agentId,
      cardId: cardData.cardId,
      action: "answer",
      answerText,
      openedAt,
      ...(Object.keys(structuredAnswers).length > 0 ? { answers: structuredAnswers } : {}),
      ...(shouldSendQuestionFeedback
        ? { questionFeedback: filteredQuestionFeedback, feedbackOpId }
        : {}),
      ...(asyncCapable ? { asyncDelivery: true, draftPayload: submittedDraftPayload } : {}),
      ...(shouldDispatchSpinOff ? { dispatchSpinOff: true } : {}),
    });
    if (result.status !== "answered" && result.status !== "stale") throw new Error(ASK_INBOX_RECEIPT_UNKNOWN);
    return result;
  });
  timelineScanCache.delete(`${serverId}/${agentId}`);
  if (outcome.status === "stale") {
    deleteLocalDraft(cardFp, { serverId, skipRemoteSync: true });
    recordSettledInboxItem(serverId, cardFp);
    refreshHostById(serverId, true);
    return { status: "stale", answerText: "", message: "这张卡已处理，无需再次发送" };
  }
  const ackRevision = outcome.deliveryRevision;
  if (
    ackRevision !== undefined &&
    ackRevision > 0 &&
    getLatestFailedDeliveryRevision(cardFp) > ackRevision
  ) {
    throw new Error("回复投递失败，请查看错误提示后重试");
  }
  deleteLocalDraft(cardFp, { serverId, skipRemoteSync: true });
  recordSettledInboxItem(serverId, cardFp, undefined, ackRevision);
  markInboxItemAnswered(cardFp, ackRevision);
  refreshAfterAnswer(serverId);
  const feedbackSaved = hasQuestionFeedback
    ? outcome.feedbackStatus === "pending"
      ? undefined
      : hostSupportsPerQuestion && (outcome.feedbackSaved === true || outcome.feedbackStatus === "saved")
    : undefined;
  const spinOffUnsupported = shouldDispatchSpinOff && outcome.spinOffStatus === undefined;
  return {
    status: "sent",
    answerText,
    ...(feedbackSaved !== undefined ? { feedbackSaved } : {}),
    ...(outcome.spinOffStatus ? { spinOffStatus: outcome.spinOffStatus } : {}),
    ...(outcome.spinOffBotName ? { spinOffBotName: outcome.spinOffBotName } : {}),
    ...(outcome.spinOffError ? { spinOffError: outcome.spinOffError } : {}),
    ...(spinOffUnsupported ? { spinOffUnsupported: true } : {}),
  };
}

export async function dismissInlineAskCard(params: {
  serverId: string;
  agentId: string;
  cardData: AskCardData;
}) {
  const { serverId, agentId, cardData } = params;
  assertHostOnlineForMutation(serverId);
  const cardFp = buildStructuredCardFingerprint(serverId, agentId, cardData.cardId);
  const openedAt = cardOpenedAt(cardData);
  const receipt = `${cardFp}:${openedAt}`;
  if (receipts.get(receipt) === "sending") {
    throw new Error("正在发送，请稍候");
  }
  markInboxItemAnswered(cardFp);
  try {
    const { status } = await actOnCardOnHost(serverId, {
      agentId,
      cardId: cardData.cardId,
      action: "dismiss",
      openedAt,
    });
    receiptAttempts.delete(receipt);
    receipts.delete(receipt);
    deleteLocalDraft(cardFp, {
      serverId,
      skipRemoteSync: true,
    });
    recordSettledInboxItem(serverId, cardFp);
    timelineScanCache.delete(agentSuppressionKey(serverId, agentId));
    refreshHostById(serverId, true);
    return status === "stale" ? "stale" : "dismissed";
  } catch (error) {
    clearOptimisticAnswered(cardFp);
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes(ASK_INBOX_RECEIPT_UNKNOWN)) {
      refreshHostById(serverId);
      throw new Error("暂时无法核对回复状态，请稍后刷新再试");
    }
    throw error;
  }
}

export async function restoreDismissedHistoryQuestion(
  entry: InboxHistoryEntry,
): Promise<{ status: "restored" | "stale"; message?: string }> {
  assertHostOnlineForMutation(entry.serverId, entry.hostLabel);
  if (entry.kind === "structured-question") {
    const { status } = await actOnCardOnHost(entry.serverId, {
      agentId: entry.agentId,
      action: "reopen",
      ...(entry.cardId ? { cardId: entry.cardId } : {}),
    });
    if (status !== "reopened") {
      return { status: "stale", message: "该对话已有新进展，可直接打开对话查看" };
    }
    clearAgentQuestionClientState(entry.serverId, entry.agentId, entry.cardId);
    refreshHostById(entry.serverId, true);
    return { status: "restored" };
  }
  if (entry.kind === "text-question") {
    const client = borrowClient(entry.serverId);
    if (!client) {
      throw new Error(`主机 ${entry.hostLabel} 当前不可达`);
    }
    const handle = client.agents.ref(entry.agentId);
    const tail = await fetchSlimTailTimeline(handle);
    if (!tail || tail.agent?.archivedAt) {
      return { status: "stale", message: "该会话不可恢复，可直接打开原对话查看" };
    }
    const latestReply = extractLatestAssistantReply(
      tail.rows,
      parseIsoMs(tail.agent?.lastUserMessageAt),
    );
    if (
      !latestReply || !parseReplyQuestions(latestReply.replyText) ||
      !tail.agent || !(await isUserFacingReply(client, tail.agent, { hostServerId: entry.serverId, connectedClient: borrowClient }))
    ) {
      return { status: "stale", message: "该对话已有新进展，无需恢复待办" };
    }
    const metaPatch: Record<string, MetadataJsonValue> = {
      [QUESTION_DISMISSED_AT_METADATA_KEY]: null,
    };
    const latestHistory = getAgentMetadata(tail.agent as PaseoAgent | undefined)?.[
      HISTORY_METADATA_KEY
    ];
    if (
      latestHistory &&
      typeof latestHistory === "object" &&
      !Array.isArray(latestHistory) &&
      (latestHistory as Record<string, unknown>).kind === "text-question" &&
      (latestHistory as Record<string, unknown>).action === "dismissed"
    ) {
      metaPatch[HISTORY_METADATA_KEY] = null;
    }
    await handle.setMetadata(metaPatch);
    void removeDismissedHistoryOnHost(entry.serverId, entry.agentId, {
      entryId: entry.id,
      kind: "text-question",
      ...(entry.replyAtIso ? { replyAtIso: entry.replyAtIso } : {}),
    }).catch(() => false);
    clearAgentQuestionClientState(entry.serverId, entry.agentId);
    refreshHostById(entry.serverId, true);
    return { status: "restored" };
  }
  return { status: "stale", message: "此类型记录不支持恢复待办，请直接打开原对话" };
}

export async function respondPermissionApproval(
  item: PermissionInboxItem,
  behavior: "allow" | "deny",
  denyReason?: string,
  decisionFeedback?: DecisionFeedbackValue,
): Promise<{ status: "sent" | "stale"; message?: string; feedbackSaved?: boolean }> {
  assertHostOnlineForMutation(item.serverId, item.hostLabel);
  const trimmedReason = denyReason?.trim() || undefined;
  const expectedAction = behavior === "allow" ? ("approved" as const) : ("denied" as const);
  const permResponse =
    behavior === "allow"
      ? `允许 · ${item.requestTitle}`
      : `拒绝 · ${trimmedReason || item.requestTitle}`;
  const { metadataRecord, ledgerRecord } = buildHistoryRecords({
    item,
    action: expectedAction,
    responseText: permResponse,
    responsePreview: permResponse,
  });

  if (hasHostRpcBundle(item.serverId)) {
    const rpc = await respondPermissionOnHost(item.serverId, {
      agentId: item.agentId,
      requestId: item.requestId,
      behavior,
      ...(trimmedReason ? { denyReason: trimmedReason } : {}),
    });
    if (rpc.supported) {
      deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
      recordSettledInboxItem(item.serverId, item.fingerprint);
      timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
      refreshHostById(item.serverId, true);
      if (rpc.result.status === "stale") {
        return {
          status: "stale",
          message: rpc.result.message ?? "该审批已处理，已从收件箱移除",
        };
      }
      const feedbackSaved = await persistSubmittedDecisionFeedback({
        serverId: item.serverId,
        agentId: item.agentId,
        cardId: ledgerRecord.cardId,
        ledgerEntryId: ledgerRecord.id,
        settledAt: new Date(ledgerRecord.handledAtMs).toISOString(),
        decisionFeedback,
      });
      return { status: "sent", ...(feedbackSaved !== undefined ? { feedbackSaved } : {}) };
    }
  }

  const client = borrowClient(item.serverId);
  if (!client) {
    throw new Error(`主机 ${item.hostLabel} 当前不可达`);
  }
  const handle = client.agents.ref(item.agentId);
  let refreshed: Awaited<ReturnType<typeof handle.refresh>> | null;
  try {
    refreshed = await handle.refresh();
  } catch (error) {
    if (isNotFoundError(error)) {
      deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
      recordSettledInboxItem(item.serverId, item.fingerprint);
      refreshHostById(item.serverId, true);
      return { status: "stale", message: "该审批已处理，已从收件箱移除" };
    }
    throw error;
  }
  const stillPending = refreshed?.agent.pendingPermissions?.some(
    (req) => req.id === item.requestId,
  );
  if (!stillPending) {
    deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
    recordSettledInboxItem(item.serverId, item.fingerprint);
    refreshHostById(item.serverId, true);
    return { status: "stale", message: "该审批已处理，已从收件箱移除" };
  }
  const response =
    behavior === "allow"
      ? ({ behavior: "allow" } as const)
      : ({ behavior: "deny", message: trimmedReason || "用户拒绝" } as const);
  try {
    await handle.respondToPermission({
      requestId: item.requestId,
      response,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error ?? "");
    if (
      isNotFoundError(error) ||
      /no pending permission|permission request not found|already resolved|unknown permission request/i.test(msg)
    ) {
      deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
      recordSettledInboxItem(item.serverId, item.fingerprint);
      refreshHostById(item.serverId, true);
      return { status: "stale", message: "该审批已处理，已从收件箱移除" };
    }
    throw error;
  }

  // Fallback path (legacy host without ask-inbox.respond-permission RPC): respondToPermission is
  // fire-and-forget on the wire, so confirm the pending request cleared before recording history.
  let confirmedCleared = false;
  let postAgent: PaseoAgent | null = null;
  for (const waitMs of [0, 35, 120]) {
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    const check = await handle.refresh().catch(() => null);
    if (!check) continue;
    postAgent = check.agent;
    if (!check.agent.pendingPermissions?.some((req) => req.id === item.requestId)) {
      confirmedCleared = true;
      break;
    }
  }
  if (!confirmedCleared) {
    throw new Error("暂未收到服务端审批确认，请重试");
  }

  deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
  recordSettledInboxItem(item.serverId, item.fingerprint);
  const existingHistory = getAgentMetadata(postAgent)?.[HISTORY_METADATA_KEY];
  if (
    existingHistory &&
    typeof existingHistory === "object" &&
    !Array.isArray(existingHistory) &&
    (existingHistory as Record<string, unknown>).cardId === item.requestId &&
    (existingHistory as Record<string, unknown>).action !== expectedAction
  ) {
    timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
    refreshHostById(item.serverId, true);
    return { status: "stale", message: "该审批已由其他端处理，已从收件箱移除" };
  }

  await Promise.all([
    handle.setMetadata({ [HISTORY_METADATA_KEY]: metadataRecord }).catch(() => {}),
    appendHistoryOnHost(item.serverId, ledgerRecord).catch(() => false),
  ]);
  const feedbackSaved = await persistSubmittedDecisionFeedback({
    serverId: item.serverId,
    agentId: item.agentId,
    cardId: ledgerRecord.cardId,
    ledgerEntryId: ledgerRecord.id,
    settledAt: new Date(ledgerRecord.handledAtMs).toISOString(),
    decisionFeedback,
  });
  timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
  refreshHostById(item.serverId, true);
  return { status: "sent", ...(feedbackSaved !== undefined ? { feedbackSaved } : {}) };
}

async function confirmErrorOccurrence(agent: PaseoAgent, item: ErrorInboxItem) {
  if (!item.scheduleToolFailure) {
    return acknowledgmentForShownError(agent, {
      message: item.errorMessage, occurredAt: item.askedAt, turnId: item.turnId,
    }, Date.now());
  }
  // The daemon considers this run successful. Recheck the tool evidence on the originating host.
  const fresh = await refreshHostInboxOnServer(item.serverId, true);
  if (!fresh || fresh.serverId !== item.serverId) throw new Error("暂时无法核对定时任务，请稍后重试");
  const current = fresh.items.find(entry => entry.kind === "error" && entry.scheduleToolFailure &&
    entry.agentId === item.agentId && entry.fingerprint === item.fingerprint);
  return current ? new Date(current.askedAt).toISOString() : null;
}

async function resolveShownError(item: ErrorInboxItem) {
  assertHostOnlineForMutation(item.serverId, item.hostLabel);
  const client = borrowClient(item.serverId);
  if (!client) throw new Error(`主机 ${item.hostLabel} 当前不可达`);
  const handle = client.agents.ref(item.agentId);
  const snapshot = await handle.refresh();
  const acknowledgment = snapshot && await confirmErrorOccurrence(snapshot.agent, item);
  return { handle, acknowledgment: acknowledgment || null };
}

export async function retryErroredAgent(
  item: ErrorInboxItem,
  customPrompt?: string,
  options?: { readonly clearLocalDraft?: boolean },
): Promise<{ status: "sent" | "stale"; message?: string }> {
  const rateLimited = isRateLimitErrorItem(item);
  const { handle, acknowledgment } = await resolveShownError(item);
  if (!acknowledgment) {
    // Error was already handled elsewhere: settle item without erasing the user's unsent follow-up draft.
    recordSettledInboxItem(item.serverId, item.fingerprint);
    timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
    refreshHostById(item.serverId, true);
    return {
      status: "stale",
      message: rateLimited
        ? "这条限额提醒已处理或已更新，已从收件箱移除"
        : "这条错误已处理或已更新，已从收件箱移除",
    };
  }
  const promptText =
    customPrompt?.trim() ||
    (rateLimited
      ? "请检查当前可用模型或等待额度恢复后继续完成原任务。"
      : "请排查刚才的失败原因并继续完成原任务。");
  await handle.send(promptText);
  if (options?.clearLocalDraft !== false) {
    deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
  }
  recordSettledInboxItem(item.serverId, item.fingerprint);
  const { metadataRecord, ledgerRecord } = buildHistoryRecords({
    item,
    action: "retried",
    responseText: promptText,
    responsePreview: promptText,
    replyAtIso: item.occurredAtIso,
  });
  await Promise.all([
    handle
      .setMetadata({
        [ERROR_ACK_AT_METADATA_KEY]: acknowledgment,
        [HISTORY_METADATA_KEY]: metadataRecord,
      })
      .catch(() => {}),
    appendHistoryOnHost(item.serverId, ledgerRecord).catch(() => false),
  ]);
  timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
  refreshHostById(item.serverId, true);
  return { status: "sent" };
}

export async function handoffErroredAgentToBotAction(
  item: ErrorInboxItem,
  note?: string,
  options?: { readonly clearLocalDraft?: boolean },
): Promise<
  | { status: "sent"; botName: string; botAgentId: string }
  | { status: "stale"; message: string }
> {
  assertHostOnlineForMutation(item.serverId, item.hostLabel);
  const rateLimited = isRateLimitErrorItem(item);
  const staleMessage = rateLimited
    ? "这条限额提醒已处理或已更新，已从收件箱移除"
    : "这条错误已处理或已更新，已从收件箱移除";
  const client = borrowClient(item.serverId);
  if (client) {
    let snapshot: Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["refresh"]>> | null;
    try {
      snapshot = await client.agents.ref(item.agentId).refresh();
    } catch (error) {
      if (isNotFoundError(error)) {
        recordSettledInboxItem(item.serverId, item.fingerprint);
        timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
        refreshHostById(item.serverId, true);
        return { status: "stale", message: staleMessage };
      }
      throw error;
    }
    if (snapshot) {
      const acknowledgment = await confirmErrorOccurrence(snapshot.agent, item);
      if (!acknowledgment) {
        recordSettledInboxItem(item.serverId, item.fingerprint);
        timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
        refreshHostById(item.serverId, true);
        return { status: "stale", message: staleMessage };
      }
    }
  }
  const result = await handoffErroredAgentOnHost(item.serverId, {
    agentId: item.agentId,
    errorMessage: item.errorMessage,
    ...(item.occurredAtIso ? { occurredAtIso: item.occurredAtIso } : {}),
    turnId: item.turnId,
    ...(note?.trim() ? { note: note.trim() } : {}),
  });
  if (options?.clearLocalDraft !== false) {
    deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
  }
  recordSettledInboxItem(item.serverId, item.fingerprint);
  timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
  refreshHostById(item.serverId, true);
  return { status: "sent", botName: result.botName, botAgentId: result.botAgentId };
}

export async function acknowledgeErrorItem(
  item: ErrorInboxItem,
): Promise<{ status: "sent" | "stale"; message?: string }> {
  const rateLimited = isRateLimitErrorItem(item);
  const { handle, acknowledgment } = await resolveShownError(item);
  if (!acknowledgment) {
    deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
    recordSettledInboxItem(item.serverId, item.fingerprint);
    timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
    refreshHostById(item.serverId, true);
    return {
      status: "stale",
      message: rateLimited
        ? "这条限额提醒已处理或已更新，已从收件箱移除"
        : "这条错误已处理或已更新，已从收件箱移除",
    };
  }
  const { metadataRecord, ledgerRecord } = buildHistoryRecords({
    item,
    action: "acknowledged",
    replyAtIso: item.occurredAtIso,
  });
  await handle.setMetadata({
    [ERROR_ACK_AT_METADATA_KEY]: acknowledgment,
    [HISTORY_METADATA_KEY]: metadataRecord,
  });
  void appendHistoryOnHost(item.serverId, ledgerRecord).catch(() => false);
  deleteLocalDraft(item.fingerprint, { serverId: item.serverId });
  recordSettledInboxItem(item.serverId, item.fingerprint);
  timelineScanCache.delete(`${item.serverId}/${item.agentId}`);
  refreshHostById(item.serverId, true);
  return { status: "sent" };
}
