import { randomBytes } from "node:crypto";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { readAgentAutoResumeState } from "../shared/auto-resume";
import { isCompactionUserMessage, type CompactionTimelineRowLike } from "../shared/compaction";
import { parseCyberPolicyFailoverRecord } from "../shared/cyber-policy-failover";
import { detectUnsettledHighRiskTool, type TimelineToolRowLike } from "../shared/error-retry";
import { isAntigravityFamily } from "../shared/provider-family";
import { parsePiFallbackRecord } from "../shared/pi-fallback";
import {
  AUTO_RESUME_METADATA_KEY,
  CYBER_POLICY_FAILOVER_METADATA_KEY,
  LEGACY_AUTO_RESUME_METADATA_KEY,
  LEGACY_PI_FALLBACK_METADATA_KEY,
  PI_FALLBACK_METADATA_KEY,
  RECOVERY_SWITCHES_METADATA_KEY,
  SMART_ROUTER_ROUTE_METADATA_KEY,
  SMART_ROUTER_TARGET_MODEL_METADATA_KEY,
  countRecentRecoverySwitches,
  parseRecoverySwitches,
  parseRouteProvenance,
  type RecoverySwitchRecord,
  type RouteSwitchTrigger,
} from "../shared/route-metadata";
import { refreshForRecovery, timeMs, type AgentHandle, type ResumeAgent } from "./resume-lifecycle";

export const RECOVERY_SWITCH_WINDOW_MS = 30 * 60_000;
export const MAX_RECOVERY_SWITCHES_PER_WINDOW = 2;
const MAX_STORED_RECOVERY_SWITCHES = 10;

export interface AgentRecoveryLock {
  run<T>(agentId: string, work: () => Promise<T>): Promise<T>;
}

/**
 * Per-host serialization lock shared across AutoResume, PiFallback, CyberPolicyFailover, and
 * delegated `switch_agent_provider` so concurrent recovery paths cannot double-spend the 2/30m
 * switch budget or race on metadata transitions for the same agent.
 */
export function createAgentRecoveryLock(): AgentRecoveryLock {
  const queues = new Map<string, Promise<void>>();
  return {
    run<T>(agentId: string, work: () => Promise<T>): Promise<T> {
      const prev = queues.get(agentId) ?? Promise.resolve();
      const result = prev.then(work);
      const tail = result.then(
        () => {},
        () => {},
      );
      queues.set(agentId, tail);
      void tail.then(() => {
        if (queues.get(agentId) === tail) queues.delete(agentId);
      });
      return result;
    },
  };
}

export const defaultAgentRecoveryLock = createAgentRecoveryLock();

export class RecoverySwitchBudgetError extends Error {
  readonly code = "recovery_switch_budget_exceeded";

  constructor(message = "目标会话 30 分钟内已达自动/交办切模次数上限，已拒绝继续切模。") {
    super(message);
    this.name = "RecoverySwitchBudgetError";
  }
}

