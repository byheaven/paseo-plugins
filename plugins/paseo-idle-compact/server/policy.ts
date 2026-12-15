import {
  normalizeEngine,
  type AutoOverride,
  type CompactionTrigger,
  type EngineKind,
  type IdleCompactConfig,
  type SessionKind,
} from "../shared/config";

export const AUTO_COMPACT_OVERRIDE_METADATA_KEY = "idle-compact.auto";

export interface TailTimelineEntry {
  turnId: string | null;
  item: {
    type: string;
    text?: string;
    clientMessageId?: string;
  };
}

export interface SessionIdentity {
  cwd?: string | null;
  background?: boolean;
  parentAgentId?: string | null;
  labels?: Readonly<Record<string, string>> | null;
  metadata?: Readonly<Record<string, unknown>> | null;
}

export interface CompactionCandidate {
  agentId: string;
  provider: string;
  autoEnabled: boolean;
  turnId: string;
  completedAtMs: number;
  usedTokens: number;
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
export const PLUGIN_COMPACT_MESSAGE_PREFIX = "paseo-idle-compact:";

const SCHEDULE_ID_LABEL_KEY = "paseo.schedule-id";
const PARENT_AGENT_LABEL_KEY = "paseo.parent-agent-id";
const BOT_ID_METADATA_KEY = "personal-assistants.bot-id";
const BOT_EXTRACTOR_METADATA_KEY = "personal-assistants.memory-extractor";
const BOT_EVENT_RUN_METADATA_KEY = "personal-assistants.event-run";
const BOT_DELEGATION_TASK_METADATA_KEY = "personal-assistants.delegation-task-id";
const BOT_DELEGATION_BOT_METADATA_KEY = "personal-assistants.delegated-bot-id";
const BOT_UNVERIFIED_HUB_METADATA_KEY = "personal-assistants.unverified-hub-launch";
const BOT_WORKSPACE_PATH_PATTERN =
  /(?:^|[\\/])plugin-data[\\/]personal-assistants[\\/]bots[\\/][^\\/]+[\\/]workspace(?:[\\/]|$)/;

function hasNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function classifySession(identity: SessionIdentity): SessionKind {
  if (hasNonEmptyString(identity.labels?.[SCHEDULE_ID_LABEL_KEY])) {
    return "scheduled";
  }

  const metadata = identity.metadata;
  const isInternalBotHelper =
    Boolean(identity.background) ||
    hasNonEmptyString(metadata?.[BOT_EXTRACTOR_METADATA_KEY]) ||
    metadata?.[BOT_EVENT_RUN_METADATA_KEY] !== undefined ||
    metadata?.[BOT_DELEGATION_TASK_METADATA_KEY] !== undefined ||
    metadata?.[BOT_DELEGATION_BOT_METADATA_KEY] !== undefined ||
    metadata?.[BOT_UNVERIFIED_HUB_METADATA_KEY] === true;

  if (isInternalBotHelper) {
    return "task";
  }

  const hasParentAgent =
    hasNonEmptyString(identity.parentAgentId) ||
    hasNonEmptyString(identity.labels?.[PARENT_AGENT_LABEL_KEY]);

  if (hasParentAgent) {
    return "task";
  }

  if (
    hasNonEmptyString(metadata?.[BOT_ID_METADATA_KEY]) ||
    (typeof identity.cwd === "string" && BOT_WORKSPACE_PATH_PATTERN.test(identity.cwd))
  ) {
    return "bot";
  }

  return "task";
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

export function isCompactionTurn(
  entries: readonly TailTimelineEntry[],
  turnId: string,
): boolean {
  return entries.some(
    (entry) =>
      entry.turnId === turnId &&
      entry.item.type === "user_message" &&
      typeof entry.item.text === "string" &&
      /^\/compact(?:\s|$)/.test(entry.item.text.trimStart()),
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
    if (
      entry.item.type === "user_message" &&
      typeof entry.item.text === "string" &&
      /^\/compact(?:\s|$)/.test(entry.item.text.trimStart())
    ) {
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

  const messageId = compactionMessageId(candidate.turnId);
  return config.dryRun
    ? { action: "dry_run", messageId }
    : { action: "compact", messageId };
}
