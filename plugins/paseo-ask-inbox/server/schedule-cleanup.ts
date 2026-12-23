import type { PluginHandlerContext, PluginHookAgent } from "@getpaseo/plugin/server";
import { parsePendingCardsMetadata } from "../shared/ask-card";
import { isCompactionTurn, isCompactionUserMessage } from "../shared/compaction";
import {
  hasActiveRecoveryMetadata,
  isRecoverySyntheticMessageId,
} from "../shared/recovery-contract";
import { unacknowledgedError } from "../shared/error-occurrence";
import { isHiddenHelperAgent, residentBot } from "../shared/bot-identity";
import {
  extractParentAgentLink,
  extractScheduleId,
  resolveSameWorkspaceChild,
} from "../shared/project-classifier";
import {
  extractPendingReplyFromTimeline,
  isSystemEnvelope,
} from "../shared/question-parser";
import {
  extractLatestAssistantReply,
  isNoReplyText,
  parseReportBlocks,
} from "../shared/report-blocks";
import type { ProjectedTimelineRow } from "../shared/types";
import { getScheduleMetaById, type ScheduleMetaEntry } from "./schedule-meta";

type Paseo = PluginHandlerContext["paseo"];
type AgentHandle = ReturnType<Paseo["agents"]["ref"]>;
type AgentSnapshot = NonNullable<Awaited<ReturnType<AgentHandle["refresh"]>>>["agent"];

const ACTIVE_AGENT_STATUSES = new Set(["running", "initializing"]);
const ACTIVE_WORKSPACE_STATUSES = new Set(["running", "waiting", "needs_input"]);
const OPEN_AGENT_TAB_PREFIX = "paseo.open-agent-tab.";
const AGENT_LIST_PAGE_SIZE = 100;
const MAX_AGENT_LIST_PAGES = 20;
const DEFAULT_NO_REPLY_SETTLE_DELAY_MS = 500;

export interface ScheduleCleanupAgent {
  readonly id: string;
  readonly workspaceId?: string | null;
  readonly parentAgentId?: string | null;
  readonly cwd?: string | null;
  readonly status: string;
  readonly createdAt?: string | null;
  readonly updatedAt?: string | null;
  readonly lastUserMessageAt?: string | null;
  readonly archivedAt?: string | null;
  readonly background?: boolean;
  readonly internal?: boolean;
  readonly activeTurn?: unknown;
  readonly backgroundWork?: { readonly count: number } | null;
  readonly waitingOn?: number;
  readonly localWaitingOn?: number;
  readonly pendingPermissions?: ReadonlyArray<{ readonly kind?: string | null }> | null;
  readonly persistence?: unknown;
  readonly lastError?: unknown;
  readonly attentionReason?: string | null;
  readonly attentionTimestamp?: string | null;
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}

export interface ScheduleCleanupWorkspace {
  readonly id: string;
  readonly pinnedAt?: string | null;
  readonly labels?: readonly string[] | null;
  readonly background?: boolean;
  readonly archivingAt?: string | null;
  readonly archivedAt?: string | null;
  readonly status?: string | null;
}

export interface TimelineEntryLike extends ProjectedTimelineRow {
  readonly item: {
    readonly type: string;
    readonly text?: unknown;
    readonly clientMessageId?: string | null;
    readonly messageId?: string | null;
  };
}

export type ScheduleTurnClassification =
  | { readonly kind: "ignore"; readonly reason: string }
  | { readonly kind: "no_reply" }
  | { readonly kind: "substantive" };

export interface ScheduleCleanupResult {
  readonly action: "ignored" | "archived_no_reply" | "archived_superseded" | "noop";
  readonly reason?: string;
  readonly archivedWorkspaces: string[];
  readonly archivedAgents: string[];
}