export function listRecentRecoverySwitches(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  nowMs: number,
  windowMs = RECOVERY_SWITCH_WINDOW_MS,
): RecoverySwitchRecord[] {
  const stored = countRecentRecoverySwitches(
    parseRecoverySwitches(metadata?.[RECOVERY_SWITCHES_METADATA_KEY]),
    nowMs,
    windowMs,
  );
  const seen = new Set(
    stored.map((rec) => `${rec.at}:${rec.fromProvider}->${rec.toProvider}:${rec.trigger}`),
  );
  const merged: RecoverySwitchRecord[] = [...stored];

  const routeMeta = parseRouteProvenance(metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY]);
  if (routeMeta) {
    const unmatched = stored.slice();
    for (const sw of routeMeta.switches) {
      const atMs = timeMs(sw.at);
      if (!atMs || nowMs - atMs >= windowMs || nowMs - atMs < -60_000) continue;
      const key = `${sw.at}:${sw.fromProvider}->${sw.toProvider}:${sw.trigger}`;
      // Older in-route switches stamped the reservation first and its mirror at commit.
      // Consume one matching reservation so close, repeated transitions still spend separate slots.
      const match = unmatched.findIndex(rec => {
        if (rec.trigger !== sw.trigger || rec.fromProvider !== sw.fromProvider ||
            rec.toProvider !== sw.toProvider || rec.fromModel !== sw.fromModel ||
            rec.toModel !== sw.toModel) return false;
        const elapsed = atMs - timeMs(rec.at);
        return elapsed === 0 || (sw.trigger === "quota_failover" && rec.status === "committed" &&
          elapsed > 0 && elapsed <= 60_000);
      });
      if (match >= 0) {
        unmatched.splice(match, 1);
        continue;
      }
      seen.add(key);
      merged.push({
        id: `legacy-route:${atMs}`,
        at: sw.at,
        status: "committed",
        trigger: sw.trigger,
        fromProvider: sw.fromProvider,
        fromModel: sw.fromModel,
        toProvider: sw.toProvider,
        toModel: sw.toModel,
      });
    }
  }

  const cyber = parseCyberPolicyFailoverRecord(metadata?.[CYBER_POLICY_FAILOVER_METADATA_KEY]);
  if (cyber) {
    const atMs = timeMs(cyber.at);
    if (atMs && nowMs - atMs < windowMs && nowMs - atMs >= -60_000) {
      const key = `${cyber.at}:${cyber.fromProvider}->${cyber.toProvider}:cyber_policy_failover`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push({
          id: `legacy-cyber:${atMs}`,
          at: cyber.at,
          status: "committed",
          trigger: "cyber_policy_failover",
          fromProvider: cyber.fromProvider,
          fromModel: cyber.fromModel,
          toProvider: cyber.toProvider,
          toModel: cyber.toModel,
        });
      }
    }
  }

  const pi =
    parsePiFallbackRecord(metadata?.[PI_FALLBACK_METADATA_KEY]) ??
    parsePiFallbackRecord(metadata?.[LEGACY_PI_FALLBACK_METADATA_KEY]);
  if (pi) {
    const atMs = timeMs(pi.at);
    if (atMs && nowMs - atMs < windowMs && nowMs - atMs >= -60_000) {
      const key = `${pi.at}:omp->${pi.toProvider}:pi_fallback`;
      const altKey = `${pi.at}:pi->${pi.toProvider}:pi_fallback`;
      if (!seen.has(key) && !seen.has(altKey)) {
        seen.add(key);
        merged.push({
          id: `legacy-pi:${atMs}`,
          at: pi.at,
          status: "committed",
          trigger: "pi_fallback",
          fromProvider: "omp",
          fromModel: pi.fromModel,
          toProvider: pi.toProvider,
          toModel: pi.toModel,
        });
      }
    }
  }

  return merged;
}

export function hasPolicyFailoverHistory(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  return Boolean(
    parseCyberPolicyFailoverRecord(metadata?.[CYBER_POLICY_FAILOVER_METADATA_KEY]) ||
    parseRouteProvenance(metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY])?.switches.some(
      sw => sw.trigger === "cyber_policy_failover",
    ) ||
    parseRecoverySwitches(metadata?.[RECOVERY_SWITCHES_METADATA_KEY]).some(
      sw => sw.trigger === "cyber_policy_failover",
    )
  );
}

export function hasExceededRecoverySwitchBudget(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  nowMs: number,
): boolean {
  return listRecentRecoverySwitches(metadata, nowMs).length >= MAX_RECOVERY_SWITCHES_PER_WINDOW;
}

/**
 * Atomically re-reads live agent metadata (when available), verifies the 2/30m recovery switch
 * budget has not been exceeded, and writes a pending reservation before executing a switch.
 * Callers MUST invoke this inside the shared `AgentRecoveryLock` for `agentId`.
 */
