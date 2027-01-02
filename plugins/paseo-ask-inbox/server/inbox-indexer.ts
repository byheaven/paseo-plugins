import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  ERROR_ACK_AT_METADATA_KEY,
  QUESTION_DISMISSED_AT_METADATA_KEY,
  formatPermissionDisplayTitle,
  formatPermissionInputPreview,
  isPendingCardVisible,
  isQuestionReplyDismissed,
  isReplyOwnedByStructuredCard,
  parseMetadataTimestampMs,
  parsePendingCardsMetadata,
  type AskCardData,
  type PermissionTitleLike,
} from "../shared/ask-card";
import { collectCompactionTurnIds, isCompactionUserMessage } from "../shared/compaction";
import {
  hasActiveRecoveryMetadata,
  readActiveRecoveryClaim,
  recoveryClaimKey,
} from "../shared/recovery-contract";
import { unresolvedToolFailure } from "./schedule-tool-failure";
import { classifyInboxError } from "../shared/error-occurrence";
import {
  inboxItemSchema,
  shortHostLabel,
  sortInboxItems,
  type HostInboxSnapshot,
} from "../shared/inbox-snapshot";
import {
  asyncQuestionTool,
  buildNativeQuestionItem,
  extractPersistedCodexAsyncQuestions,
} from "../shared/native-questions";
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
  extractParentAgentLink,
  extractScheduleId,
  isSameWorkspaceParentMatch,
  isTruncatedPromptTitle,
  resolveScheduledDisplayTitle,
} from "../shared/project-classifier";
import { fingerprintString, parseReplyQuestions } from "../shared/question-parser";
import {
  extractLatestAssistantReply,
  isNoReplyText,
  parseReportBlocks,
  summarizeReport,
} from "../shared/report-blocks";
import {
  getVerifiedScheduleOutcome,
  SCHEDULE_OUTCOME_METADATA_KEY,
  resolveScheduleOutcome,
} from "../shared/schedule-outcome";
import {
  DEFAULT_ASK_INBOX_CONFIG,
  type AskInboxConfig,
} from "../shared/settings";
import {
  ACTIVE_WINDOW_MS,
  READ_AT_METADATA_KEY,
  type ErrorInboxItem,
  type NativeQuestionInboxItem,
  type PermissionInboxItem,
  type PersistedInboxItem,
  type PrimaryReturnTarget,
  type ProjectClassification,
  type ProjectedTimelineRow,
  type ReportInboxItem,
  type StructuredQuestionInboxItem,
  type TextQuestionInboxItem,
} from "../shared/types";
import { createReplySourceResolver, previouslyVerifiedQuestion } from "../shared/reply-source";
import { listScheduleMeta, type ScheduleMetaEntry } from "./schedule-meta";

type ServerPaseo = PluginHandlerContext["paseo"];
type ListedAgent = Awaited<ReturnType<ServerPaseo["agents"]["list"]>>["entries"][number]["agent"];

interface CachedAgentScan {
  cacheKey: string;
  item: PersistedInboxItem | null;
}

interface CachedActivity {
  cacheKey: string;
  atMs: number;
  retryAfterMs?: number;
}

interface DiskCacheFile {
  version: 1;
  entries: Array<{ agentId: string; cacheKey: string; item: PersistedInboxItem | null }>;
  activity?: Array<CachedActivity & { agentId: string }>;
}

interface HostIdentity {
  serverId: string;
  hostLabel: string;
}

export interface InboxIndexerOptions {
  readonly onPublished?: (snapshot: HostInboxSnapshot, paseo: ServerPaseo) => void;
  readonly waitForReply?: (agent: ListedAgent, requestId: string) => boolean;
  readonly isSettlingFailure?: (agentId: string) => boolean;
  readonly isClaimReleased?: (agentId: string, claimKey: string) => boolean;
  readonly paseoHome?: string;
  readonly cacheFilePath?: string;
  readonly loadSchedules?: (forceRefresh?: boolean) => Promise<readonly ScheduleMetaEntry[]>;
  readonly getPendingAnnotationAgentIds?: () => Promise<readonly string[]>;
  readonly getPendingGoalConfirmCards?: () => Promise<
    readonly { readonly agentId: string; readonly openedAt: number }[]
  >;
  readonly ensureOutboxLoaded?: () => Promise<void>;
  readonly hasActiveForCard?: (agentId: string, cardId: string) => Promise<boolean> | boolean;
  readonly listUncertainTextQuestions?: () => readonly {
    readonly id: string;
    readonly revision: number;
    readonly agentId: string;
    readonly workspaceId: string | null;
    readonly fingerprint: string;
    readonly askedAt: number;
    readonly replyText: string;
    readonly cursor?: { readonly epoch: string; readonly seq: number };
    readonly deliveryError?: string;
    readonly deliveryFailedAt?: string;
    readonly updatedAtMs: number;
  }[];
  readonly getTextQuestionDeliveryFailure?: (
    agentId: string,
    fingerprint: string,
  ) => {
    readonly status?: "failed" | "uncertain";
    readonly error: string;
    readonly failedAt: string;
    readonly attemptId: string;
    readonly revision: number;
  } | null;
  readonly reconcileIntervalMs?: number;
  readonly getConfig?: () => AskInboxConfig;
  readonly now?: () => number;
  readonly persistentPaseo?: ServerPaseo | null;
}

const PAGE_LIMIT = 200;
const MAX_PAGES = 100;
const TIMELINE_CONCURRENCY = 8;
const ACTIVITY_RETRY_MS = 5 * 60_000;
const TAIL_LIMIT = 15;
const BACKFILL_LIMIT = 30;
const CACHE_MAX_ENTRIES = 300;
const DISK_SAVE_DEBOUNCE_MS = 1_000;
const DEFAULT_RECONCILE_INTERVAL_MS = 20_000;
const REFRESH_STALE_MS = 2_000;

function resolvePaseoHome(): string {
  const fromEnv = process.env.PASEO_HOME?.trim();
  return fromEnv || join(homedir(), ".paseo");
}

function storedHistories(home: string, agents: readonly ListedAgent[]): Set<string> {
  const stored = new Set<string>();
  const closed = agents.filter((agent) => agent.status === "closed");
  if (!closed.length) return stored;
  // A history request for a closed agent without a stored timeline can start its provider.
  // Only check for a local scope. All conversation data still comes through the SDK.
  try {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const db = new DatabaseSync(join(home, "paseo.db"), { readOnly: true });
    try {
      const scope = db.prepare(
        "SELECT 1 FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL LIMIT 1",
      );
      for (const agent of closed) {
        if (scope.get(agent.id)) stored.add(agent.id);
      }
    } finally {
      db.close();
    }
  } catch {
    // Older runtimes or incompatible schemas use the prompt fallback for closed agents.
  }
  return stored;
}

function parseIsoMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function agentActivityMs(agent: ListedAgent): number {
  return Math.max(
    parseIsoMs(agent.updatedAt),
    parseIsoMs(agent.lastUserMessageAt),
    parseIsoMs(agent.createdAt),
  );
}