export interface ScheduleCleanupOptions {
  readonly getScheduleMeta?: (scheduleId: string) => Promise<ScheduleMetaEntry | null>;
  readonly getOptOutLabel?: () => string;
  readonly settleDelayMs?: number;
  readonly log?: (message: string) => void;
  readonly warn?: (message: string, error?: unknown) => void;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseTimestampMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}


export function hasOpenAgentTab(labels?: Readonly<Record<string, string>> | null): boolean {
  if (!labels) return false;
  for (const [key, value] of Object.entries(labels)) {
    if (!key.startsWith(OPEN_AGENT_TAB_PREFIX)) continue;
    const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (normalized && normalized !== "false" && normalized !== "0") return true;
  }
  return false;
}

export function hasPersistedAsyncQuestions(persistence: unknown): boolean {
  const persistenceObj = asRecord(persistence);
  const metadataObj = asRecord(persistenceObj?.metadata);
  const rawRecords = Array.isArray(metadataObj?.asyncQuestions) ? metadataObj.asyncQuestions : [];
  for (const rawRecord of rawRecords) {
    const record = asRecord(rawRecord);
    if (!record || record.resolution !== undefined) continue;
    const itemObj = asRecord(record.item);
    const itemId = typeof itemObj?.id === "string" ? itemObj.id.trim() : "";
    const rawQuestions = Array.isArray(itemObj?.questions) ? itemObj.questions : [];
    if (itemId && rawQuestions.length > 0) return true;
  }
  return false;
}

export function isAgentIdle(
  agent: Pick<
    ScheduleCleanupAgent,
    "status" | "activeTurn" | "backgroundWork" | "waitingOn" | "localWaitingOn"
  >,
): boolean {
  if (ACTIVE_AGENT_STATUSES.has(agent.status)) return false;
  if (agent.activeTurn) return false;
  if ((agent.backgroundWork?.count ?? 0) > 0) return false;
  if ((agent.waitingOn ?? 0) > 0 || (agent.localWaitingOn ?? 0) > 0) return false;
  return true;
}

export function isTopLevelScheduledAgent(agent: ScheduleCleanupAgent): string | null {
  if (agent.archivedAt || agent.background || isHiddenHelperAgent(agent)) return null;
  if (extractParentAgentLink(agent)) return null;
  if (residentBot(agent)) return null;
  return extractScheduleId(agent.labels as Record<string, string> | null);
}

export function hasBlockingAgentState(
  agent: ScheduleCleanupAgent,
  options?: { readonly allowPendingQuestions?: boolean },
): boolean {
  if (!isAgentIdle(agent)) return true;
  if (agent.status === "error") return true;
  if (unacknowledgedError(agent)) return true;
  if (hasActiveRecoveryMetadata(agent.metadata)) return true;

  const permissions = agent.pendingPermissions ?? [];
  if (options?.allowPendingQuestions) {
    if (permissions.some((req) => req.kind !== "question")) return true;
    return false;
  }

  if (permissions.length > 0) return true;
  if (hasPersistedAsyncQuestions(agent.persistence)) return true;
  if (parsePendingCardsMetadata(agent.metadata).length > 0) return true;
  return false;
}

export function isWorkspaceSafeToArchive(
  workspace: ScheduleCleanupWorkspace | null | undefined,
  optOutLabel = "keep",
): boolean {
  if (!workspace) return false;
  if (workspace.background || workspace.archivingAt || workspace.archivedAt || workspace.pinnedAt) {
    return false;
  }
  const optOut = optOutLabel.trim();
  if (optOut && (workspace.labels ?? []).includes(optOut)) return false;
  if (workspace.status && ACTIVE_WORKSPACE_STATUSES.has(workspace.status)) return false;
  return true;
}