export async function reserveRecoverySwitch(params: {
  handle: AgentHandle;
  metadata?: Readonly<Record<string, unknown>> | null;
  trigger: RouteSwitchTrigger;
  fromProvider: string;
  fromModel: string | null;
  toProvider: string;
  toModel: string;
  nowMs: number;
}): Promise<{ id: string; records: RecoverySwitchRecord[] }> {
  let latestMeta: Readonly<Record<string, unknown>> | null | undefined = params.metadata;
  if (typeof params.handle.refresh === "function") {
    const fresh = await refreshForRecovery(params.handle);
    if (!fresh) {
      throw new Error("无法读取目标会话最新状态，拒绝预留恢复切模配额。");
    }
    latestMeta = fresh.metadata;
  }

  if (hasExceededRecoverySwitchBudget(latestMeta, params.nowMs)) {
    throw new RecoverySwitchBudgetError();
  }

  const existing = parseRecoverySwitches(latestMeta?.[RECOVERY_SWITCHES_METADATA_KEY]);
  const id = `sw-${params.nowMs.toString(36)}-${randomBytes(3).toString("hex")}`;
  const record: RecoverySwitchRecord = {
    id,
    at: new Date(params.nowMs).toISOString(),
    status: "pending",
    trigger: params.trigger,
    fromProvider: params.fromProvider,
    fromModel: params.fromModel,
    toProvider: params.toProvider,
    toModel: params.toModel,
  };
  const next = [...existing, record].slice(-MAX_STORED_RECOVERY_SWITCHES);
  await params.handle.setMetadata({
    [RECOVERY_SWITCHES_METADATA_KEY]: next as unknown as JsonValue,
  });
  return { id, records: next };
}

export function markRecoverySwitchCommitted(
  records: readonly RecoverySwitchRecord[],
  switchId: string,
): RecoverySwitchRecord[] {
  return records.map((rec) =>
    rec.id === switchId ? { ...rec, status: "committed" as const } : rec,
  );
}

/**
 * Commits a reserved recovery switch by re-reading live metadata first so concurrent records are
 * never clobbered. When `clearDelegationJobId` is supplied, clears `AUTO_RESUME_METADATA_KEY` ONLY
 * if the live agent still holds that exact jobId.
 */
export async function commitRecoverySwitch(params: {
  handle: AgentHandle;
  switchId: string;
  fallbackRecords: readonly RecoverySwitchRecord[];
  clearDelegationJobId?: string | null;
  extraPatch?: Record<string, JsonValue>;
}): Promise<void> {
  let baseRecords: readonly RecoverySwitchRecord[] = params.fallbackRecords;
  let clearDelegation = false;

  if (typeof params.handle.refresh === "function") {
    const fresh = await refreshForRecovery(params.handle);
    if (fresh) {
      const liveRecords = parseRecoverySwitches(fresh.metadata?.[RECOVERY_SWITCHES_METADATA_KEY]);
      if (liveRecords.some((rec) => rec.id === params.switchId)) {
        baseRecords = liveRecords;
      } else {
        const reserved = params.fallbackRecords.find((rec) => rec.id === params.switchId);
        baseRecords = reserved
          ? [...liveRecords, reserved].slice(-MAX_STORED_RECOVERY_SWITCHES)
          : liveRecords;
      }
      if (params.clearDelegationJobId) {
        const liveJob = readAgentAutoResumeState(
          (fresh.metadata as Record<string, unknown> | null | undefined) ?? null,
        );
        clearDelegation = liveJob?.jobId === params.clearDelegationJobId;
      }
    }
  } else if (params.clearDelegationJobId) {
    clearDelegation = true;
  }

  const latest = baseRecords.at(-1);
  const patch: Record<string, JsonValue> = {
    ...(params.extraPatch ?? {}),
    ...(latest?.id === params.switchId && isAntigravityFamily(latest.toProvider)
      ? { [SMART_ROUTER_TARGET_MODEL_METADATA_KEY]: { provider: latest.toProvider, model: latest.toModel } }
      : {}),
    [RECOVERY_SWITCHES_METADATA_KEY]: markRecoverySwitchCommitted(
      baseRecords,
      params.switchId,
    ) as unknown as JsonValue,
    ...(clearDelegation
      ? {
          [AUTO_RESUME_METADATA_KEY]: null,
          [LEGACY_AUTO_RESUME_METADATA_KEY]: null,
        }
      : {}),
  };
  await params.handle.setMetadata(patch);
}

