import type { PluginHandlerContext, PluginHookAgent } from "@getpaseo/plugin/server";
import { isCompactionTurn, isCompactionUserMessage } from "../shared/compaction";
import { isRecoverySyntheticMessageId } from "../shared/recovery-contract";
import { isHiddenHelperAgent, residentBot } from "../shared/bot-identity";
import { extractParentAgentLink, extractScheduleId } from "../shared/project-classifier";
import { isSystemEnvelope } from "../shared/question-parser";
import {
  extractLatestAssistantReply,
  isNoReplyText,
  parseReportBlocks,
} from "../shared/report-blocks";
import { hasBlockingAgentState, type ArchiveAgent } from "./archive-agent";
import {
  createArchiveHost,
  prepareWorktreeForArchive,
  readArchiveState,
  workspaceStateBlocker,
  workspaceBlocker,
  type IdleArchiveDeps,
  type IdleArchiveWorkspace,
} from "./idle-archive";
import type { ProjectedTimelineRow } from "../shared/types";
import { getScheduleMetaById, type ScheduleMetaEntry } from "./schedule-meta";

type Paseo = PluginHandlerContext["paseo"];
type AgentHandle = ReturnType<Paseo["agents"]["ref"]>;
type AgentSnapshot = NonNullable<Awaited<ReturnType<AgentHandle["refresh"]>>>["agent"];

const DEFAULT_NO_REPLY_SETTLE_DELAY_MS = 500;

export type ScheduleCleanupAgent = ArchiveAgent;
export type ScheduleCleanupWorkspace = IdleArchiveWorkspace;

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

export interface ScheduleCleanupOptions extends Pick<IdleArchiveDeps, "getInboxSnapshot" | "getPendingAnnotationState" | "listScheduleTargets"> {
  readonly getScheduleMeta?: (scheduleId: string) => Promise<ScheduleMetaEntry | null>;
  readonly getOptOutLabel?: () => string;
  readonly settleDelayMs?: number;
  readonly log?: (message: string) => void;
  readonly warn?: (message: string, error?: unknown) => void;
}

function parseTimestampMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}


export function isTopLevelScheduledAgent(agent: ScheduleCleanupAgent): string | null {
  if (agent.archivedAt || agent.background || isHiddenHelperAgent(agent)) return null;
  if (extractParentAgentLink(agent)) return null;
  if (residentBot(agent)) return null;
  return extractScheduleId(agent.labels as Record<string, string> | null);
}

export function isWorkspaceSafeToArchive(
  workspace: ScheduleCleanupWorkspace | null | undefined,
  optOutLabel = "keep",
): boolean {
  return !!workspace && !workspace.background && !workspaceStateBlocker(workspace, optOutLabel);
}

// An unrelated session can keep a shared workspace active during an empty scheduled run.
// A workspace wait can still belong to that run, even if its own snapshot looks idle.
function allowsAgentOnlyCleanup(workspace: ScheduleCleanupWorkspace): boolean {
  return !workspace.archivedAt && !workspace.archivingAt && !workspace.waitingOn &&
    (workspace.status === "done" || workspace.status === "attention" || workspace.status === "running");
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
    !hasBlockingAgentState(member)
  );
}