export function extractTurnAssistantReply(
  entries: readonly TimelineEntryLike[],
  turnId: string | null,
  lastUserMessageAtMs: number,
): string | null {
  if (turnId) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const row = entries[i]!;
      if (row.turnId && row.turnId !== turnId) continue;
      if (
        row.item.type === "assistant_message" &&
        typeof row.item.text === "string" &&
        row.item.text.trim() &&
        !isSystemEnvelope(row.item.text)
      ) {
        return row.item.text;
      }
    }
    return null;
  }
  const latest = extractLatestAssistantReply(entries, lastUserMessageAtMs);
  return latest?.replyText ?? null;
}

export function isNoReplyTimelineClean(
  entries: readonly TimelineEntryLike[],
  currentTurnId: string | null,
): boolean {
  let humanPromptCount = 0;
  const finalAssistantByTurn = new Map<string, string>();
  const untaggedAssistants: string[] = [];

  for (const row of entries) {
    const item = row.item;
    if (item.type === "user_message" && typeof item.text === "string") {
      if (
        isSystemEnvelope(item.text) ||
        isRecoverySyntheticMessageId(item.clientMessageId) ||
        isRecoverySyntheticMessageId(item.messageId) ||
        isCompactionUserMessage(item)
      ) {
        continue;
      }
      humanPromptCount += 1;
      if (humanPromptCount > 1) return false;
      continue;
    }
    if (
      item.type === "assistant_message" &&
      typeof item.text === "string" &&
      item.text.trim() &&
      !isSystemEnvelope(item.text)
    ) {
      if (row.turnId) {
        finalAssistantByTurn.set(row.turnId, item.text);
      } else {
        untaggedAssistants.push(item.text);
      }
    }
  }

  for (const [turnKey, text] of finalAssistantByTurn.entries()) {
    if (currentTurnId && turnKey === currentTurnId) continue;
    if (!isNoReplyText(text)) return false;
  }

  if (currentTurnId) {
    for (const text of untaggedAssistants) {
      if (!isNoReplyText(text)) return false;
    }
  } else if (untaggedAssistants.length > 0) {
    const priorCount =
      finalAssistantByTurn.size > 0
        ? untaggedAssistants.length
        : untaggedAssistants.length - 1;
    for (let i = 0; i < priorCount; i++) {
      if (!isNoReplyText(untaggedAssistants[i]!)) return false;
    }
  }

  return true;
}

export function classifyCompletedScheduleTurn(params: {
  readonly agent: ScheduleCleanupAgent;
  readonly replyText: string | null;
  readonly archiveOnFinish: boolean;
}): ScheduleTurnClassification {
  if (params.archiveOnFinish) {
    return { kind: "ignore", reason: "archive_on_finish" };
  }
  const scheduleId = isTopLevelScheduledAgent(params.agent);
  if (!scheduleId) {
    return { kind: "ignore", reason: "not_top_level_schedule" };
  }
  if (!params.replyText || !params.replyText.trim() || isSystemEnvelope(params.replyText)) {
    return { kind: "ignore", reason: "empty_reply" };
  }
  if (isNoReplyText(params.replyText)) {
    if (hasBlockingAgentState(params.agent, { allowPendingQuestions: false })) {
      return { kind: "ignore", reason: "no_reply_blocked" };
    }
    if (hasOpenAgentTab(params.agent.labels)) {
      return { kind: "ignore", reason: "no_reply_open_tab" };
    }
    return { kind: "no_reply" };
  }
  if (hasBlockingAgentState(params.agent, { allowPendingQuestions: true })) {
    return { kind: "ignore", reason: "substantive_blocked" };
  }
  if (parseReportBlocks(params.replyText).length === 0) {
    return { kind: "ignore", reason: "no_report_blocks" };
  }
  return { kind: "substantive" };
}

function hasAnyBotIdentityMarker(agent: Pick<ScheduleCleanupAgent, "metadata" | "labels">): boolean {
  const meta = agent.metadata;
  const labels = agent.labels;
  return Boolean(
    meta?.["personal-assistants.bot-id"] ||
      meta?.["bot-identity.id"] ||
      labels?.["paseo-bots.bot"] ||
      labels?.["bot-identity.id"],
  );
}