export async function releaseRecoverySwitchIfUnchanged(params: {
  handle: AgentHandle;
  switchId: string;
  expectedFromProvider: string;
}): Promise<void> {
  if (typeof params.handle.refresh !== "function") return;
  const fresh = await refreshForRecovery(params.handle);
  // Only release the reserved slot when the provider is confirmed unchanged; unknown or switched
  // outcomes keep the reservation so repeated crashes cannot bypass the loop budget.
  if (!fresh || fresh.provider !== params.expectedFromProvider) return;
  const current = parseRecoverySwitches(fresh.metadata?.[RECOVERY_SWITCHES_METADATA_KEY]);
  const remaining = current.filter((rec) => rec.id !== params.switchId);
  await params.handle
    .setMetadata({
      [RECOVERY_SWITCHES_METADATA_KEY]:
        remaining.length > 0 ? (remaining as unknown as JsonValue) : null,
    })
    .catch(() => {});
}

export type TimelineCursor = Parameters<AgentHandle["timeline"]["refetch"]>[0] extends { cursor?: infer C }
  ? C
  : unknown;

export interface TimelinePageLike {
  readonly entries?: readonly unknown[];
  readonly gap?: boolean;
  readonly error?: unknown;
  readonly staleCursor?: boolean;
  readonly hasOlder?: boolean;
  readonly startCursor?: TimelineCursor | null;
}

interface TimelineRowShape {
  turnId?: string | null;
  timestamp?: string | null;
  item?: Record<string, unknown>;
}

// A different tail can precede a stop that was never projected. Only positive evidence
// of takeover supersedes it. Compaction is maintenance, not another user request.
export function stopTurnPosition(
  entries: readonly (CompactionTimelineRowLike & { timestamp?: string | null })[],
  turnId: string | null,
  agent: ResumeAgent,
): "current" | "superseded" | "unlocated" {
  if (!turnId) return "current";
  const userIndex = entries.findLastIndex(row =>
    row.item?.type === "user_message" && !isCompactionUserMessage(row.item));
  const stopIndex = entries.findLastIndex(row => row.turnId === turnId);
  if (stopIndex >= 0) return userIndex > stopIndex ? "superseded" : "current";
  const user = entries[userIndex];
  if (!user?.turnId) return "current";
  const stopped = timeMs(agent.attentionTimestamp);
  if ((stopped && timeMs(user.timestamp) > stopped) ||
      (!agent.activeTurn && agent.lastSettledTurnId === user.turnId)) return "superseded";
  return "unlocated";
}

function hasTurnRows(entries: readonly unknown[], turnId: string): boolean {
  return entries.some(
    (raw) => raw && typeof raw === "object" && (raw as TimelineRowShape).turnId === turnId,
  );
}

/**
 * Splits a timeline sequence into turn segments starting at each `user_message` and returns the
 * latest non-compaction segment at or before `stoppedAtMs` (ignoring later `/compact` turns).
 */
function findInterruptedNonCompactionSlice(
  entries: readonly unknown[],
  stoppedAtMs: number | null,
): { found: true; rows: readonly unknown[]; turnId: string | null } | { found: false } {
  const segments: Array<{
    isCompaction: boolean;
    turnId: string | null;
    startedAtMs: number;
    rows: unknown[];
  }> = [];

  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as TimelineRowShape;
    const item = row.item;
    if (item?.type === "user_message") {
      segments.push({
        isCompaction: isCompactionUserMessage(item),
        turnId: typeof row.turnId === "string" && row.turnId.trim() ? row.turnId.trim() : null,
        startedAtMs: timeMs(row.timestamp),
        rows: [raw],
      });
    } else if (segments.length > 0) {
      const current = segments[segments.length - 1]!;
      current.rows.push(raw);
      if (!current.turnId && typeof row.turnId === "string" && row.turnId.trim()) {
        current.turnId = row.turnId.trim();
      }
    } else {
      segments.push({
        isCompaction: false,
        turnId: typeof row.turnId === "string" && row.turnId.trim() ? row.turnId.trim() : null,
        startedAtMs: timeMs(row.timestamp),
        rows: [raw],
      });
    }
  }

  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i]!;
    if (seg.isCompaction) continue;
    if (stoppedAtMs !== null && seg.startedAtMs > stoppedAtMs + 5_000) continue;
    return { found: true, rows: seg.rows, turnId: seg.turnId };
  }
  return { found: false };
}

export type StopTurnBlock =
  | { blocked: true; cause: "tool"; toolLabel: string }
  | { blocked: true; cause: "unverifiable"; reason: string };