function getAgentMetadata(agent: ListedAgent | null | undefined): Record<string, unknown> | null {
  const raw = (agent as (ListedAgent & { metadata?: unknown }) | null | undefined)?.metadata;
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

function rawTimestampString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return "";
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

async function listAllAgents(paseo: ServerPaseo) {
  const entries: Awaited<ReturnType<ServerPaseo["agents"]["list"]>>["entries"] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await paseo.agents.list({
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

async function listActiveWorkspaceMap(paseo: ServerPaseo): Promise<Map<string, string> | null> {
  const map = new Map<string, string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await paseo.workspaces.list({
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

// Client agent snapshots expose counted background work but omit awaited agents.
function awaitsAgent(agent: ListedAgent & { readonly waitingOn?: number }): boolean {
  const work = agent.backgroundWork;
  return (agent.waitingOn ?? 0) > (work?.runningCount ?? work?.count ?? 0);
}

function snapshotSignature(snapshot: HostInboxSnapshot, latestPromptMs: number): string {
  return JSON.stringify({
    latestPromptMs,
    serverId: snapshot.serverId,
    hostLabel: snapshot.hostLabel,
    primaryReturnTarget: snapshot.primaryReturnTarget,
    primaryReturnCandidates: snapshot.primaryReturnCandidates ?? [],
    workspaceActivityAtMs: snapshot.workspaceActivityAtMs,
    awaitingWorkspaceIds: snapshot.awaitingWorkspaceIds,
    rateLimitedAgentIds: snapshot.rateLimitedAgentIds,
    pendingAnnotationAgentIds: snapshot.pendingAnnotationAgentIds,
    items: snapshot.items,
  });
}

function activityCacheKey(agent: ListedAgent): string {
  // Metadata writes can invalidate a scan without advancing the conversation.
  return `${agent.updatedAt}|${agent.lastUserMessageAt}|${agent.status}`;
}

const ACTIVITY_TYPES = new Set([
  "user_message", "assistant_message", "tool_call", "reasoning", "todo", "error",
]);

export function latestActivityMs(rows: readonly ProjectedTimelineRow[]): number {
  const compactionTurns = collectCompactionTurnIds(rows);
  let latest = 0;
  for (const row of rows) {
    if (!ACTIVITY_TYPES.has(row.item.type) || isCompactionUserMessage(row.item)) continue;
    if (row.turnId && compactionTurns.has(row.turnId)) continue;
    latest = Math.max(latest, parseIsoMs(row.timestamp));
  }
  return latest;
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

function findFirstPromptText(rows: readonly ProjectedTimelineRow[]): string {
  const row = rows.find(
    (entry) =>
      entry.item.type === "user_message" &&
      typeof entry.item.text === "string" &&
      !isCompactionUserMessage(entry.item),
  );
  return typeof row?.item.text === "string" ? row.item.text : "";
}

export class InboxIndexer {
  private readonly paseoHome: string;
  private readonly cacheFilePath: string;
  private readonly loadSchedules: (forceRefresh?: boolean) => Promise<readonly ScheduleMetaEntry[]>;
  private readonly getPendingAnnotationAgentIds?: () => Promise<readonly string[]>;
  private readonly getPendingGoalConfirmCards?: () => Promise<
    readonly { readonly agentId: string; readonly openedAt: number }[]
  >;
  private readonly reconcileIntervalMs: number;
  private readonly getConfig: () => AskInboxConfig;
  private readonly now: () => number;
  private readonly scanCache = new Map<string, CachedAgentScan>();
  private readonly trackedReports = new Map<string, ReportInboxItem>();
  private readonly trackedTextQuestions = new Map<string, TextQuestionInboxItem>();
  private readonly trackedErrors = new Map<string, ErrorInboxItem>();
  private readonly trackedPermissions = new Map<
    string,
    PermissionInboxItem | NativeQuestionInboxItem
  >();
  private readonly scheduleMetaCache = new Map<string, ScheduleMetaEntry>();
  private readonly activityByAgent = new Map<string, CachedActivity>();
  private readonly listeners = new Set<(snapshot: HostInboxSnapshot) => void>();
  private readonly acceptedCards = new Set<string>();
  private readonly acceptedTextQuestions = new Set<string>();

  private cacheLoaded = false;
  private diskDirty = false;
  private diskSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private claimRecheckTimer: ReturnType<typeof setTimeout> | null = null;
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private hostIdentity: HostIdentity | null = null;
  private persistentPaseo: ServerPaseo | null = null;
  private lastPaseo: ServerPaseo | null = null;
  private currentSnapshot: HostInboxSnapshot | null = null;
  private currentSignature = "";
  private revision = 0;
  private inFlight: Promise<HostInboxSnapshot> | null = null;
  private pendingRecompute = false;
  private pendingBypassCache = false;
  private disposed = false;

  private readonly instanceId = randomUUID();
  private backgroundActivity: Promise<void> | null = null;
  private lastScanIncomplete = true;
  private lastScanFailedAgentIds: ReadonlySet<string> = new Set();

  constructor(private readonly options: InboxIndexerOptions = {}) {
    this.paseoHome = options.paseoHome ?? resolvePaseoHome();
    this.cacheFilePath = options.cacheFilePath ??
      join(this.paseoHome, "plugin-data", "paseo-ask-inbox", "index-cache.json");
    this.loadSchedules = options.loadSchedules ?? listScheduleMeta;
    this.getPendingAnnotationAgentIds = options.getPendingAnnotationAgentIds;
    this.getPendingGoalConfirmCards = options.getPendingGoalConfirmCards;
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS;
    this.getConfig = options.getConfig ?? (() => DEFAULT_ASK_INBOX_CONFIG);
    this.now = options.now ?? Date.now;
    this.persistentPaseo = options.persistentPaseo ?? null;
    this.lastPaseo = this.persistentPaseo;
  }

  adoptPersistentPaseo(paseo: ServerPaseo): void {
    this.persistentPaseo = paseo;
    this.lastPaseo = paseo;
  }

  private resolveBackgroundPaseo(paseo?: ServerPaseo | null): ServerPaseo | null {
    return this.persistentPaseo ?? paseo ?? this.lastPaseo;
  }

  invalidateAllForSettingsChange(): void {
    this.hostIdentity = null;
    if (this.scanCache.size > 0) {
      this.scanCache.clear();
      this.markDiskDirty();
    }
    if (this.lastPaseo && !this.disposed) {
      this.scheduleRefresh(this.lastPaseo, 40);
    }
  }

  peekSnapshot(): HostInboxSnapshot | null {
    return this.currentSnapshot;
  }

  getLastScanHealth(): {
    readonly incomplete: boolean;
    readonly failedAgentIds: ReadonlySet<string>;
  } {
    return {
      incomplete: this.lastScanIncomplete,
      failedAgentIds: this.lastScanFailedAgentIds,
    };
  }

  isStale(maxAgeMs = REFRESH_STALE_MS): boolean {
    if (!this.currentSnapshot) return true;
    return this.now() - this.currentSnapshot.generatedAtMs >= maxAgeMs;
  }

  subscribe(listener: (snapshot: HostInboxSnapshot) => void): () => void {
    this.listeners.add(listener);
    this.syncReconcileTimer();
    return () => {
      this.listeners.delete(listener);
      this.syncReconcileTimer();
    };
  }

  invalidateAgent(agentId: string): void {
    const activity = this.activityByAgent.get(agentId);
    if (activity) activity.cacheKey = "";
    if (this.scanCache.delete(agentId)) {
      this.markDiskDirty();
    }
  }

  acceptCard(agentId: string, cardId: string): void {
    this.acceptedCards.add(JSON.stringify([agentId, cardId]));
    if (!this.currentSnapshot) return;
    const items = this.currentSnapshot.items.filter(item => !this.isAcceptedItem(item));
    if (items.length === this.currentSnapshot.items.length) return;
    this.currentSignature = "";
    this.currentSnapshot = { ...this.currentSnapshot, items, revision: ++this.revision };
    for (const listener of this.listeners) listener(this.currentSnapshot);
  }

  unacceptCard(agentId: string, cardId: string): void {
    this.acceptedCards.delete(JSON.stringify([agentId, cardId]));
    this.invalidateAgent(agentId);
    this.scheduleRefreshIfKnown(30);
  }

  acceptTextQuestion(agentId: string, fingerprint: string): void {
    this.acceptedTextQuestions.add(JSON.stringify([agentId, fingerprint]));
    if (!this.currentSnapshot) return;
    const items = this.currentSnapshot.items.filter(item => !this.isAcceptedItem(item));
    if (items.length === this.currentSnapshot.items.length) return;
    this.currentSignature = "";
    this.currentSnapshot = { ...this.currentSnapshot, items, revision: ++this.revision };
    for (const listener of this.listeners) listener(this.currentSnapshot);
  }

  unacceptTextQuestion(agentId: string, fingerprint: string): void {
    this.acceptedTextQuestions.delete(JSON.stringify([agentId, fingerprint]));
    this.invalidateAgent(agentId);
    this.scheduleRefreshIfKnown(30);
  }

  private isAcceptedItem(item: PersistedInboxItem): boolean {
    if (item.kind === "structured-question") {
      return this.acceptedCards.has(JSON.stringify([item.agentId, item.cardId]));
    }
    if (item.kind === "text-question") {
      if (item.deliveryStatus === "uncertain") return false;
      return this.acceptedTextQuestions.has(JSON.stringify([item.agentId, item.fingerprint]));
    }
    return false;
  }

  getTrackedReport(agentId: string): ReportInboxItem | null {
    return this.trackedReports.get(agentId) ?? null;
  }

  /** True when this agent is a known unread report, or before the first scan populates the index. */
  isMaybeReportAgent(agentId: string): boolean {
    return this.trackedReports.has(agentId) || !this.currentSnapshot;
  }

  clearTrackedReport(agentId: string): void {
    this.trackedReports.delete(agentId);
  }

  getTrackedTextQuestion(agentId: string): TextQuestionInboxItem | null {
    return this.trackedTextQuestions.get(agentId) ?? null;
  }

  clearTrackedTextQuestion(agentId: string): void {
    this.trackedTextQuestions.delete(agentId);
  }

  getTrackedError(agentId: string): ErrorInboxItem | null {
    return this.trackedErrors.get(agentId) ?? null;
  }

  clearTrackedError(agentId: string): void {
    this.trackedErrors.delete(agentId);
  }

  getTrackedPermission(
    agentId: string,
    requestId: string,
  ): PermissionInboxItem | NativeQuestionInboxItem | null {
    return this.trackedPermissions.get(`${agentId}:${requestId}`) ?? null;
  }

  clearTrackedPermission(agentId: string, requestId: string): void {
    this.trackedPermissions.delete(`${agentId}:${requestId}`);
  }

  private async resolveSchedule(scheduleId: string): Promise<ScheduleMetaEntry | undefined> {
    const cached = this.scheduleMetaCache.get(scheduleId);
    if (cached) return cached;
    const loaded = await this.loadSchedules(false).catch(() => [] as readonly ScheduleMetaEntry[]);
    for (const entry of loaded) {
      this.scheduleMetaCache.set(entry.id, entry);
    }
    return this.scheduleMetaCache.get(scheduleId);
  }

  async getScheduleName(scheduleId: string): Promise<string | undefined> {
    return (await this.resolveSchedule(scheduleId))?.name;
  }

  async isReportSchedule(scheduleId: string): Promise<boolean> {
    return !(await this.resolveSchedule(scheduleId))?.archiveOnFinish;
  }

  scheduleRefreshIfKnown(delayMs = 150): void {
    const bg = this.resolveBackgroundPaseo();
    if (bg) {
      this.scheduleRefresh(bg, delayMs);
    }
  }

  scheduleRefresh(paseo: ServerPaseo, delayMs = 150): void {
    if (this.disposed) return;
    const bg = this.resolveBackgroundPaseo(paseo) ?? paseo;
    this.lastPaseo = bg;
    if (this.debounceTimer !== null) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      const runPaseo = this.resolveBackgroundPaseo();
      if (this.disposed || !runPaseo) return;
      void this.refresh(runPaseo).catch(() => {});
    }, delayMs);
  }

  async ensureSnapshot(paseo: ServerPaseo): Promise<HostInboxSnapshot> {
    this.lastPaseo = this.persistentPaseo ?? paseo;
    if (this.currentSnapshot) return this.currentSnapshot;
    return this.refresh(paseo);
  }

  async getSnapshot(
    paseo: ServerPaseo,
    options: { force?: boolean } = {},
  ): Promise<HostInboxSnapshot> {
    this.lastPaseo = this.persistentPaseo ?? paseo;
    if (!options.force && this.currentSnapshot && !this.isStale()) {
      return this.currentSnapshot;
    }
    return this.refresh(paseo, { bypassCache: options.force === true });
  }

  async refresh(
    paseo: ServerPaseo,
    options: { bypassCache?: boolean } = {},
  ): Promise<HostInboxSnapshot> {
    this.lastPaseo = this.persistentPaseo ?? paseo;
    if (this.inFlight) {
      this.pendingRecompute = true;
      if (options.bypassCache) this.pendingBypassCache = true;
      return this.inFlight;
    }

    const run = (async (): Promise<HostInboxSnapshot> => {
      let bypass = options.bypassCache === true;
      let latest = await this.computeSnapshot(paseo, bypass);
      while (!this.disposed && this.pendingRecompute) {
        this.pendingRecompute = false;
        bypass = this.pendingBypassCache;
        this.pendingBypassCache = false;
        latest = await this.computeSnapshot(this.lastPaseo ?? paseo, bypass);
      }
      return latest;
    })();

    this.inFlight = run;
    try {
      return await run;
    } finally {
      if (this.inFlight === run) {
        this.inFlight = null;
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.claimRecheckTimer !== null) {
      clearTimeout(this.claimRecheckTimer);
      this.claimRecheckTimer = null;
    }
    if (this.reconcileTimer !== null) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.diskSaveTimer !== null) {
      clearTimeout(this.diskSaveTimer);
      this.diskSaveTimer = null;
    }
    this.listeners.clear();
  }

  private syncReconcileTimer(): void {
    if (this.disposed || this.listeners.size === 0) {
      if (this.reconcileTimer !== null) {
        clearInterval(this.reconcileTimer);
        this.reconcileTimer = null;
      }
      return;
    }
    if (this.reconcileTimer === null && this.reconcileIntervalMs > 0) {
      this.reconcileTimer = setInterval(() => {
        if (!this.disposed && this.lastPaseo && this.listeners.size > 0) {
          void this.refresh(this.lastPaseo).catch(() => {});
        }
      }, this.reconcileIntervalMs);
    }
  }

  private async ensureDiskCacheLoaded(): Promise<void> {
    if (this.cacheLoaded) return;
    this.cacheLoaded = true;
    try {
      const text = await readFile(this.cacheFilePath, "utf8");
      const parsed = JSON.parse(text) as Partial<DiskCacheFile> | null;
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) return;
      if (Array.isArray(parsed.activity)) {
        for (const entry of parsed.activity) {
          if (
            typeof entry?.agentId === "string" &&
            typeof entry.cacheKey === "string" &&
            Number.isSafeInteger(entry.atMs) && entry.atMs >= 0
          ) {
            this.activityByAgent.set(entry.agentId, {
              cacheKey: entry.cacheKey,
              atMs: entry.atMs,
              retryAfterMs: typeof entry.retryAfterMs === "number" ? entry.retryAfterMs : undefined,
            });
          }
        }
      }
      for (const entry of parsed.entries) {
        if (
          !entry ||
          typeof entry.agentId !== "string" ||
          typeof entry.cacheKey !== "string"
        ) {
          continue;
        }
        if (entry.item === null) {
          this.setCacheEntry(entry.agentId, { cacheKey: entry.cacheKey, item: null });
          continue;
        }
        const validated = inboxItemSchema.safeParse(entry.item);
        if (validated.success && validated.data.kind === "text-question" && !validated.data.replySource) {
          this.markDiskDirty();
          continue;
        }
        if (validated.success) {
          this.setCacheEntry(entry.agentId, { cacheKey: entry.cacheKey, item: validated.data });
        }
      }
    } catch {
      return;
    }
  }

  private setCacheEntry(agentId: string, entry: CachedAgentScan): void {
    if (!this.scanCache.has(agentId) && this.scanCache.size >= CACHE_MAX_ENTRIES) {
      const oldest = this.scanCache.keys().next().value;
      if (oldest !== undefined) this.scanCache.delete(oldest);
    }
    this.scanCache.set(agentId, entry);
    if (entry.item?.kind === "report") {
      this.trackedReports.set(agentId, entry.item);
    }
  }

  private markDiskDirty(): void {
    if (this.disposed) return;
    this.diskDirty = true;
    if (this.diskSaveTimer !== null) return;
    this.diskSaveTimer = setTimeout(() => {
      this.diskSaveTimer = null;
      void this.flushDiskCache();
    }, DISK_SAVE_DEBOUNCE_MS);
  }

  async flushDiskCache(): Promise<void> {
    if (!this.diskDirty) return;
    this.diskDirty = false;
    const payload: DiskCacheFile = {
      version: 1,
      activity: Array.from(this.activityByAgent, ([agentId, value]) => ({ agentId, ...value })),
      entries: Array.from(this.scanCache.entries(), ([agentId, value]) => ({
        agentId,
        cacheKey: value.cacheKey,
        item: value.item,
      })),
    };
    const tmpPath = `${this.cacheFilePath}.tmp.${process.pid}.${this.now()}`;
    try {
      await mkdir(dirname(this.cacheFilePath), { recursive: true });
      await writeFile(tmpPath, JSON.stringify(payload), "utf8");
      await rename(tmpPath, this.cacheFilePath);
    } catch {
      return;
    }
  }

  private async resolveHostIdentity(paseo: ServerPaseo): Promise<HostIdentity> {
    if (this.hostIdentity) return this.hostIdentity;
    const stripPrefix = this.getConfig().hostLabelStripPrefix;
    try {
      const listed = await paseo.hosts?.list?.();
      const self = listed?.self;
      if (self?.serverId) {
        this.hostIdentity = {
          serverId: self.serverId,
          hostLabel: shortHostLabel(self.label || self.serverId, stripPrefix),
        };
        return this.hostIdentity;
      }
    } catch {
    }

    let serverId = "";
    try {
      serverId = (await readFile(join(resolvePaseoHome(), "server-id"), "utf8")).trim();
    } catch {
      serverId = "";
    }
    const fallbackLabel = shortHostLabel(
      hostname().replace(/\.local$/i, "") || serverId || "Host",
      stripPrefix,
    );
    const identity: HostIdentity = {
      serverId: serverId || "local",
      hostLabel: fallbackLabel,
    };
    if (serverId) {
      this.hostIdentity = identity;
    }
    return identity;
  }

  private async computeSnapshot(
    paseo: ServerPaseo,
    bypassCache: boolean,
  ): Promise<HostInboxSnapshot> {
    await Promise.all([
      this.ensureDiskCacheLoaded(),
      this.options.ensureOutboxLoaded?.().catch(() => {}),
    ]);
    const absent = new Set(this.acceptedCards);
    const absentTextQuestions = new Set(this.acceptedTextQuestions);
    const nowMs = this.now();
    let scanIncomplete = false;
    const [identity, agentEntries, activeWorkspaces, schedules] = await Promise.all([
      this.resolveHostIdentity(paseo),
      listAllAgents(paseo),
      listActiveWorkspaceMap(paseo).catch(() => {
        scanIncomplete = true;
        return null;
      }),
      this.loadSchedules(bypassCache).catch(() => {
        scanIncomplete = true;
        return [] as readonly ScheduleMetaEntry[];
      }),
    ]);

    const scheduleMap = new Map<string, ScheduleMetaEntry>();
    this.scheduleMetaCache.clear();
    for (const schedule of schedules) {
      scheduleMap.set(schedule.id, schedule);
      this.scheduleMetaCache.set(schedule.id, schedule);
    }

    const activeAgentIds = new Set<string>();
    const workspaceByAgentId = new Map<string, string | null>();
    for (const entry of agentEntries) {
      activeAgentIds.add(entry.agent.id);
      workspaceByAgentId.set(entry.agent.id, entry.agent.workspaceId ?? null);
    }

    const items: PersistedInboxItem[] = [];
    const hiddenErrors: ErrorInboxItem[] = [];
    const rateLimitedAgentIds: string[] = [];
    const workspaceAgents: ListedAgent[] = [];
    const awaitingWorkspaceIds = new Set<string>();
    const competingQuestions: NativeQuestionInboxItem[][] = [];
    const botChats: Array<{ bot: BotIdentity; target: PrimaryReturnTarget }> = [];
    let hasClaimSuppressedAgent = false;
    const textCandidates: Array<{
      agent: ListedAgent;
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

      if (agent.workspaceId && !agent.background && awaitsAgent(agent)) {
        awaitingWorkspaceIds.add(agent.workspaceId);
      }
      const parentLink = extractParentAgentLink(agent);
      const sameWorkspaceChild = isSameWorkspaceParentMatch({
        agentId: agent.id,
        workspaceId: agent.workspaceId,
        hostServerId: identity.serverId,
        parentLink,
        parentWorkspaceId: parentLink && workspaceByAgentId.get(parentLink.parentAgentId),
      });
      if (sameWorkspaceChild && this.activityByAgent.delete(agent.id)) this.markDiskDirty();
      if (agent.workspaceId && !agent.background && !sameWorkspaceChild) {
        workspaceAgents.push(agent);
      }

      const rawWsTitle =
        (agent.workspaceId ? activeWorkspaces?.get(agent.workspaceId) : undefined) ||
        entry.project?.workspaceName?.trim() ||
        entry.project?.projectName?.trim() ||
        null;
      const wsTitle = isBot && rawWsTitle?.toLowerCase() === "bot" ? null : rawWsTitle;
      const scheduleId = extractScheduleId(agent.labels);
      const rawTitle = agent.title?.trim() || wsTitle || agent.id.slice(0, 8);
      const agentTitle = scheduleId
        ? resolveScheduledDisplayTitle({ rawTitle, scheduleName: scheduleMap.get(scheduleId)?.name })
        : rawTitle;

      if (bot && isLiveBotChat(agent)) {
        botChats.push({
          bot,
          target: {
            serverId: identity.serverId,
            agentId: agent.id,
            label: botDisplayName(bot, { agentTitle, workspaceTitle: wsTitle }),
          },
        });
      }

      const config = this.getConfig();
      const project = classifyBusinessProject({
        cwd: agent.cwd,
        projectName: entry.project?.projectName,
        workspaceTitle: wsTitle,
        agentTitle,
        bot,
        rules: config.projectRules,
        promptTitlePathMarkers: config.promptTitlePathMarkers,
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
          fingerprint: `perm:${identity.serverId}:${agent.id}:${req.id}`,
          kind: "permission",
          serverId: identity.serverId,
          hostLabel: identity.hostLabel,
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
      const nativeItems: NativeQuestionInboxItem[] = [];
      for (const req of pendingQuestions) {
        if (this.options.waitForReply?.(agent, req.id)) continue;
        const nativeItem = buildNativeQuestionItem({
          serverId: identity.serverId,
          hostLabel: identity.hostLabel,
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
          nativeItems.push(nativeItem);
        }
      }

      if (!nativeItems.length && agent.status === "closed") {
        const persisted = extractPersistedCodexAsyncQuestions({
          serverId: identity.serverId,
          hostLabel: identity.hostLabel,
          agentId: agent.id,
          workspaceId: agent.workspaceId ?? null,
          agentTitle,
          workspaceTitle: wsTitle,
          provider: agent.provider,
          project,
          isBot,
          scheduleId,
          askedAt: agentActivityMs(agent) || nowMs,
          persistence: (agent as ListedAgent & { persistence?: unknown }).persistence,
        });
        nativeItems.push(...persisted);
      }
      items.push(...nativeItems);
      if (nativeItems.length && nativeItems.length + approvalCount > 1) {
        competingQuestions.push(nativeItems);
      }

      const activityAt = agentActivityMs(agent);
      const pendingCards = parsePendingCardsMetadata(meta);
      for (const pendingCard of pendingCards) {
        absent.delete(JSON.stringify([agent.id, pendingCard.cardId]));
        if (!isPendingCardVisible(pendingCard, agent.status)) continue;
        if (
          await Promise.resolve(this.options.hasActiveForCard?.(agent.id, pendingCard.cardId)).catch(
            () => false,
          )
        ) {
          continue;
        }
        const cardCreatedMs = parseIsoMs(pendingCard.createdAt) || activityAt || nowMs;
        const structuredItem: StructuredQuestionInboxItem = {
          fingerprint: `card:${identity.serverId}:${agent.id}:${pendingCard.cardId}`,
          kind: "structured-question",
          serverId: identity.serverId,
          hostLabel: identity.hostLabel,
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
      const activeClaim = readActiveRecoveryClaim(meta, nowMs);
      if (activeClaim && !this.options.isClaimReleased?.(agent.id, recoveryClaimKey(activeClaim))) {
        hasClaimSuppressedAgent = true;
        continue;
      }
      if (this.options.isSettlingFailure?.(agent.id)) {
        continue;
      }

      let parentLookupFailed = false;
      const errorDisposition = await classifyInboxError({
        agent,
        hostServerId: identity.serverId,
        nowMs,
        activeWindowMs: ACTIVE_WINDOW_MS,
        knownWorkspaceByAgentId: workspaceByAgentId,
        lookupParentWorkspaceId: async (parentId) => {
          try {
            return (await paseo.agents.ref(parentId).refresh())?.agent.workspaceId ?? null;
          } catch {
            parentLookupFailed = true;
            return null;
          }
        },
      });
      if (parentLookupFailed) {
        scanIncomplete = true;
      }
      if (errorDisposition.kind === "suppressed_same_workspace_child") {
        continue;
      }
      if (errorDisposition.kind === "surface") {
        const error = errorDisposition.error;
        const occurredAtIso = error.occurredAt ? new Date(error.occurredAt).toISOString() : "";
        const errorItem: ErrorInboxItem = {
          fingerprint: `err:${identity.serverId}:${agent.id}:${occurredAtIso}:${fingerprintString(error.message)}`,
          kind: "error",
          serverId: identity.serverId,
          hostLabel: identity.hostLabel,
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
        };
        if (error.failureKind === "rate_limit") {
          // Keep unhandled quota stops out of Inbox lists/counts while preserving tracked error state
          // for direct push notifications, turn-retry cleanup, and Workspaces row badges.
          hiddenErrors.push(errorItem);
          rateLimitedAgentIds.push(agent.id);
        } else {
          items.push(errorItem);
        }
        continue;
      }

      if (nativeItems.length || approvalCount > 0) continue;
      textCandidates.push({
        agent,
        agentTitle,
        workspaceTitle: wsTitle,
        projectName: entry.project?.projectName ?? null,
        project,
        isBot,
        scheduleId,
        pendingCards,
        listReadAtRaw: rawTimestampString(meta?.[READ_AT_METADATA_KEY]),
        listDismissedAtRaw: rawTimestampString(meta?.[QUESTION_DISMISSED_AT_METADATA_KEY]),
      });
    }

    // A conversation with competing requests opens an individual form instead of AgentChat.
    await runWithConcurrency(competingQuestions, TIMELINE_CONCURRENCY, async (questions) => {
      const asyncQuestions = questions.filter(q => asyncQuestionTool({ name: q.requestName }) === "request_user_input_async");
      if (!asyncQuestions.length) return;
      const page = await paseo.agents.ref(questions[0]!.agentId).timeline.refetch({
        direction: "tail", projection: "projected", limit: BACKFILL_LIMIT,
      }).catch(() => null);
      if (!page || page.error || page.gap || page.staleCursor) return;
      for (const question of asyncQuestions) {
        const tool = page.entries.find(entry => entry.item.type === "tool_call" &&
          asyncQuestionTool(entry.item) === "request_user_input_async" &&
          `permission-${entry.item.callId}` === question.requestId);
        if (!tool?.turnId) continue;
        const reply = page.entries.findLast(entry =>
          entry.turnId === tool.turnId && entry.seqStart > tool.seqEnd && entry.item.type === "assistant_message");
        if (reply?.item.type === "assistant_message") question.precedingContext = reply.item.text;
      }
    });
    const sources = createReplySourceResolver(paseo, identity.serverId, {
      entries: agentEntries, candidates: textCandidates,
    });
    const failedScans = new Set<string>();
    const textResults = await runWithConcurrency(
      textCandidates,
      TIMELINE_CONCURRENCY,
      async (candidate): Promise<PersistedInboxItem | null> => {
        const {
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
        } = candidate;
        const source = await sources.resolve(agent);
        const cached = this.scanCache.get(agent.id);
        const retained = source === undefined
          ? previouslyVerifiedQuestion(agent, cached?.item ?? this.getTrackedTextQuestion(agent.id))
          : null;
        const replySource = source ?? retained?.replySource ?? null;
        const needsNativeRefresh = agent.status === "closed" && agent.provider === "codex" &&
          (agent as ListedAgent & { persistence?: unknown }).persistence === undefined;
        if (!replySource && (!needsNativeRefresh || cached?.item?.kind === "text-question" ||
            cached?.item?.kind === "report")) {
          if (this.scanCache.delete(agent.id)) this.markDiskDirty();
          this.trackedReports.delete(agent.id);
          if (!needsNativeRefresh) return null;
        }
        const knownSchedule = scheduleId ? scheduleMap.get(scheduleId) : undefined;
        const pendingCardIdsKey = pendingCards
          .map((card) => `${card.cardId}:${card.originTurnId ?? ""}`)
          .join(",");
        const listScheduleOutcomeRaw = JSON.stringify(
          getAgentMetadata(agent)?.[SCHEDULE_OUTCOME_METADATA_KEY] ?? null,
        );
        const scheduleKey = scheduleId ? JSON.stringify([
          scheduleId, agent.labels?.["paseo.schedule-run"], getAgentMetadata(agent)?.[ERROR_ACK_AT_METADATA_KEY],
        ]) : "";
        const cacheKey = `${identity.serverId}|${JSON.stringify([replySource, agent.workspaceId])}|${isBot}|${agent.updatedAt ?? ""}|${agent.lastUserMessageAt ?? ""}|${agent.status}|${scheduleKey}|${knownSchedule?.name ?? ""}|${knownSchedule?.archiveOnFinish ?? ""}|${listReadAtRaw}|${listDismissedAtRaw}|${listScheduleOutcomeRaw}|${pendingCardIdsKey}|${agentTitle}|${workspaceTitle ?? ""}`;
        if (!bypassCache) {
          if (cached && cached.cacheKey === cacheKey) {
            return cached.item
              ? {
                  ...cached.item,
                  hostLabel: identity.hostLabel,
                  isBot,
                  scheduleId: cached.item.scheduleId ?? scheduleId,
                }
              : null;
          }
        }

        const scanned = await this.scanAgentTail({
          replySource,
          retained,
          needsNativeRefresh,
          paseo,
          identity,
          nowMs,
          scheduleMap,
          agent,
          agentTitle,
          workspaceTitle,
          projectName,
          project,
          isBot,
          scheduleId,
          pendingCards,
        });
        if (scanned.cacheable && (source !== undefined || scanned.item?.kind === "native-question")) {
          this.setCacheEntry(agent.id, { cacheKey, item: scanned.item });
          this.markDiskDirty();
        } else if (!scanned.cacheable) {
          failedScans.add(agent.id);
          if (retained) return retained;
        }
        return scanned.item;
      },
    ).finally(sources.dispose);

    for (const item of textResults) {
      if (!item) continue;
      if (item.kind === "text-question") {
        absentTextQuestions.delete(JSON.stringify([item.agentId, item.fingerprint]));
        const failure = this.options.getTextQuestionDeliveryFailure?.(item.agentId, item.fingerprint);
        items.push(
          failure
            ? {
                ...item,
                deliveryStatus: failure.status ?? "failed",
                deliveryError: failure.error,
                deliveryFailedAt: failure.failedAt,
                deliveryAttemptId: failure.attemptId,
                deliveryRevision: failure.revision,
              }
            : item,
        );
      } else {
        items.push(item);
      }
    }

    // Surface unresolved `uncertain` text-questions independently from tail scanning so new chat
    // turns, newer questions, or legacy dismissals can never hide an active FIFO head blocker.
    const uncertainOutboxEntries = this.options.listUncertainTextQuestions?.() ?? [];
    if (uncertainOutboxEntries.length > 0) {
      const existingTextKeys = new Set(
        items
          .filter((item): item is TextQuestionInboxItem => item.kind === "text-question")
          .map((item) => `${item.agentId}::${item.fingerprint}`),
      );
      const liveEntryByAgentId = new Map(
        agentEntries
          .filter((e) => !e.agent.archivedAt)
          .map((e) => [e.agent.id, e] as const),
      );
      const config = this.getConfig();
      for (const entry of uncertainOutboxEntries) {
        const dedupeKey = `${entry.agentId}::${entry.fingerprint}`;
        if (existingTextKeys.has(dedupeKey)) continue;
        const listed = liveEntryByAgentId.get(entry.agentId);
        if (!listed) continue;
        const agent = listed.agent;
        const bot = residentBot(agent);
        const isBot = bot !== null;
        const rawWsTitle =
          (agent.workspaceId ? activeWorkspaces?.get(agent.workspaceId) : undefined) ||
          listed.project?.workspaceName?.trim() ||
          listed.project?.projectName?.trim() ||
          null;
        const wsTitle = isBot && rawWsTitle?.toLowerCase() === "bot" ? null : rawWsTitle;
        const scheduleId = extractScheduleId(agent.labels);
        const rawTitle = agent.title?.trim() || wsTitle || agent.id.slice(0, 8);
        const agentTitle = scheduleId
          ? resolveScheduledDisplayTitle({
              rawTitle,
              scheduleName: scheduleMap.get(scheduleId)?.name,
              promptTitlePathMarkers: config.promptTitlePathMarkers,
            })
          : rawTitle;
        const project = classifyBusinessProject({
          cwd: agent.cwd,
          projectName: listed.project?.projectName,
          workspaceTitle: wsTitle,
          agentTitle,
          bot,
          contentPreview: entry.replyText,
          rules: config.projectRules,
          promptTitlePathMarkers: config.promptTitlePathMarkers,
        });
        const parsed = parseReplyQuestions(entry.replyText);
        const synthesized: TextQuestionInboxItem = {
          fingerprint: entry.fingerprint,
          kind: "text-question",
          replySource: "standalone",
          serverId: identity.serverId,
          hostLabel: identity.hostLabel,
          agentId: entry.agentId,
          workspaceId: agent.workspaceId ?? entry.workspaceId ?? null,
          agentTitle,
          workspaceTitle: wsTitle,
          provider: agent.provider,
          projectKey: project.key,
          projectLabel: project.label,
          projectOrder: project.order,
          isBot,
          scheduleId,
          askedAt: entry.askedAt,
          questions:
            parsed?.questions.length
              ? parsed.questions
              : [
                  {
                    id: "q-1",
                    number: 1,
                    title: "回复回执待确认",
                    options: [],
                    multiSelect: false,
                    allowCustom: true,
                  },
                ],
          precedingContext: parsed?.precedingContext ?? "",
          replyPromptSummary: parsed?.replyPromptSummary ?? "",
          replyText: entry.replyText,
          ...(entry.cursor ? { cursor: entry.cursor } : {}),
          deliveryStatus: "uncertain",
          deliveryError: entry.deliveryError || "回执尚未确认，暂不自动重发",
          deliveryFailedAt: entry.deliveryFailedAt ?? new Date(entry.updatedAtMs).toISOString(),
          deliveryAttemptId: entry.id,
          deliveryRevision: entry.revision,
        };
        existingTextKeys.add(dedupeKey);
        items.push(synthesized);
      }
    }

    const activePermissionKeys = new Set<string>();
    const activeTextQuestionAgents = new Set<string>();
    const activeErrorAgents = new Set<string>();
    for (const item of items) {
      if (item.kind === "permission" || item.kind === "native-question") {
        const key = `${item.agentId}:${item.requestId}`;
        activePermissionKeys.add(key);
        this.trackedPermissions.set(key, item);
      } else if (item.kind === "text-question") {
        activeTextQuestionAgents.add(item.agentId);
        this.trackedTextQuestions.set(item.agentId, item);
      } else if (item.kind === "error") {
        activeErrorAgents.add(item.agentId);
        this.trackedErrors.set(item.agentId, item);
      }
    }
    for (const hiddenError of hiddenErrors) {
      activeErrorAgents.add(hiddenError.agentId);
      this.trackedErrors.set(hiddenError.agentId, hiddenError);
    }
    for (const key of Array.from(this.trackedPermissions.keys())) {
      if (!activePermissionKeys.has(key)) {
        this.trackedPermissions.delete(key);
      }
    }
    for (const agentId of Array.from(this.trackedTextQuestions.keys())) {
      if (!activeTextQuestionAgents.has(agentId)) {
        this.trackedTextQuestions.delete(agentId);
      }
    }
    for (const agentId of Array.from(this.trackedErrors.keys())) {
      if (!activeErrorAgents.has(agentId)) {
        this.trackedErrors.delete(agentId);
      }
    }

    // Workspace sorting must not block delivery on an unrelated historical timeline.
    if (!this.backgroundActivity) {
      const bgPaseo = this.resolveBackgroundPaseo(paseo) ?? paseo;
      const backfill = this.backfillActivity(bgPaseo, workspaceAgents, failedScans, nowMs);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = await Promise.race([
        backfill.then(() => true),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 100); }),
      ]).finally(() => clearTimeout(timer));
      if (!done) {
        this.backgroundActivity = backfill.finally(() => {
          this.backgroundActivity = null;
          this.scheduleRefresh(bgPaseo, 100);
        });
      }
    }
    const activity = new Map<string, number>();
    let latestPromptMs = 0;
    for (const agent of workspaceAgents) {
      latestPromptMs = Math.max(latestPromptMs, parseIsoMs(agent.lastUserMessageAt));
      const atMs = this.activityByAgent.get(agent.id)?.atMs ?? 0;
      if (agent.workspaceId && atMs > (activity.get(agent.workspaceId) ?? 0)) {
        activity.set(agent.workspaceId, atMs);
      }
    }

    let pruned = false;
    for (const cachedId of this.activityByAgent.keys()) {
      if (!activeAgentIds.has(cachedId)) {
        this.activityByAgent.delete(cachedId);
        pruned = true;
      }
    }
    for (const cachedId of this.scanCache.keys()) {
      if (!activeAgentIds.has(cachedId)) {
        this.scanCache.delete(cachedId);
        pruned = true;
      }
    }
    for (const trackedId of this.trackedReports.keys()) {
      if (!activeAgentIds.has(trackedId)) {
        this.trackedReports.delete(trackedId);
      }
    }
    if (pruned) this.markDiskDirty();

    sortInboxItems(items);

    const [allPendingAnnotationAgents, pendingGoalConfirmCards] = await Promise.all([
      this.getPendingAnnotationAgentIds
        ? this.getPendingAnnotationAgentIds().catch(() => {
            scanIncomplete = true;
            return [] as readonly string[];
          })
        : Promise.resolve([] as readonly string[]),
      this.getPendingGoalConfirmCards
        ? this.getPendingGoalConfirmCards().catch(() => [] as readonly { agentId: string; openedAt: number }[])
        : Promise.resolve([] as readonly { agentId: string; openedAt: number }[]),
    ]);
    this.lastScanIncomplete = scanIncomplete;
    this.lastScanFailedAgentIds = new Set(failedScans);
    // Acceptance can arrive during any awaited scan, even one started before the send.
    for (const key of absent) this.acceptedCards.delete(key);
    for (const key of absentTextQuestions) this.acceptedTextQuestions.delete(key);
    const dedupedItems =
      pendingGoalConfirmCards.length > 0
        ? items.filter((item) => {
            if (item.kind !== "text-question" || item.deliveryStatus === "uncertain") return true;
            // Suppress a plain-text question in the same turn as an active goal-confirm card.
            return !pendingGoalConfirmCards.some(
              (c) =>
                c.agentId === item.agentId &&
                item.askedAt >= c.openedAt - 15_000 &&
                item.askedAt <= c.openedAt + 10 * 60_000,
            );
          })
        : items;
    const visibleItems =
      this.acceptedCards.size || this.acceptedTextQuestions.size
        ? dedupedItems.filter((item) => !this.isAcceptedItem(item))
        : dedupedItems;
    const itemAgentIds = new Set(visibleItems.map((item) => item.agentId));
    const pendingAnnotationAgentIds = allPendingAnnotationAgents
      .filter((id) => itemAgentIds.has(id))
      .sort();

    const draft: HostInboxSnapshot = {
      instanceId: this.instanceId,
      serverId: identity.serverId,
      hostLabel: identity.hostLabel,
      generatedAtMs: nowMs,
      revision: this.revision,
      workspaceActivityAtMs: Object.fromEntries([...activity].sort(([a], [b]) => a.localeCompare(b))),
      ...(awaitingWorkspaceIds.size ? { awaitingWorkspaceIds: [...awaitingWorkspaceIds].sort() } : {}),
      ...(rateLimitedAgentIds.length > 0 ? { rateLimitedAgentIds: rateLimitedAgentIds.sort() } : {}),
      ...(pendingAnnotationAgentIds.length > 0 ? { pendingAnnotationAgentIds } : {}),
      supportsDecisionFeedback: true,
      supportsPerQuestionFeedback: true,
      supportsAsyncOutbox: true,
      supportsSpinOffTopic: true,
      items: visibleItems,
      primaryReturnTarget: pickPrimary(botChats)?.target ?? null,
      primaryReturnCandidates: botChats
        .filter(({ bot }) => bot.isPrimary)
        .map(({ bot, target }) => ({ ...target, source: bot.source })),
    };
    const nextSignature = snapshotSignature(draft, latestPromptMs);
    const changed = !this.currentSnapshot || nextSignature !== this.currentSignature;
    if (changed) {
      this.revision += 1;
      this.currentSignature = nextSignature;
      this.currentSnapshot = { ...draft, revision: this.revision };
      for (const listener of this.listeners) {
        listener(this.currentSnapshot);
      }
    } else {
      this.currentSnapshot = { ...this.currentSnapshot!, generatedAtMs: nowMs };
    }
    if (hasClaimSuppressedAgent && !this.disposed && this.reconcileIntervalMs > 0) {
      if (this.claimRecheckTimer === null) {
        this.claimRecheckTimer = setTimeout(() => {
          this.claimRecheckTimer = null;
          if (!this.disposed && this.lastPaseo) {
            void this.refresh(this.lastPaseo).catch(() => {});
          }
        }, 2_000);
      }
    } else if (!hasClaimSuppressedAgent && this.claimRecheckTimer !== null) {
      clearTimeout(this.claimRecheckTimer);
      this.claimRecheckTimer = null;
    }
    if (!this.disposed && this.hostIdentity) this.options.onPublished?.(this.currentSnapshot, paseo);
    return this.currentSnapshot;
  }

  private async backfillActivity(
    paseo: ServerPaseo,
    agents: readonly ListedAgent[],
    failedScans: ReadonlySet<string>,
    nowMs: number,
  ): Promise<void> {
    // Cover old conversations, approvals and errors without making first sync wait for all history.
    const missing = agents.filter((agent) => {
      if (agent.status === "running" || agent.status === "initializing" || failedScans.has(agent.id)) {
        return false;
      }
      const prior = this.activityByAgent.get(agent.id);
      return prior?.cacheKey !== activityCacheKey(agent) || (prior.retryAfterMs ?? Infinity) <= nowMs;
    });
    const batch = missing.slice(0, TIMELINE_CONCURRENCY);
    const stored = storedHistories(this.paseoHome, batch);
    await Promise.all(batch.map(async (agent) => {
      if (agent.status !== "closed" || stored.has(agent.id)) {
        const tail = await this.readAgentTail(paseo, agent).catch(() => null);
        if (tail) return;
      }
      this.activityByAgent.set(agent.id, {
        cacheKey: activityCacheKey(agent),
        atMs: this.activityByAgent.get(agent.id)?.atMs ?? 0,
        retryAfterMs: nowMs + ACTIVITY_RETRY_MS,
      });
      this.markDiskDirty();
    }));
    if (missing.length > batch.length) this.scheduleRefresh(paseo, 250);
  }

  private async readAgentTail(paseo: ServerPaseo, agent: ListedAgent) {
    const handle = paseo.agents.ref(agent.id);
    const page = await handle.timeline.refetch({
      direction: "tail",
      limit: TAIL_LIMIT,
      projection: "projected",
      wholeTurns: Boolean(extractScheduleId(agent.labels)),
    });
    if (!page || page.error || page.gap || page.staleCursor || !Array.isArray(page.entries)) {
      return null;
    }
    if (page.agent?.archivedAt || page.agent?.status === "running") return null;

    let timelineRows = page.entries as unknown as ProjectedTimelineRow[];
    if (
      !hasAssistantMessage(timelineRows) &&
      timelineRows.length >= TAIL_LIMIT &&
      page.hasOlder &&
      page.startCursor
    ) {
      const older = await handle.timeline
        .refetch({
          direction: "before",
          cursor: page.startCursor,
          limit: BACKFILL_LIMIT,
          projection: "projected",
          wholeTurns: false,
        })
        .catch(() => null);
      if (older && !older.error && Array.isArray(older.entries) && older.entries.length > 0) {
        timelineRows = [...(older.entries as unknown as ProjectedTimelineRow[]), ...timelineRows];
      }
    }

    if (agent.workspaceId) {
      const atMs = latestActivityMs(timelineRows) || this.activityByAgent.get(agent.id)?.atMs || 0;
      this.activityByAgent.set(agent.id, { cacheKey: activityCacheKey(agent), atMs });
      this.markDiskDirty();
    }
    return { page, timelineRows };
  }

  private async scanAgentTail(params: {
    replySource: TextQuestionInboxItem["replySource"] | null;
    retained: TextQuestionInboxItem | null;
    needsNativeRefresh: boolean;
    paseo: ServerPaseo;
    identity: HostIdentity;
    nowMs: number;
    scheduleMap: Map<string, ScheduleMetaEntry>;
    agent: ListedAgent;
    agentTitle: string;
    workspaceTitle: string | null;
    projectName: string | null;
    project: ProjectClassification;
    isBot: boolean;
    scheduleId: string | null;
    pendingCards: readonly AskCardData[];
  }): Promise<{ cacheable: boolean; item: PersistedInboxItem | null }> {
    const {
      paseo,
      identity,
      nowMs,
      scheduleMap,
      agent,
      agentTitle,
      workspaceTitle,
      projectName,
      project,
      isBot,
      scheduleId,
      pendingCards,
    } = params;

    try {
      const handle = paseo.agents.ref(agent.id);
      if (params.needsNativeRefresh) {
        const refreshed = await handle.refresh();
        const fullAgent = refreshed?.agent;
        if (!fullAgent) return { cacheable: false, item: null };
        if (!fullAgent.archivedAt) {
          const liveReq = (fullAgent.pendingPermissions ?? []).find(
            (req) => req.kind === "question",
          );
          if (liveReq) {
            const liveNative = buildNativeQuestionItem({
              serverId: identity.serverId,
              hostLabel: identity.hostLabel,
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
            if (liveNative) return { cacheable: true, item: liveNative };
          }
          const persisted = extractPersistedCodexAsyncQuestions({
            serverId: identity.serverId,
            hostLabel: identity.hostLabel,
            agentId: agent.id,
            workspaceId: agent.workspaceId ?? null,
            agentTitle,
            workspaceTitle,
            provider: agent.provider,
            project,
            isBot,
            scheduleId,
            askedAt: agentActivityMs(agent) || nowMs,
            persistence: (fullAgent as ListedAgent & { persistence?: unknown }).persistence,
          });
          if (persisted[0]) return { cacheable: true, item: persisted[0] };
        }
      }

      // Closed Codex agents can expose native requests only through refresh().
      if (!params.replySource) return { cacheable: true, item: null };
      const tail = await this.readAgentTail(paseo, agent);
      if (!tail) return { cacheable: false, item: null };
      const { page, timelineRows } = tail;
      const latestReply = extractLatestAssistantReply(
        timelineRows,
        parseIsoMs(page.agent?.lastUserMessageAt ?? agent.lastUserMessageAt),
      );
      const effectiveScheduleId = scheduleId ?? extractScheduleId(page.agent?.labels);
      const liveMeta = getAgentMetadata(page.agent as ListedAgent | undefined);
      const listMeta = getAgentMetadata(agent);
      const scheduledAgent = { labels: page.agent?.labels ?? agent.labels, metadata: liveMeta ?? listMeta };
      const currentTurn = timelineRows.findLast(row => row.turnId)?.turnId ?? null;
      const silent = !latestReply && getVerifiedScheduleOutcome(scheduledAgent, currentTurn);
      const turnId = latestReply?.turnId ?? (silent ? silent.turnId ?? currentTurn : null);
      const scheduleOutcome = resolveScheduleOutcome({ agent: scheduledAgent, replyText: latestReply?.replyText, turnId });
      if (effectiveScheduleId && scheduleOutcome.kind === "noop") {
        const failedAt = unresolvedToolFailure(timelineRows, turnId);
        if (failedAt !== null) {
          const askedAt = parseIsoMs(failedAt) || agentActivityMs(agent) || nowMs;
          const acknowledgedAt = Math.max(
            parseMetadataTimestampMs(liveMeta?.[ERROR_ACK_AT_METADATA_KEY]),
            parseMetadataTimestampMs(listMeta?.[ERROR_ACK_AT_METADATA_KEY]),
          );
          if (askedAt <= acknowledgedAt) return { cacheable: true, item: null };
          const runKey = fingerprintString(JSON.stringify([scheduledAgent.labels?.["paseo.schedule-run"], turnId]));
          return { cacheable: true, item: {
            kind: "error",
            scheduleToolFailure: true,
            fingerprint: `err:${identity.serverId}:${agent.id}:${askedAt}:schedule-tool:${runKey}`,
            serverId: identity.serverId, hostLabel: identity.hostLabel, agentId: agent.id,
            workspaceId: agent.workspaceId ?? null, agentTitle, workspaceTitle, provider: agent.provider,
            projectKey: project.key, projectLabel: project.label, projectOrder: project.order,
            isBot, scheduleId: effectiveScheduleId, askedAt, occurredAtIso: new Date(askedAt).toISOString(),
            turnId, failureKind: "error",
            errorMessage: "定时任务中的工具调用失败，尚未重试成功。请先检查本次运行。",
          } };
        }
      }
      if (!latestReply || (params.retained && (
        params.retained.askedAt !== latestReply.repliedAtMs || params.retained.replyText !== latestReply.replyText
      ))) {
        return { cacheable: true, item: null };
      }

      const effectiveSchedule = effectiveScheduleId
        ? scheduleMap.get(effectiveScheduleId)
        : undefined;
      const promptString = findFirstPromptText(timelineRows);

      if (
        isReplyOwnedByStructuredCard(liveMeta, latestReply.turnId, latestReply.repliedAtMs) ||
        isReplyOwnedByStructuredCard(listMeta, latestReply.turnId, latestReply.repliedAtMs)
      ) {
        return { cacheable: true, item: null };
      }

      const parsedQuestion = parseReplyQuestions(latestReply.replyText);
      if (parsedQuestion) {
        const dismissedAtMs = readPersistedQuestionDismissedAtMs(liveMeta, listMeta);
        if (isQuestionReplyDismissed(latestReply.repliedAtMs, dismissedAtMs)) {
          return { cacheable: true, item: null };
        }
        const config = this.getConfig();
        const resolvedTitle = effectiveScheduleId
          ? resolveScheduledDisplayTitle({
              rawTitle: agentTitle,
              scheduleName: effectiveSchedule?.name,
              promptTitlePathMarkers: config.promptTitlePathMarkers,
            })
          : agentTitle;
        const resolvedWsTitle =
          workspaceTitle && isTruncatedPromptTitle(workspaceTitle, config.promptTitlePathMarkers)
            ? null
            : workspaceTitle;
        const resolvedProject = classifyBusinessProject({
          cwd: agent.cwd,
          projectName,
          workspaceTitle: resolvedWsTitle,
          agentTitle: resolvedTitle,
          bot: residentBot(agent),
          promptText: promptString,
          contentPreview: latestReply.replyText,
          rules: config.projectRules,
          promptTitlePathMarkers: config.promptTitlePathMarkers,
        });
        const item: TextQuestionInboxItem = {
          fingerprint: `text:${identity.serverId}:${agent.id}:${latestReply.repliedAtMs}:${fingerprintString(latestReply.replyText)}`,
          kind: "text-question",
          replySource: params.replySource,
          serverId: identity.serverId,
          hostLabel: identity.hostLabel,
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
          ...(page.epoch && latestReply.seqStart !== undefined
            ? { cursor: { epoch: page.epoch, seq: latestReply.seqStart } }
            : {}),
        };
        return { cacheable: true, item };
      }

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
          this.trackedReports.delete(agent.id);
          return { cacheable: true, item: null };
        }

        const blocks = parseReportBlocks(surfacedReportText);
        if (blocks.length > 0) {
          const config = this.getConfig();
          const resolvedTitle = resolveScheduledDisplayTitle({
            rawTitle: agentTitle,
            scheduleName: effectiveSchedule?.name,
            blocks,
            promptTitlePathMarkers: config.promptTitlePathMarkers,
          });
          const resolvedWsTitle =
            workspaceTitle && isTruncatedPromptTitle(workspaceTitle, config.promptTitlePathMarkers)
              ? null
              : workspaceTitle;
          const resolvedProject = classifyBusinessProject({
            cwd: agent.cwd,
            projectName,
            workspaceTitle: resolvedWsTitle,
            agentTitle: resolvedTitle,
            bot: residentBot(agent),
            promptText: promptString,
            contentPreview: surfacedReportText,
            rules: config.projectRules,
            promptTitlePathMarkers: config.promptTitlePathMarkers,
          });
          const reportItem: ReportInboxItem = {
            fingerprint: `report:${identity.serverId}:${agent.id}:${latestReply.repliedAtMs}:${fingerprintString(surfacedReportText)}`,
            kind: "report",
            serverId: identity.serverId,
            hostLabel: identity.hostLabel,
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
            ...(page.epoch && latestReply.seqStart !== undefined
              ? { cursor: { epoch: page.epoch, seq: latestReply.seqStart } }
              : {}),
            ...(latestReply.messageId ? { replyMessageId: latestReply.messageId } : {}),
          };
          this.trackedReports.set(agent.id, reportItem);
          return { cacheable: true, item: reportItem };
        }
      }

      return { cacheable: true, item: null };
    } catch {
      return { cacheable: false, item: null };
    }
  }
}