// External helper labels never grant permission to ignore another session during workspace archival.
// Only daemon-internal unparented helpers carrying no bot identity markers may be ignored.
function isDisposableWorkspaceHelper(member: ScheduleCleanupAgent): boolean {
  return (
    member.internal === true &&
    !extractParentAgentLink(member) &&
    !hasAnyBotIdentityMarker(member) &&
    !hasBlockingAgentState(member) &&
    !hasOpenAgentTab(member.labels)
  );
}

export function canArchiveWorkspaceForAgent(
  workspaceAgents: readonly ScheduleCleanupAgent[],
  targetAgentId: string,
): boolean {
  for (const member of workspaceAgents) {
    if (member.archivedAt) continue;
    if (member.id === targetAgentId) {
      if (residentBot(member) || hasBlockingAgentState(member) || hasOpenAgentTab(member.labels)) {
        return false;
      }
      continue;
    }
    if (hasBlockingAgentState(member) || hasOpenAgentTab(member.labels)) return false;
    if (extractParentAgentLink(member)?.parentAgentId === targetAgentId) continue;
    if (isDisposableWorkspaceHelper(member)) continue;
    return false;
  }
  return true;
}

export interface SupersededCandidateSelection {
  readonly workspaceCandidates: Array<{
    readonly workspaceId: string;
    readonly agents: ScheduleCleanupAgent[];
  }>;
  readonly standaloneAgents: ScheduleCleanupAgent[];
}

export function selectSupersededScheduleCandidates(params: {
  readonly allAgents: readonly ScheduleCleanupAgent[];
  readonly scheduleId: string;
  readonly currentAgent: ScheduleCleanupAgent;
}): SupersededCandidateSelection {
  const { allAgents, scheduleId, currentAgent } = params;
  const currentCreatedMs = parseTimestampMs(currentAgent.createdAt);
  const byWorkspace = new Map<string, ScheduleCleanupAgent[]>();
  const standaloneAgents: ScheduleCleanupAgent[] = [];

  for (const agent of allAgents) {
    if (agent.archivedAt) continue;
    if (agent.workspaceId) {
      const list = byWorkspace.get(agent.workspaceId);
      if (list) list.push(agent);
      else byWorkspace.set(agent.workspaceId, [agent]);
      continue;
    }
    if (agent.id === currentAgent.id) continue;
    if (isTopLevelScheduledAgent(agent) !== scheduleId) continue;
    const candidateCreatedMs = parseTimestampMs(agent.createdAt);
    if (currentCreatedMs > 0 && candidateCreatedMs > currentCreatedMs) continue;
    if (hasBlockingAgentState(agent) || hasOpenAgentTab(agent.labels)) continue;
    standaloneAgents.push(agent);
  }

  const workspaceCandidates: Array<{
    readonly workspaceId: string;
    readonly agents: ScheduleCleanupAgent[];
  }> = [];

  for (const [workspaceId, members] of byWorkspace.entries()) {
    if (workspaceId === currentAgent.workspaceId) continue;
    const scheduleOwnerIds = new Set<string>();
    let hasNewerRun = false;

    for (const member of members) {
      if (extractScheduleId(member.labels as Record<string, string> | null) === scheduleId) {
        scheduleOwnerIds.add(member.id);
        const memberCreatedMs = parseTimestampMs(member.createdAt);
        if (currentCreatedMs > 0 && memberCreatedMs > currentCreatedMs) {
          hasNewerRun = true;
        }
      }
    }

    if (scheduleOwnerIds.size === 0 || hasNewerRun) continue;

    let eligible = true;
    const visibleMembers: ScheduleCleanupAgent[] = [];

    for (const member of members) {
      if (residentBot(member)) {
        eligible = false;
        break;
      }
      const isScheduleMember = scheduleOwnerIds.has(member.id);
      const parentId = extractParentAgentLink(member)?.parentAgentId;
      const isOwnedChild = Boolean(parentId && scheduleOwnerIds.has(parentId));
      if (!isScheduleMember && !isOwnedChild) {
        if (isDisposableWorkspaceHelper(member)) continue;
        eligible = false;
        break;
      }
      if (hasBlockingAgentState(member) || hasOpenAgentTab(member.labels)) {
        eligible = false;
        break;
      }
      if (!isHiddenHelperAgent(member)) {
        visibleMembers.push(member);
      }
    }

    if (!eligible || visibleMembers.length === 0) continue;
    workspaceCandidates.push({ workspaceId, agents: visibleMembers });
  }

  workspaceCandidates.sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));
  standaloneAgents.sort((a, b) => a.id.localeCompare(b.id));
  return { workspaceCandidates, standaloneAgents };
}

