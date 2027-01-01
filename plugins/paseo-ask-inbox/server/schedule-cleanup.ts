import type { PluginHandlerContext } from "@getpaseo/plugin/server";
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
import {
  getVerifiedScheduleOutcome,
  resolveScheduleOutcome,
} from "../shared/schedule-outcome";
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
import { unresolvedToolFailure } from "./schedule-tool-failure";
import type { ProjectedTimelineRow } from "../shared/types";
import { getRetainedRuns, SCHEDULE_TITLE_KEY, type ScheduleRun } from "./schedule-meta";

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

export interface ScheduleCleanupOptions
  extends Pick<
    IdleArchiveDeps,
    "getInboxSnapshot" | "getPendingAnnotationState" | "getActiveSecretState" | "getActiveOutboxState" | "listScheduleTargets"
  > {
  readonly getRuns?: (scheduleId: string) => Promise<readonly ScheduleRun[]>;
  readonly getHostServerId?: (paseo: Paseo) => Promise<string | undefined>;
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

function extractLatestNonCompactionTurnId(
  entries: readonly TimelineEntryLike[],
): string | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const row = entries[i]!;
    if (!row.turnId) continue;
    if (isCompactionTurn(entries, row.turnId)) continue;
    return row.turnId;
  }
  return null;
}

function hasAssistantTextMatchingOutput(
  entries: readonly TimelineEntryLike[],
  runOutput: string | null | undefined,
): boolean {
  const target = typeof runOutput === "string" ? runOutput.trim() : "";
  if (!target) return false;
  return entries.some(
    (row) =>
      row.item.type === "assistant_message" &&
      typeof row.item.text === "string" &&
      row.item.text.trim() === target,
  );
}

