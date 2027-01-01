import {
  normalizeEngine,
  type AutoOverride,
  type CompactionTrigger,
  type EngineKind,
  type IdleCompactConfig,
  type SessionKind,
} from "../shared/config";
import { hasGuardLabel } from "../shared/label-guards";
import { identifyBot, type BotSession } from "../shared/bot-identity";
import { COMPACTION_MESSAGE_PREFIX, isCompactionUserMessage } from "../shared/compaction";

export const AUTO_COMPACT_OVERRIDE_METADATA_KEY = "idle-compact.auto";

export interface TailTimelineEntry {
  turnId: string | null;
  item: {
    type: string;
    text?: string;
    clientMessageId?: string;
  };
}

export interface SessionIdentity extends BotSession {
  readonly background?: boolean;
  readonly internal?: boolean;
  readonly labels?: Readonly<Record<string, string>> | null;
}

export interface CompactionCandidate {
  agentId: string;
  provider: string;
  autoEnabled: boolean;
  turnId: string;
  completedAtMs: number;
  usedTokens: number;
  cacheStatus?: { expiresAtMs: number | null } | null;
  archived: boolean;
  hasActiveTurn: boolean;
  hasCompactCommand: boolean;
  latestTailTurnId: string | null;
  wasCompactionTurn: boolean;
  lastCompactedTurnId: string | null;
}

export type EvaluationDecision =
  | { action: "skip"; reason: string }
  | { action: "wait"; dueAtMs: number }
  | { action: "dry_run"; messageId: string }
  | { action: "compact"; messageId: string };

export const COMPACT_COMMAND = "/compact";
export const PLUGIN_COMPACT_MESSAGE_PREFIX = COMPACTION_MESSAGE_PREFIX;

const SCHEDULE_ID_LABEL_KEY = "paseo.schedule-id";

export function classifySession(session: SessionIdentity): SessionKind {
  if (hasGuardLabel(session.labels, SCHEDULE_ID_LABEL_KEY)) return "scheduled";
  if (session.background || session.internal) return "task";
  const role = identifyBot(session)?.role;
  if (role === "routine") return "scheduled";
  return role === "resident" ? "bot" : "task";
}

export function readAutoOverride(
  metadata?: Readonly<Record<string, unknown>> | null,
): AutoOverride {
  const raw = metadata?.[AUTO_COMPACT_OVERRIDE_METADATA_KEY];
  if (raw === true) return "on";
  if (raw === false) return "off";
  return "default";
}

export function resolveAutoEnabled(
  sessionKind: SessionKind,
  autoOverride: AutoOverride,
): boolean {
  if (autoOverride === "on") return true;
  if (autoOverride === "off") return false;
  return sessionKind === "bot";
}

export function metadataValueForOverride(
  sessionKind: SessionKind,
  enabled: boolean,
): boolean | null {
  return enabled === (sessionKind === "bot") ? null : enabled;
}

export function idleMinutesForProvider(
  provider: string,
  config: IdleCompactConfig,
): number | null {
  switch (normalizeEngine(provider)) {
    case "antigravity":
      return config.antigravityIdleMinutes;
    case "claude":
      return config.claudeIdleMinutes;
    case "codex":
      return config.codexIdleMinutes;
    case "omp":
      return config.ompIdleMinutes;
    case "pi":
      return config.piIdleMinutes;
    default:
      return null;
  }
}

/** Rows another plugin adds to an idle conversation carry no turn, so they never count as newer work. */
export function latestTurnId(entries: readonly TailTimelineEntry[]): string | null {
  return entries.findLast((entry) => entry.turnId)?.turnId ?? null;
}

export function isCompactionTurn(
  entries: readonly TailTimelineEntry[],
  turnId: string,
): boolean {
  return entries.some(
    (entry) => entry.turnId === turnId && isCompactionUserMessage(entry.item),
  );
}

export function compactionMessageId(turnId: string): string {
  return `${PLUGIN_COMPACT_MESSAGE_PREFIX}${turnId}`;
}

export function manualCompactionMessageId(nowMs: number): string {
  return `${PLUGIN_COMPACT_MESSAGE_PREFIX}manual:${nowMs}`;
}

export function parsePluginCompactionTrigger(
  clientMessageId?: string | null,
): CompactionTrigger | null {
  if (!clientMessageId || !clientMessageId.startsWith(PLUGIN_COMPACT_MESSAGE_PREFIX)) {
    return null;
  }
  return clientMessageId.startsWith(`${PLUGIN_COMPACT_MESSAGE_PREFIX}manual:`) ? "manual" : "auto";
}

export function findCompactionMessageId(
  entries: readonly TailTimelineEntry[],
  turnId: string | null,
): string | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (turnId && entry.turnId !== turnId) continue;
    if (isCompactionUserMessage(entry.item)) {
      return typeof entry.item.clientMessageId === "string" ? entry.item.clientMessageId : null;
    }
  }
  return null;
}

export function requiresTurnConfirmation(engine: EngineKind): boolean {
  return engine !== "codex";
}

export function evaluateCompactionCandidate(
  candidate: CompactionCandidate,
  config: IdleCompactConfig,
  nowMs: number,
): EvaluationDecision {
  const idleMinutes = idleMinutesForProvider(candidate.provider, config);
  if (idleMinutes === null) {
    return { action: "skip", reason: "unsupported-provider" };
  }
  if (idleMinutes <= 0) {
    return { action: "skip", reason: "provider-disabled" };
  }
  if (!candidate.autoEnabled) {
    return { action: "skip", reason: "session-auto-disabled" };
  }
  if (candidate.archived) {
    return { action: "skip", reason: "archived" };
  }
  if (candidate.hasActiveTurn) {
    return { action: "skip", reason: "active-turn" };
  }
  if (candidate.lastCompactedTurnId === candidate.turnId) {
    return { action: "skip", reason: "already-compacted" };
  }
  if (candidate.usedTokens < config.tokenThreshold) {
    return { action: "skip", reason: "below-threshold" };
  }
  if (candidate.wasCompactionTurn) {
    return { action: "skip", reason: "compaction-turn" };
  }
  if (candidate.latestTailTurnId !== candidate.turnId) {
    return { action: "skip", reason: "superseded-turn" };
  }
  if (!candidate.hasCompactCommand) {
    return { action: "skip", reason: "compact-command-unavailable" };
  }

  const dueAtMs = candidate.completedAtMs + idleMinutes * 60_000;
  if (nowMs < dueAtMs) {
    return { action: "wait", dueAtMs };
  }

  const expiry = candidate.cacheStatus?.expiresAtMs;
  if (expiry != null && expiry <= nowMs) {
    return { action: "skip", reason: "cache-expired" };
  }

  const messageId = compactionMessageId(candidate.turnId);
  return config.dryRun
    ? { action: "dry_run", messageId }
    : { action: "compact", messageId };
}