async function refreshCleanupWorkspace(
  paseo: Paseo,
  workspaceId: string,
): Promise<ScheduleCleanupWorkspace | null> {
  return paseo.workspaces.ref(workspaceId).refresh().catch(() => null);
}

async function listActiveHostAgents(paseo: Paseo): Promise<ScheduleCleanupAgent[]> {
  const agents: ScheduleCleanupAgent[] = [];
  let cursor: string | undefined;

  for (let pageIndex = 0; pageIndex < MAX_AGENT_LIST_PAGES; pageIndex++) {
    const page = await paseo.agents.list({
      includeBackground: true,
      filter: { includeArchived: false },
      page: cursor
        ? { limit: AGENT_LIST_PAGE_SIZE, cursor }
        : { limit: AGENT_LIST_PAGE_SIZE },
    });
    for (const entry of page.entries) {
      agents.push(entry.agent);
    }
    const nextCursor = page.pageInfo?.nextCursor ?? undefined;
    if (!page.pageInfo?.hasMore || !nextCursor || nextCursor === cursor) {
      break;
    }
    cursor = nextCursor;
  }

  return agents;
}

async function hasUnansweredTimelineQuestionOrLiveBlocker(
  paseo: Paseo,
  agent: ScheduleCleanupAgent,
  members: readonly ScheduleCleanupAgent[] = [],
): Promise<boolean> {
  const page = await paseo.agents.ref(agent.id).timeline.refetch({
    direction: "tail",
    projection: "projected",
    wholeTurns: true,
  });
  if (!page || page.error || !Array.isArray(page.entries)) return true;

  const liveAgent = (page.agent ?? agent) as ScheduleCleanupAgent;
  if (liveAgent.archivedAt) return false;
  if (hasBlockingAgentState(liveAgent) || hasOpenAgentTab(liveAgent.labels)) return true;

  // Only a confirmed child of this workspace's schedule may skip the text check.
  const ownedChild = await resolveSameWorkspaceChild({
    agent: liveAgent,
    hostServerId: async () => (await paseo.hosts.list()).self?.serverId ?? null,
    lookupParentWorkspaceId: async id =>
      members.find(member => member.id === id && isTopLevelScheduledAgent(member))?.workspaceId ?? null,
  });
  if (ownedChild) return false;
  const rows = page.entries as unknown as TimelineEntryLike[];
  const lastUserMs = parseTimestampMs(liveAgent.lastUserMessageAt ?? agent.lastUserMessageAt);
  const pendingQuestion = extractPendingReplyFromTimeline(rows, lastUserMs);
  return pendingQuestion !== null;
}