export function classifyCompletedScheduleTurn(params: {
  readonly agent: ScheduleCleanupAgent;
  readonly replyText: string | null;
  readonly archiveOnFinish: boolean;
  readonly turnId?: string | null;
  readonly runOutput?: string | null;
}): ScheduleTurnClassification {
  if (params.archiveOnFinish) {
    return { kind: "ignore", reason: "archive_on_finish" };
  }
  const scheduleId = isTopLevelScheduledAgent(params.agent);
  if (!scheduleId) {
    return { kind: "ignore", reason: "not_top_level_schedule" };
  }
  const outcome = resolveScheduleOutcome({
    agent: params.agent,
    replyText: params.replyText,
    runOutput: params.runOutput,
    turnId: params.turnId,
  });
  if (outcome.kind === "noop") {
    if (hasBlockingAgentState(params.agent, { allowPendingQuestions: false })) {
      return { kind: "ignore", reason: "no_reply_blocked" };
    }
    return { kind: "no_reply" };
  }
  if (!params.replyText || !params.replyText.trim() || isSystemEnvelope(params.replyText)) {
    return { kind: "ignore", reason: "empty_reply" };
  }
  if (isNoReplyText(params.replyText)) {
    return { kind: "ignore", reason: "no_reply_not_noop" };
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
  members: readonly ScheduleCleanupAgent[],
  targetAgentId: string,
  hostServerId?: string,
): boolean {
  const active = members.filter(member => !member.archivedAt);
  if (!active.some(member => member.id === targetAgentId)) return false;
  if (active.some(member => residentBot(member) || hasBlockingAgentState(member))) return false;
  const byId = new Map(active.map(member => [member.id, member]));
  const owned = new Set([targetAgentId]);
  // Discovery order is arbitrary. Orphans, cycles and children of other hosts stay protected.
  for (const member of active) {
    const chain = new Set<string>();
    let cursor = member;
    if (isDisposableWorkspaceHelper(cursor)) continue;
    while (!owned.has(cursor.id)) {
      if (chain.has(cursor.id)) return false;
      chain.add(cursor.id);
      const link = extractParentAgentLink(cursor);
      if (!link || (link.parentServerId && link.parentServerId !== hostServerId) ||
          (cursor.parentAgentId && cursor.parentAgentId !== link.parentAgentId)) return false;
      const parent = byId.get(link.parentAgentId);
      if (!parent) return false;
      cursor = parent;
    }
    for (const id of chain) owned.add(id);
  }
  return true;
}

function boundRun(runs: readonly ScheduleRun[], agent: ScheduleCleanupAgent) {
  return runs.find(run => run.agentId === agent.id && run.workspaceId === (agent.workspaceId ?? null) &&
    run.id === agent.labels?.["paseo.schedule-run"]);
}

function keepsGeneratedTitle(workspace: ScheduleCleanupWorkspace, run: ScheduleRun): boolean {
  const recorded = workspace.metadata?.[SCHEDULE_TITLE_KEY];
  if (recorded !== undefined) return typeof recorded === "string" && workspace.title === recorded;
  // Pre-upgrade workspaces have no marker. Only accept exact titles the host or plugin would have written.
  return !workspace.title || workspace.title === run.title || workspace.title === run.promptTitle ||
    workspace.title === run.legacyTitle;
}

function isReplacement(run: ScheduleRun, agent: ScheduleCleanupAgent): boolean {
  return run.status === "succeeded" && classifyCompletedScheduleTurn({
    agent,
    replyText: run.output ?? null,
    runOutput: run.output ?? null,
    archiveOnFinish: false,
  }).kind === "substantive";
}

// The scheduler falls back to an activity summary when a turn has no assistant output.
async function hasReportMessage(paseo: Paseo, agent: ScheduleCleanupAgent, run: ScheduleRun): Promise<boolean> {
  const page = await paseo.agents.ref(agent.id).timeline.refetch({
    direction: "tail", projection: "projected", limit: 100, wholeTurns: true,
  }).catch(() => null);
  if (!page || page.error || page.gap || page.staleCursor || !Array.isArray(page.entries)) return false;
  return page.entries.some(({ item }) => item.type === "assistant_message" &&
    typeof item.text === "string" && item.text.trim() === run.output?.trim());
}

interface Replacement {
  readonly scheduleId: string;
  readonly agent: ScheduleCleanupAgent;
  readonly run: ScheduleRun;
}

function supersededCandidates(
  agents: readonly ScheduleCleanupAgent[],
  runs: readonly ScheduleRun[],
  replacement: Replacement,
  hostServerId?: string,
) {
  const candidates: { owner: ScheduleCleanupAgent; run: ScheduleRun; members: ScheduleCleanupAgent[] }[] = [];
  const { scheduleId, agent: current, run: latest } = replacement;
  for (const owner of agents) {
    if (owner.id === current.id || isTopLevelScheduledAgent(owner) !== scheduleId) continue;
    if (owner.workspaceId && owner.workspaceId === current.workspaceId) continue;
    const run = boundRun(runs, owner);
    if (!run || run.status !== "succeeded" || run.startedAt >= latest.startedAt) continue;
    const members = owner.workspaceId
      ? agents.filter(a => !a.archivedAt && a.workspaceId === owner.workspaceId)
      : [owner];
    // A user can return to yesterday's run while today's report is still being prepared.
    if (members.some(a => parseTimestampMs(a.lastUserMessageAt) >= latest.startedAt)) continue;
    if (!canArchiveWorkspaceForAgent(members, owner.id, hostServerId)) continue;
    candidates.push({ owner, run, members });
  }
  return candidates.sort((a, b) => a.run.startedAt - b.run.startedAt);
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
  private recheck: { timer: ReturnType<typeof setTimeout>; attempt: number } | null = null;
  private adopted = false;

  private readonly getRuns: NonNullable<ScheduleCleanupOptions["getRuns"]>;
  private readonly getOptOutLabel: () => string;
  private readonly settleDelayMs: number;
  private readonly log: (message: string) => void;
  private readonly warn: (message: string, error?: unknown) => void;
  private readonly archivingWorkspaceIds = new Set<string>();

  constructor(private readonly options: ScheduleCleanupOptions) {
    this.getRuns = options.getRuns ?? getRetainedRuns;
    this.getOptOutLabel = options.getOptOutLabel ?? (() => "keep");
    this.settleDelayMs = options.settleDelayMs ?? DEFAULT_NO_REPLY_SETTLE_DELAY_MS;
    this.log = options.log ?? ((msg) => console.log(msg));
    this.warn = options.warn ?? ((msg, err) => console.warn(msg, err));
  }

  isWorkspaceArchiving(workspaceId: string | null | undefined): boolean {
    return Boolean(workspaceId && this.archivingWorkspaceIds.has(workspaceId));
  }

  dispose(): void {
    this.disposed = true;
    if (this.recheck) clearTimeout(this.recheck.timer);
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

  // The turn hook can precede the scheduler's final write. Coalesce launches and child exits.
  adopt(paseo: Paseo): void {
    if (this.adopted) return;
    this.adopted = true;
    this.requestRecheck(paseo);
  }

  requestRecheck(paseo: Paseo, attempt = 0): void {
    const delay = [2_000, 4_000, 12_000, 30_000][attempt];
    if (this.disposed || delay === undefined || (this.recheck && this.recheck.attempt <= attempt)) return;
    if (this.recheck) clearTimeout(this.recheck.timer);
    const timer = setTimeout(() => {
      this.recheck = null;
      void this.reconcile(paseo, attempt).catch(error => this.warn("Could not reconcile scheduled runs", error));
    }, delay);
    this.recheck = { timer, attempt };
  }

  async reconcile(paseo: Paseo, attempt = 0): Promise<void> {
    if (this.disposed) return;
    const listing = await createArchiveHost(paseo).listAgents();
    if (!listing.complete) return;
    const grouped = new Map<string, ScheduleCleanupAgent[]>();
    for (const agent of listing.agents) {
      const id = isTopLevelScheduledAgent(agent);
      if (!id) continue;
      const owners = grouped.get(id) ?? [];
      owners.push(agent);
      grouped.set(id, owners);
    }
    for (const [scheduleId, owners] of grouped) {
      if (this.disposed) return;
      const runs = await this.getRuns(scheduleId);
      const reports: Replacement[] = [];
      for (const agent of owners) {
        const run = boundRun(runs, agent);
        if (!run) continue;
        if (run.status === "running" || agent.activeTurn || agent.status === "running") {
          this.requestRecheck(paseo, attempt + 1);
        } else if (
          run.status === "succeeded" &&
          (resolveScheduleOutcome({ agent, replyText: run.output ?? "", runOutput: run.output }).kind === "noop" ||
            getVerifiedScheduleOutcome(agent)?.outcome === "noop")
        ) {
          // Re-enter the same history and live guards even when this is the only run.
          await this.onTurnCompleted(agent, null, paseo);
        } else if (owners.length > 1 && isReplacement(run, agent)) {
          reports.push({ scheduleId, agent, run });
        }
      }
      for (const report of reports.sort((a, b) => b.run.startedAt - a.run.startedAt)) {
        if (!(await hasReportMessage(paseo, report.agent, report.run))) continue;
        await this.serialize(scheduleId, () => this.archiveSupersededRuns(paseo, report, runs, listing.agents));
        break;
      }
    }
  }

  async onTurnCompleted(
    hookAgent: Pick<ScheduleCleanupAgent, "id" | "workspaceId" | "parentAgentId" | "background" | "metadata">,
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

      const runs = await this.getRuns(scheduleId);
      const run = boundRun(runs, snapshot);
      if (!run) {
        return { action: "ignored", reason: "unverified_schedule_run", archivedWorkspaces: [], archivedAgents: [] };
      }
      if (run.status === "running" || snapshot.activeTurn || snapshot.status === "running") this.requestRecheck(paseo);
      if (run.status !== "succeeded") {
        return { action: "ignored", reason: "unsettled_run", archivedWorkspaces: [], archivedAgents: [] };
      }
      const rows = page.entries as unknown as TimelineEntryLike[];
      if (isCompactionTurn(rows, turnId)) {
        return {
          action: "ignored",
          reason: "compaction_turn",
          archivedWorkspaces: [],
          archivedAgents: [],
        };
      }
      const effectiveTurnId = turnId ?? extractLatestNonCompactionTurnId(rows);
      const replyText = extractTurnAssistantReply(
        rows,
        turnId,
        parseTimestampMs(snapshot.lastUserMessageAt),
      );
      // When a turn emits no assistant text, the daemon fills run.output with a synthetic
      // tool-activity summary; only treat run.output as substantive prose if it matches a
      // real assistant message in the timeline.
      const effectiveRunOutput =
        !replyText?.trim() && run.output?.trim() && !hasAssistantTextMatchingOutput(rows, run.output)
          ? ""
          : (run.output ?? null);

      const classification = classifyCompletedScheduleTurn({
        agent: snapshot,
        replyText,
        runOutput: effectiveRunOutput,
        turnId: effectiveTurnId,
        archiveOnFinish: false,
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
        const resolved = resolveScheduleOutcome({
          agent: snapshot,
          replyText,
          runOutput: effectiveRunOutput ?? "",
          turnId: effectiveTurnId,
        });
        if (resolved.kind !== "noop") {
          return { action: "ignored", reason: "no_reply_output_changed", archivedWorkspaces: [], archivedAgents: [] };
        }
        const fullRows = await fetchFullConversationForNoReplyCheck(paseo, snapshot.id, page);
        if (fullRows && unresolvedToolFailure(fullRows, effectiveTurnId) !== null) {
          return { action: "ignored", reason: "unrecovered_tool_error", archivedWorkspaces: [], archivedAgents: [] };
        }
        if (!fullRows || !isNoReplyTimelineClean(fullRows, effectiveTurnId)) {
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

        return this.archiveNoReplyRun(paseo, snapshot, scheduleId, run);
      }

      if (!isReplacement(run, snapshot) || replyText?.trim() !== run.output?.trim()) {
        return { action: "noop", reason: "no_completed_report", archivedWorkspaces: [], archivedAgents: [] };
      }
      return this.archiveSupersededRuns(paseo, { scheduleId, agent: snapshot, run }, runs);
    });
  }

  private async safeToArchive(
    paseo: Paseo,
    workspace: ScheduleCleanupWorkspace | null,
    members: readonly ScheduleCleanupAgent[],
    replacement?: Replacement,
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
    const [fresh, refreshed, runs] = await Promise.all([
      readArchiveState(paseo, host, this.options),
      workspace ? refreshCleanupWorkspace(paseo, workspace.id) : null,
      replacement ? this.getRuns(replacement.scheduleId) : [],
    ]);
    if (this.disposed || fresh.error) return false;
    const { state } = fresh;
    const allowsCleanup = (ws: ScheduleCleanupWorkspace) =>
      agentOnly ? allowsAgentOnlyCleanup(ws) : isWorkspaceSafeToArchive(ws, this.getOptOutLabel());
    if (workspace && (
      !refreshed || refreshed.id !== workspace.id ||
      refreshed.workspaceKind !== workspace.workspaceKind || refreshed.title !== workspace.title ||
      refreshed.workspaceDirectory !== workspace.workspaceDirectory ||
      refreshed.worktreeSlug !== workspace.worktreeSlug ||
      !state.allWorkspaces.some(w => w.id === workspace.id && w.title === workspace.title && allowsCleanup(w)) ||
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
      ? state.allAgents.filter(a => !a.archivedAt && a.workspaceId === workspace.id)
      : state.allAgents.filter(a => a.id === members[0]?.id && !a.archivedAt);
    if (current.length !== members.length || !current.length) return false;
    for (const agent of current) {
      const prior = members.find(a => a.id === agent.id);
      if (!prior || prior.workspaceId !== agent.workspaceId || prior.updatedAt !== agent.updatedAt ||
          prior.lastUserMessageAt !== agent.lastUserMessageAt ||
          isTopLevelScheduledAgent(prior) !== isTopLevelScheduledAgent(agent) ||
          prior.labels?.["paseo.schedule-run"] !== agent.labels?.["paseo.schedule-run"] ||
          prior.internal !== agent.internal || prior.parentAgentId !== agent.parentAgentId ||
          extractParentAgentLink(prior)?.parentServerId !== extractParentAgentLink(agent)?.parentServerId ||
          extractParentAgentLink(prior)?.parentAgentId !== extractParentAgentLink(agent)?.parentAgentId) return false;
    }
    if (replacement) {
      const latest = state.allAgents.find(a => a.id === replacement.agent.id);
      const owner = current.find(a => isTopLevelScheduledAgent(a) === replacement.scheduleId);
      const newRun = latest && boundRun(runs, latest);
      const oldRun = owner && boundRun(runs, owner);
      if (!latest || !newRun || !oldRun || isTopLevelScheduledAgent(latest) !== replacement.scheduleId ||
          newRun.id !== replacement.run.id || newRun.output !== replacement.run.output ||
          latest.updatedAt !== replacement.agent.updatedAt || !isReplacement(newRun, latest) ||
          oldRun.status !== "succeeded" || oldRun.startedAt >= newRun.startedAt ||
          (refreshed && !keepsGeneratedTitle(refreshed, oldRun))) return false;
    }
    // Archiving a parent can cascade beyond the workspace whose members were checked.
    const memberIds = new Set(current.map(a => a.id));
    if (state.allAgents.some(a => !a.archivedAt && !memberIds.has(a.id) &&
        memberIds.has(extractParentAgentLink(a)?.parentAgentId ?? ""))) return false;
    return !workspaceBlocker(agentOnly ? null : refreshed, current, state, this.getOptOutLabel(), replacement?.scheduleId);
  }

  private async archiveNoReplyRun(
    paseo: Paseo,
    original: ScheduleCleanupAgent,
    scheduleId: string,
    run: ScheduleRun,
  ): Promise<ScheduleCleanupResult> {
    const refreshed = await paseo.agents.ref(original.id).refresh();
    const liveAgent = refreshed?.agent;
    if (!liveAgent || liveAgent.archivedAt) {
      return { action: "noop", reason: "already_archived", archivedWorkspaces: [], archivedAgents: [] };
    }
    if (
      original.workspaceId !== liveAgent.workspaceId ||
      original.lastUserMessageAt !== liveAgent.lastUserMessageAt ||
      original.labels?.["paseo.schedule-run"] !== liveAgent.labels?.["paseo.schedule-run"] ||
      getVerifiedScheduleOutcome(liveAgent)?.outcome !== getVerifiedScheduleOutcome(original)?.outcome ||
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
      const wholeWorkspace = canArchiveWorkspaceForAgent(workspaceAgents, liveAgent.id, await this.options.getHostServerId?.(paseo));
      if (
        !listing.complete || !workspace || (wholeWorkspace && !keepsGeneratedTitle(workspace, run)) ||
        !(wholeWorkspace ? isWorkspaceSafeToArchive(workspace, this.getOptOutLabel()) : allowsAgentOnlyCleanup(workspace)) ||
        !owner || !boundRun([run], owner) || hasBlockingAgentState(owner) || isTopLevelScheduledAgent(owner) !== scheduleId ||
        !(await this.safeToArchive(paseo, workspace, wholeWorkspace ? workspaceAgents : [owner], undefined, !wholeWorkspace))
      ) {
        return { action: "ignored", reason: "no_reply_state_changed", archivedWorkspaces: [], archivedAgents: [] };
      }
      if (wholeWorkspace) {
        this.archivingWorkspaceIds.add(workspaceId);
        try {
          if (!(await this.safeToArchive(paseo, workspace, workspaceAgents, undefined, false))) {
            return { action: "ignored", reason: "no_reply_state_changed", archivedWorkspaces: [], archivedAgents: [] };
          }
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
        } finally {
          this.archivingWorkspaceIds.delete(workspaceId);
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
    replacement: Replacement,
    runs: readonly ScheduleRun[],
    agents?: readonly ScheduleCleanupAgent[],
  ): Promise<ScheduleCleanupResult> {
    const host = createArchiveHost(paseo);
    if (!agents) {
      const listing = await host.listAgents();
      if (!listing.complete) {
        return { action: "noop", reason: "incomplete_enumeration", archivedWorkspaces: [], archivedAgents: [] };
      }
      agents = listing.agents;
    }
    const archivedWorkspaces: string[] = [];
    const archivedAgents: string[] = [];
    const hostId = await this.options.getHostServerId?.(paseo);
    for (const { owner, run, members } of supersededCandidates(agents, runs, replacement, hostId)) {
      if (this.disposed) break;
      const id = owner.workspaceId;
      const ws = id ? await refreshCleanupWorkspace(paseo, id) : null;
      if (id && (!isWorkspaceSafeToArchive(ws, this.getOptOutLabel()) || (ws && !keepsGeneratedTitle(ws, run)))) continue;
      if (id) this.archivingWorkspaceIds.add(id);
      try {
        if (!(await this.safeToArchive(paseo, ws, members, replacement))) continue;
        if (id) {
          const result = await host.archive(id);
          if (result.error || result.warnings?.length || !result.archivedAt) {
            this.warn(`[paseo-ask-inbox] blocked superseded workspace archive ${id}: ${result.error ?? result.warnings}`);
            continue;
          }
          archivedWorkspaces.push(id);
        } else {
          await paseo.agents.ref(owner.id).archive();
          archivedAgents.push(owner.id);
        }
        this.log(`[paseo-ask-inbox] archived superseded schedule run ${id ?? owner.id} (replaced by ${replacement.agent.id})`);
      } catch (error) {
        this.warn(`[paseo-ask-inbox] error archiving superseded schedule run ${id ?? owner.id}`, error);
      } finally {
        if (id) this.archivingWorkspaceIds.delete(id);
      }
    }
    return {
      action: archivedWorkspaces.length || archivedAgents.length ? "archived_superseded" : "noop",
      archivedWorkspaces,
      archivedAgents,
    };
  }
}