export function describeStopTurnBlock(block: StopTurnBlock): string {
  return block.cause === "tool"
    ? `中断回合存在未落盘高风险操作（${block.toolLabel}）`
    : `无法核实中断回合的操作记录（${block.reason}）`;
}

function unreadableHistory(page: TimelinePageLike | null): StopTurnBlock {
  const reason = page?.gap ? "时间线存在缺口" : page?.staleCursor ? "时间线游标已失效" : "无法读取时间线";
  return { blocked: true, cause: "unverifiable", reason };
}

function inspectTools(rows: readonly unknown[], turnId: string | null, closingWarning?: string) {
  const result = detectUnsettledHighRiskTool(rows as readonly TimelineToolRowLike[], turnId, closingWarning);
  return result.blocked ? { ...result, cause: "tool" as const } : result;
}

/**
 * Inspect the interrupted turn for unsettled high-risk tools, walking backward past later turns
 * (such as `/compact`) when needed — both when `stopTurnId` is recorded and when `stopTurnId` is
 * omitted. Fails closed on timeline errors, gaps, stale cursors, or unlocatable/empty history so
 * recovery and Bot handoffs never blindly resume or switch across an unverified external write.
 */
export async function inspectStopTurnSafety(params: {
  handle: AgentHandle;
  stopTurnId: string | null;
  stoppedAt?: string | null;
  initialPage?: TimelinePageLike | null;
  closingWarning?: string;
}): Promise<StopTurnBlock | { blocked: false }> {
  const firstPage: TimelinePageLike | null =
    params.initialPage !== undefined
      ? params.initialPage
      : await params.handle.timeline
          .refetch({ direction: "tail", limit: 2, wholeTurns: true })
          .catch(() => null);

  if (
    !firstPage ||
    firstPage.error ||
    firstPage.gap ||
    firstPage.staleCursor ||
    !Array.isArray(firstPage.entries)
  ) {
    return unreadableHistory(firstPage);
  }

  let page: TimelinePageLike = firstPage;
  let entries = [...firstPage.entries];

  if (params.stopTurnId) {
    if (!hasTurnRows(entries, params.stopTurnId)) {
      for (let step = 0; step < 3 && page.hasOlder && page.startCursor; step += 1) {
        const older: TimelinePageLike | null = await params.handle.timeline
          .refetch({
            direction: "before",
            cursor: page.startCursor as never,
            limit: 4,
            wholeTurns: true,
          })
          .catch(() => null);
        if (!older || older.error || older.gap || older.staleCursor || !Array.isArray(older.entries)) {
          return unreadableHistory(older);
        }
        if (older.entries.length === 0) break;
        entries = [...older.entries, ...entries];
        page = older;
        if (hasTurnRows(entries, params.stopTurnId)) break;
      }

      if (!hasTurnRows(entries, params.stopTurnId)) {
        return { blocked: true, cause: "unverifiable", reason: "未找到中断回合，记录可能已压缩或截断" };
      }
    }

    return inspectTools(entries, params.stopTurnId, params.closingWarning);
  }

  // `stopTurnId` absent: walk backward past `/compact` turns using the stop timestamp boundary.
  const stoppedAtMs = params.stoppedAt ? timeMs(params.stoppedAt) || null : null;
  let slice = findInterruptedNonCompactionSlice(entries, stoppedAtMs);
  for (let step = 0; step < 3 && !slice.found && page.hasOlder && page.startCursor; step += 1) {
    const older: TimelinePageLike | null = await params.handle.timeline
      .refetch({
        direction: "before",
        cursor: page.startCursor as never,
        limit: 4,
        wholeTurns: true,
      })
      .catch(() => null);
    if (!older || older.error || older.gap || older.staleCursor || !Array.isArray(older.entries)) {
      return unreadableHistory(older);
    }
    if (older.entries.length === 0) break;
    entries = [...older.entries, ...entries];
    page = older;
    slice = findInterruptedNonCompactionSlice(entries, stoppedAtMs);
  }

  if (!slice.found) {
    return { blocked: true, cause: "unverifiable", reason: "未找到中断回合，记录可能已压缩或截断" };
  }

  return inspectTools(slice.rows, slice.turnId, params.closingWarning);
}