async function fetchFullConversationForNoReplyCheck(
  paseo: Paseo,
  agentId: string,
  initialPage: {
    entries: unknown[];
    hasOlder?: boolean;
    startCursor?: unknown;
  },
): Promise<TimelineEntryLike[] | null> {
  let combined = initialPage.entries as unknown as TimelineEntryLike[];
  if (!initialPage.hasOlder) return combined;

  let cursor = initialPage.startCursor;
  for (let i = 0; i < 4 && cursor; i++) {
    const older = await paseo.agents.ref(agentId).timeline.refetch({
      direction: "before",
      cursor: cursor as never,
      limit: 100,
      projection: "projected",
      wholeTurns: true,
    });
    if (!older || older.error || !Array.isArray(older.entries)) return null;
    combined = [...(older.entries as unknown as TimelineEntryLike[]), ...combined];
    if (!older.hasOlder) return combined;
    cursor = older.startCursor;
  }

  return null;
}

export class ScheduleCleanupCoordinator {
  private readonly scheduleQueues = new Map<string, Promise<void>>();
  private readonly activeTimers = new Set<ReturnType<typeof setTimeout>>();
  private disposed = false;

  private readonly getScheduleMeta: (scheduleId: string) => Promise<ScheduleMetaEntry | null>;
  private readonly getOptOutLabel: () => string;
  private readonly settleDelayMs: number;
  private readonly log: (message: string) => void;
  private readonly warn: (message: string, error?: unknown) => void;

