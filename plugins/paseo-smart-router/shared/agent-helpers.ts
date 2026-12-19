import {
  PARENT_AGENT_ID_LABEL_KEY,
  identifyBot,
  isHiddenHelperAgent,
  type BotIdentity,
  type BotRole,
  type BotSession,
} from "./bot-identity";
import { readNativeModeGuardRecord } from "./route-metadata";
import type { BotMatchRule } from "./settings";

export const PARENT_SERVER_ID_LABEL_KEY = "paseo.parent-server-id";
export const SCHEDULE_ID_LABEL_KEY = "paseo.schedule-id";
export const SCHEDULE_RUN_LABEL_KEY = "paseo.schedule-run";

export const NATIVE_MODE_GUARD_OPT_OUT_LABEL_KEY = "smart-router.keep-mode";
export const NATIVE_MODE_GUARD_OPT_OUT_METADATA_KEY = "smart-router.keepMode";

function isTruthyFlag(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on";
  }
  return false;
}

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

export function hasNativeModeGuardOptOut(input: {
  metadata?: Readonly<Record<string, unknown>> | null;
  labels?: Readonly<Record<string, string>> | null;
}): boolean {
  const meta = input.metadata;
  if (
    meta &&
    (isTruthyFlag(meta[NATIVE_MODE_GUARD_OPT_OUT_METADATA_KEY]) ||
      isTruthyFlag(meta[NATIVE_MODE_GUARD_OPT_OUT_LABEL_KEY]))
  ) {
    return true;
  }
  const labels = input.labels;
  if (
    labels &&
    (isTruthyFlag(labels[NATIVE_MODE_GUARD_OPT_OUT_LABEL_KEY]) ||
      isTruthyFlag(labels[NATIVE_MODE_GUARD_OPT_OUT_METADATA_KEY]))
  ) {
    return true;
  }
  return false;
}

// A declared identity must never change what a session may do without asking, so approvals
// follow only the plugin whose dispatch markers this guard already relies on.
function roleTrustedForApprovals(session: BotSession): BotRole | null {
  const bot = identifyBot(session);
  return bot?.source === "personal-assistants" ? bot.role : null;
}

export function isDispatchedOrScheduledSession(input: {
  parentAgentId?: string | null;
  metadata?: Readonly<Record<string, unknown>> | null;
  labels?: Readonly<Record<string, string>> | null;
}): boolean {
  if (hasNonEmptyString(input.parentAgentId)) return true;
  const labels = input.labels;
  if (
    labels &&
    (hasNonEmptyString(labels[PARENT_AGENT_ID_LABEL_KEY]) ||
      hasNonEmptyString(labels[SCHEDULE_ID_LABEL_KEY]) ||
      hasNonEmptyString(labels[SCHEDULE_RUN_LABEL_KEY]))
  ) {
    return true;
  }
  return roleTrustedForApprovals(input) === "delegated";
}

export interface GuardSession {
  parentAgentId?: string | null;
  currentModeId?: string | null;
  availableModes?: readonly { id: string; isUnattended?: boolean }[] | null;
  options?: Readonly<Record<string, unknown>> | null;
  internal?: boolean;
  background?: boolean;
  workspaceBackground?: boolean;
  metadata?: Readonly<Record<string, unknown>> | null;
  labels?: Readonly<Record<string, string>> | null;
}

export function isNativeModeGuardExcludedHelper(input: GuardSession): boolean {
  const { internal, metadata, labels } = input;
  if (isHiddenHelperAgent({ internal, metadata, labels })) return true;
  const role = roleTrustedForApprovals(input);
  if (role === "routine") return true;
  if (hasNonEmptyString(input.labels?.["cheapskate.owner"])) return true;
  return (input.background === true || input.workspaceBackground === true) &&
    !isDispatchedOrScheduledSession(input) && role !== "resident";
}

export function wasGuardedModeDowngraded(input: GuardSession): boolean {
  const guard = readNativeModeGuardRecord(input.metadata);
  if (!guard?.toModeId) return false;
  const modeId = input.currentModeId?.trim();
  // A provider switch can change the spelling of unattended access before metadata catches up.
  if (modeId && modeId !== guard.toModeId &&
      !["full-access", "bypassPermissions", "full"].includes(modeId) &&
      !input.availableModes?.some((mode) => mode.id === modeId && mode.isUnattended)) return true;
  // An initial Codex Plan alias has not yet passed the late-label guard.
  const initialPlanAlias = guard.reason === "alias_normalized" &&
    guard.fromModeId === "plan" && guard.toModeId === "auto";
  return input.options?.plan_mode === true && !initialPlanAlias;
}

export function shouldGuardDispatch(input: GuardSession): boolean {
  return isDispatchedOrScheduledSession(input) &&
    !hasNativeModeGuardOptOut(input) &&
    !isNativeModeGuardExcludedHelper(input) &&
    !wasGuardedModeDowngraded(input);
}