export function canArchiveWorkspaceForAgent(
  workspaceAgents: readonly ScheduleCleanupAgent[],
  targetAgentId: string,
): boolean {
  for (const member of workspaceAgents) {
    if (member.archivedAt) continue;
    if (member.id === targetAgentId) {
      if (residentBot(member) || hasBlockingAgentState(member)) {
        return false;
      }
      continue;
    }
    if (hasBlockingAgentState(member)) return false;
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
    if (!candidateCreatedMs || candidateCreatedMs >= currentCreatedMs) continue;
    if (hasBlockingAgentState(agent)) continue;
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
        if (!memberCreatedMs || memberCreatedMs >= currentCreatedMs) {
          hasNewerRun = true;
        }
      }
    }

    if (scheduleOwnerIds.size === 0 || hasNewerRun) continue;

    let eligible = true;
    let hasVisibleMember = false;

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
      if (hasBlockingAgentState(member)) {
        eligible = false;
        break;
      }
      if (!isHiddenHelperAgent(member)) hasVisibleMember = true;
    }

    if (!eligible || !hasVisibleMember) continue;
    workspaceCandidates.push({ workspaceId, agents: members });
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
    if (!older || older.error || older.gap || older.staleCursor || !Array.isArray(older.entries)) return null;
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

  constructor(private readonly options: ScheduleCleanupOptions) {
    this.getScheduleMeta = options.getScheduleMeta ?? getScheduleMetaById;
    this.getOptOutLabel = options.getOptOutLabel ?? (() => "keep");
    this.settleDelayMs = options.settleDelayMs ?? DEFAULT_NO_REPLY_SETTLE_DELAY_MS;
    this.log = options.log ?? ((msg) => console.log(msg));
    this.warn = options.warn ?? ((msg, err) => console.warn(msg, err));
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
    if (!page || page.error || page.gap || page.staleCursor || !Array.isArray(page.entries)) {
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

        return this.archiveNoReplyRun(paseo, snapshot, scheduleId);
      }

      return this.archiveSupersededRuns(paseo, snapshot, scheduleId);
    });
  }

  private async safeToArchive(
    paseo: Paseo,
    workspace: ScheduleCleanupWorkspace | null,
    members: readonly ScheduleCleanupAgent[],
    supersededScheduleId?: string,
    agentOnly = false,
  ): Promise<boolean> {
    const host = createArchiveHost(paseo);
    for (const member of members) {
      const timeline = await host.hasUnansweredTimelineQuestion(member);
      if (!timeline.readable || timeline.pending) return false;
    }

    if (workspace?.workspaceKind === "worktree" && !agentOnly) {
      // Only the idle policy can create a WIP snapshot. A schedule never mutates a branch.
      const result = await prepareWorktreeForArchive(workspace.workspaceDirectory ?? "", {
        allowSnapshot: false, reverifySafe: async () => false,
      });
      if (result.action !== "clean") return false;
    }
    // A new manual session, prompt, wait or annotation can arrive while reading history.
    const [fresh, refreshed] = await Promise.all([
      readArchiveState(paseo, host, this.options),
      workspace ? refreshCleanupWorkspace(paseo, workspace.id) : null,
    ]);
    if (this.disposed || fresh.error) return false;
    const { state } = fresh;
    const allowsCleanup = (ws: ScheduleCleanupWorkspace) =>
      agentOnly ? allowsAgentOnlyCleanup(ws) : isWorkspaceSafeToArchive(ws, this.getOptOutLabel());
    if (workspace && (
      !refreshed || refreshed.id !== workspace.id ||
      refreshed.workspaceKind !== workspace.workspaceKind ||
      refreshed.workspaceDirectory !== workspace.workspaceDirectory ||
      refreshed.worktreeSlug !== workspace.worktreeSlug ||
      !state.allWorkspaces.some(w => w.id === workspace.id && allowsCleanup(w)) ||
      !allowsCleanup(refreshed)
    )) return false;

    if (agentOnly && workspace) {
      if (state.inboxSnapshot.awaitingWorkspaceIds?.includes(workspace.id)) return false;
      const siblings = state.grouped.get(workspace.id) ?? [];
      if (siblings.length < 2 || siblings.some(a => extractParentAgentLink(a)?.parentAgentId === members[0]?.id)) {
        return false;
      }
    }
    const current = workspace && !agentOnly
      ? state.grouped.get(workspace.id) ?? []
      : state.allAgents.filter(a => a.id === members[0]?.id && !a.archivedAt);
    if (current.length !== members.length || !current.length) return false;
    for (const agent of current) {
      const prior = members.find(a => a.id === agent.id);
      if (!prior || prior.workspaceId !== agent.workspaceId || prior.updatedAt !== agent.updatedAt ||
          prior.lastUserMessageAt !== agent.lastUserMessageAt ||
          isTopLevelScheduledAgent(prior) !== isTopLevelScheduledAgent(agent) ||
          extractParentAgentLink(prior)?.parentAgentId !== extractParentAgentLink(agent)?.parentAgentId) return false;
    }
    if (workspaceBlocker(agentOnly ? null : refreshed, current, state, this.getOptOutLabel(), supersededScheduleId)) return false;
    return true;
  }

  private async archiveNoReplyRun(
    paseo: Paseo,
    original: ScheduleCleanupAgent,
    scheduleId: string,
  ): Promise<ScheduleCleanupResult> {
    const refreshed = await paseo.agents.ref(original.id).refresh();
    const liveAgent = refreshed?.agent;
    if (!liveAgent || liveAgent.archivedAt) {
      return { action: "noop", reason: "already_archived", archivedWorkspaces: [], archivedAgents: [] };
    }
    if (
      original.workspaceId !== liveAgent.workspaceId ||
      original.lastUserMessageAt !== liveAgent.lastUserMessageAt ||
      isTopLevelScheduledAgent(liveAgent) !== scheduleId ||
      hasBlockingAgentState(liveAgent)
    ) {
      return { action: "ignored", reason: "no_reply_state_changed", archivedWorkspaces: [], archivedAgents: [] };
    }

    const workspaceId = liveAgent.workspaceId ?? null;
    if (workspaceId) {
      const [listing, workspace] = await Promise.all([
        createArchiveHost(paseo).listAgents(),
        refreshCleanupWorkspace(paseo, workspaceId),
      ]);
      const workspaceAgents = listing.agents.filter((entry) => entry.workspaceId === workspaceId && !entry.archivedAt);
      // The agent-only fallback also needs both fresh reads to rule out a new wait.
      const owner = workspaceAgents.find((member) => member.id === liveAgent.id);
      const wholeWorkspace = canArchiveWorkspaceForAgent(workspaceAgents, liveAgent.id);
      if (
        !listing.complete || !workspace ||
        !(wholeWorkspace ? isWorkspaceSafeToArchive(workspace, this.getOptOutLabel()) : allowsAgentOnlyCleanup(workspace)) ||
        !owner || hasBlockingAgentState(owner) || isTopLevelScheduledAgent(owner) !== scheduleId ||
        !(await this.safeToArchive(paseo, workspace, wholeWorkspace ? workspaceAgents : [owner], undefined, !wholeWorkspace))
      ) {
        return { action: "ignored", reason: "no_reply_state_changed", archivedWorkspaces: [], archivedAgents: [] };
      }
      if (wholeWorkspace) {
        try {
          const result = await createArchiveHost(paseo).archive(workspaceId);
          if (!result.error && !result.warnings?.length && result.archivedAt) {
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
    } else if (!(await this.safeToArchive(paseo, null, [liveAgent]))) {
      return { action: "ignored", reason: "no_reply_state_changed", archivedWorkspaces: [], archivedAgents: [] };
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
    const listing = await createArchiveHost(paseo).listAgents();
    if (!listing.complete) {
      return { action: "noop", reason: "incomplete_enumeration", archivedWorkspaces: [], archivedAgents: [] };
    }
    const { workspaceCandidates, standaloneAgents } = selectSupersededScheduleCandidates({
      allAgents: listing.agents,
      scheduleId,
      currentAgent,
    });

    const archivedWorkspaces: string[] = [];
    const archivedAgents: string[] = [];

    for (const candidate of workspaceCandidates) {
      const workspace = await refreshCleanupWorkspace(paseo, candidate.workspaceId);
      if (!workspace || !isWorkspaceSafeToArchive(workspace, this.getOptOutLabel())) continue;
      if (!(await this.safeToArchive(paseo, workspace, candidate.agents, scheduleId))) continue;

      try {
        const result = await createArchiveHost(paseo).archive(candidate.workspaceId);
        if (result.error || result.warnings?.length || !result.archivedAt) {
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
      if (!(await this.safeToArchive(paseo, null, [candidate], scheduleId))) continue;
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