  constructor(options?: ScheduleCleanupOptions) {
    this.getScheduleMeta = options?.getScheduleMeta ?? getScheduleMetaById;
    this.getOptOutLabel = options?.getOptOutLabel ?? (() => "keep");
    this.settleDelayMs = options?.settleDelayMs ?? DEFAULT_NO_REPLY_SETTLE_DELAY_MS;
    this.log = options?.log ?? ((msg) => console.log(msg));
    this.warn = options?.warn ?? ((msg, err) => console.warn(msg, err));
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.activeTimers) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();
  }

  private waitSettle(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    if (this.settleDelayMs <= 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.activeTimers.delete(timer);
        resolve(!this.disposed);
      }, this.settleDelayMs);
      this.activeTimers.add(timer);
    });
  }

  private serialize<T>(scheduleId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.scheduleQueues.get(scheduleId) ?? Promise.resolve();
    const result = previous.then(work);
    const tail = result.then(
      () => {},
      () => {},
    );
    this.scheduleQueues.set(scheduleId, tail);
    void tail.then(() => {
      if (this.scheduleQueues.get(scheduleId) === tail) {
        this.scheduleQueues.delete(scheduleId);
      }
    });
    return result;
  }

  async onTurnCompleted(
    hookAgent: Pick<PluginHookAgent, "id" | "workspaceId" | "parentAgentId" | "background" | "metadata">,
    turnId: string | null,
    paseo: Paseo,
  ): Promise<ScheduleCleanupResult> {
    if (this.disposed || hookAgent.background || hookAgent.parentAgentId || isHiddenHelperAgent(hookAgent)) {
      return { action: "ignored", reason: "ineligible_hook_agent", archivedWorkspaces: [], archivedAgents: [] };
    }

    const page = await paseo.agents.ref(hookAgent.id).timeline.refetch({
      direction: "tail",
      projection: "projected",
      limit: 1,
      wholeTurns: true,
    });
    if (!page || page.error || !Array.isArray(page.entries)) {
      return { action: "ignored", reason: "timeline_unavailable", archivedWorkspaces: [], archivedAgents: [] };
    }

    let snapshot: AgentSnapshot | null = page.agent ?? null;
    if (!snapshot) {
      const refreshed = await paseo.agents.ref(hookAgent.id).refresh();
      snapshot = refreshed?.agent ?? null;
    }
    if (!snapshot) {
      return { action: "ignored", reason: "agent_unavailable", archivedWorkspaces: [], archivedAgents: [] };
    }

    const scheduleId = isTopLevelScheduledAgent(snapshot);
    if (!scheduleId) {
      return { action: "ignored", reason: "not_top_level_schedule", archivedWorkspaces: [], archivedAgents: [] };
    }

    return this.serialize(scheduleId, async () => {
      if (this.disposed) {
        return { action: "ignored", reason: "disposed", archivedWorkspaces: [], archivedAgents: [] };
      }

      const scheduleMeta = await this.getScheduleMeta(scheduleId);
      const rows = page.entries as unknown as TimelineEntryLike[];
      if (isCompactionTurn(rows, turnId)) {
        return {
          action: "ignored",
          reason: "compaction_turn",
          archivedWorkspaces: [],
          archivedAgents: [],
        };
      }
      const replyText = extractTurnAssistantReply(
        rows,
        turnId,
        parseTimestampMs(snapshot.lastUserMessageAt),
      );

      const classification = classifyCompletedScheduleTurn({
        agent: snapshot,
        replyText,
        archiveOnFinish: scheduleMeta?.archiveOnFinish === true,
      });

      if (classification.kind === "ignore") {
        return {
          action: "ignored",
          reason: classification.reason,
          archivedWorkspaces: [],
          archivedAgents: [],
        };
      }

      if (classification.kind === "no_reply") {
        const fullRows = await fetchFullConversationForNoReplyCheck(paseo, snapshot.id, page);
        if (!fullRows || !isNoReplyTimelineClean(fullRows, turnId)) {
          return {
            action: "ignored",
            reason: "no_reply_has_prior_history",
            archivedWorkspaces: [],
            archivedAgents: [],
          };
        }

        const stillActive = await this.waitSettle();
        if (!stillActive) {
          return { action: "ignored", reason: "disposed", archivedWorkspaces: [], archivedAgents: [] };
        }

        return this.archiveNoReplyRun(paseo, snapshot.id, scheduleId);
      }

      return this.archiveSupersededRuns(paseo, snapshot, scheduleId);
    });
  }

  private async archiveNoReplyRun(
    paseo: Paseo,
    agentId: string,
    scheduleId: string,
  ): Promise<ScheduleCleanupResult> {
    const refreshed = await paseo.agents.ref(agentId).refresh();
    const liveAgent = refreshed?.agent;
    if (!liveAgent || liveAgent.archivedAt) {
      return { action: "noop", reason: "already_archived", archivedWorkspaces: [], archivedAgents: [] };
    }
    if (
      isTopLevelScheduledAgent(liveAgent) !== scheduleId ||
      hasBlockingAgentState(liveAgent) ||
      hasOpenAgentTab(liveAgent.labels)
    ) {
      return { action: "ignored", reason: "no_reply_state_changed", archivedWorkspaces: [], archivedAgents: [] };
    }

    const workspaceId = liveAgent.workspaceId ?? null;
    if (workspaceId) {
      const [allAgents, workspace] = await Promise.all([
        listActiveHostAgents(paseo),
        refreshCleanupWorkspace(paseo, workspaceId),
      ]);
      const workspaceAgents = allAgents.filter((entry) => entry.workspaceId === workspaceId && !entry.archivedAt);
      // The agent-only fallback also needs both fresh reads to rule out a new wait.
      const owner = workspaceAgents.find((member) => member.id === liveAgent.id);
      if (!workspace || workspace.status === "waiting" || !owner || !isAgentIdle(owner)) {
        return { action: "ignored", reason: "no_reply_state_changed", archivedWorkspaces: [], archivedAgents: [] };
      }
      if (
        isWorkspaceSafeToArchive(workspace, this.getOptOutLabel()) &&
        canArchiveWorkspaceForAgent(workspaceAgents, liveAgent.id)
      ) {
        try {
          const result = await paseo.workspaces.archive(workspaceId);
          if (!result.error) {
            this.log(
              `[paseo-ask-inbox] archived empty NO_REPLY workspace ${workspaceId} for schedule ${scheduleId} (agent ${liveAgent.id})`,
            );
            return {
              action: "archived_no_reply",
              archivedWorkspaces: [workspaceId],
              archivedAgents: [],
            };
          }
          this.warn(
            `[paseo-ask-inbox] failed to archive NO_REPLY workspace ${workspaceId} for schedule ${scheduleId}: ${result.error}`,
          );
          return {
            action: "noop",
            reason: "workspace_archive_blocked",
            archivedWorkspaces: [],
            archivedAgents: [],
          };
        } catch (error) {
          this.warn(
            `[paseo-ask-inbox] error archiving NO_REPLY workspace ${workspaceId} for schedule ${scheduleId}`,
            error,
          );
          return {
            action: "noop",
            reason: "workspace_archive_failed",
            archivedWorkspaces: [],
            archivedAgents: [],
          };
        }
      }
    }

    try {
      await paseo.agents.ref(liveAgent.id).archive();
      this.log(
        `[paseo-ask-inbox] archived empty NO_REPLY agent ${liveAgent.id} for schedule ${scheduleId}`,
      );
      return {
        action: "archived_no_reply",
        archivedWorkspaces: [],
        archivedAgents: [liveAgent.id],
      };
    } catch (error) {
      this.warn(
        `[paseo-ask-inbox] error archiving NO_REPLY agent ${liveAgent.id} for schedule ${scheduleId}`,
        error,
      );
      return { action: "noop", reason: "archive_failed", archivedWorkspaces: [], archivedAgents: [] };
    }
  }

  private async archiveSupersededRuns(
    paseo: Paseo,
    currentAgent: ScheduleCleanupAgent,
    scheduleId: string,
  ): Promise<ScheduleCleanupResult> {
    const allAgents = await listActiveHostAgents(paseo);
    const { workspaceCandidates, standaloneAgents } = selectSupersededScheduleCandidates({
      allAgents,
      scheduleId,
      currentAgent,
    });

    const archivedWorkspaces: string[] = [];
    const archivedAgents: string[] = [];

    for (const candidate of workspaceCandidates) {
      const workspace = await refreshCleanupWorkspace(paseo, candidate.workspaceId);
      if (!isWorkspaceSafeToArchive(workspace, this.getOptOutLabel())) continue;

      let blocked = false;
      for (const member of candidate.agents) {
        if (await hasUnansweredTimelineQuestionOrLiveBlocker(paseo, member, candidate.agents)) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;

      try {
        const result = await paseo.workspaces.archive(candidate.workspaceId);
        if (result.error) {
          this.warn(
            `[paseo-ask-inbox] failed to archive superseded workspace ${candidate.workspaceId} for schedule ${scheduleId}: ${result.error}`,
          );
          continue;
        }
        archivedWorkspaces.push(candidate.workspaceId);
        this.log(
          `[paseo-ask-inbox] archived superseded schedule workspace ${candidate.workspaceId} for schedule ${scheduleId} (replaced by ${currentAgent.id})`,
        );
      } catch (error) {
        this.warn(
          `[paseo-ask-inbox] error archiving superseded workspace ${candidate.workspaceId} for schedule ${scheduleId}`,
          error,
        );
      }
    }

    for (const candidate of standaloneAgents) {
      if (await hasUnansweredTimelineQuestionOrLiveBlocker(paseo, candidate)) continue;
      try {
        await paseo.agents.ref(candidate.id).archive();
        archivedAgents.push(candidate.id);
        this.log(
          `[paseo-ask-inbox] archived superseded schedule agent ${candidate.id} for schedule ${scheduleId} (replaced by ${currentAgent.id})`,
        );
      } catch (error) {
        this.warn(
          `[paseo-ask-inbox] error archiving superseded agent ${candidate.id} for schedule ${scheduleId}`,
          error,
        );
      }
    }

    if (archivedWorkspaces.length === 0 && archivedAgents.length === 0) {
      return { action: "noop", archivedWorkspaces, archivedAgents };
    }

    return {
      action: "archived_superseded",
      archivedWorkspaces,
      archivedAgents,
    };
  }
}