export interface PermissionMcpIdentity {
  server?: string | null;
  tool?: string | null;
}

export function formatMcpIdentity(mcp: PermissionMcpIdentity | null | undefined): string {
  const server = typeof mcp?.server === "string" ? mcp.server.trim() : "";
  const tool = typeof mcp?.tool === "string" ? mcp.tool.trim() : "";
  if (server && tool) return `${server}/${tool}`;
  return tool || server;
}

export interface ParentAgentLink {
  readonly parentAgentId: string;
  readonly parentServerId: string | null;
}

export interface SameWorkspaceChildCandidate {
  readonly id: string;
  readonly workspaceId?: string | null;
  readonly parentAgentId?: string | null;
  readonly labels?: Readonly<Record<string, string>> | null;
}

function basenameOfPath(pathValue: string | null | undefined): string {
  if (!pathValue) return "";
  const cleaned = pathValue.replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1]?.trim() ?? "";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesKeyword(haystack: string, keyword: string): boolean {
  const normalized = keyword.trim();
  if (!normalized || !haystack) return false;
  if (/^[a-z0-9]+$/i.test(normalized)) {
    const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(normalized)}(?![a-z0-9])`, "i");
    return re.test(haystack);
  }
  return haystack.toLowerCase().includes(normalized.toLowerCase());
}

function matchesPathFragment(cwd: string, fragment: string): boolean {
  const normalizedCwd = cwd.replace(/\\/g, "/").toLowerCase();
  const normalizedFragment = fragment.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (!normalizedCwd || !normalizedFragment) return false;
  const idx = normalizedCwd.indexOf(normalizedFragment);
  if (idx < 0) return false;
  const after = normalizedCwd[idx + normalizedFragment.length];
  return after === undefined || after === "/";
}

export function extractParentAgentLink(agent: {
  readonly parentAgentId?: string | null;
  readonly labels?: Readonly<Record<string, string>> | null;
}): ParentAgentLink | null {
  const fromLabel = agent.labels?.[PARENT_AGENT_ID_LABEL_KEY];
  const parentAgentId =
    (typeof fromLabel === "string" && fromLabel.trim()) ||
    (typeof agent.parentAgentId === "string" && agent.parentAgentId.trim()) ||
    "";
  if (!parentAgentId) return null;
  const rawServer = agent.labels?.[PARENT_SERVER_ID_LABEL_KEY];
  const parentServerId =
    typeof rawServer === "string" && rawServer.trim() ? rawServer.trim() : null;
  return { parentAgentId, parentServerId };
}

export async function resolveSameWorkspaceChild(params: {
  readonly agent: SameWorkspaceChildCandidate;
  readonly hostServerId: string | null | (() => Promise<string | null>);
  readonly lookupParentWorkspaceId: (parentAgentId: string) => Promise<string | null>;
}): Promise<boolean> {
  const { agent, lookupParentWorkspaceId } = params;
  const workspaceId =
    typeof agent.workspaceId === "string" && agent.workspaceId.trim()
      ? agent.workspaceId.trim()
      : null;
  if (!workspaceId) return false;
  const parentLink = extractParentAgentLink(agent);
  if (!parentLink || parentLink.parentAgentId === agent.id) return false;

  if (parentLink.parentServerId) {
    const resolvedHostServerId =
      typeof params.hostServerId === "function"
        ? await params.hostServerId().catch(() => null)
        : params.hostServerId;
    if (!resolvedHostServerId || parentLink.parentServerId !== resolvedHostServerId) {
      return false;
    }
  }

  const parentWorkspaceId = await lookupParentWorkspaceId(parentLink.parentAgentId).catch(() => null);
  return Boolean(parentWorkspaceId && parentWorkspaceId === workspaceId);
}

export function findMatchingBotRule(input: {
  cwd?: string | null;
  agentTitle?: string | null;
  bot?: BotIdentity | null;
  rules?: readonly BotMatchRule[];
}): BotMatchRule | null {
  const rules = input.rules;
  if (!rules || rules.length === 0) return null;

  const cwd = (input.cwd ?? "").trim();
  const agentTitle = (input.agentTitle ?? "").trim();
  const repoToken = basenameOfPath(cwd).toLowerCase();

  for (const rule of rules) {
    if (rule.matchPrimaryBot && input.bot?.isPrimary) {
      return rule;
    }
    if (repoToken && rule.repoNames.some((name) => name.trim().toLowerCase() === repoToken)) {
      return rule;
    }
    if (cwd && rule.pathFragments.some((frag) => matchesPathFragment(cwd, frag))) {
      return rule;
    }
    if (agentTitle && rule.keywords.some((kw) => matchesKeyword(agentTitle, kw))) {
      return rule;
    }
  }
  return null;
}
