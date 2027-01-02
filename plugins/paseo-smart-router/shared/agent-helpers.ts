import {
  PARENT_AGENT_ID_LABEL_KEY,
  type BotIdentity,
} from "./bot-identity";
import { hasGuardLabel, isEnabledFlag, keepsManualMode, labelToken } from "./label-guards";
import { READONLY_CAPABILITY_METADATA_KEY, readNativeModeGuardRecord } from "./route-metadata";
import type { BotMatchRule } from "./settings";

export const PARENT_SERVER_ID_LABEL_KEY = "paseo.parent-server-id";
export const SCHEDULE_ID_LABEL_KEY = "paseo.schedule-id";
export const SCHEDULE_RUN_LABEL_KEY = "paseo.schedule-run";

export const DISPATCH_LABEL_KEYS = [PARENT_AGENT_ID_LABEL_KEY, SCHEDULE_ID_LABEL_KEY, SCHEDULE_RUN_LABEL_KEY] as const;

const PA_BOT_ID_METADATA_KEY = "personal-assistants.bot-id";
const PA_MEMORY_EXTRACTOR_METADATA_KEY = "personal-assistants.memory-extractor";
const PA_EVENT_RUN_METADATA_KEY = "personal-assistants.event-run";
const PA_DELEGATED_BOT_ID_METADATA_KEY = "personal-assistants.delegated-bot-id";
const PA_DELEGATION_TASK_ID_METADATA_KEY = "personal-assistants.delegation-task-id";
const PA_UNVERIFIED_HUB_METADATA_KEY = "personal-assistants.unverified-hub-launch";

export { NATIVE_MODE_GUARD_OPT_OUT_LABEL_KEY, NATIVE_MODE_GUARD_OPT_OUT_METADATA_KEY } from "./label-guards";

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

// Approval decisions stay completely isolated from generic bot-identity and third-party
// bot markers: only Paseo native dispatch signals and Personal Assistants' existing markers apply.
export function isDispatchedOrScheduledSession(input: {
  parentAgentId?: string | null;
  metadata?: Readonly<Record<string, unknown>> | null;
  labels?: Readonly<Record<string, string>> | null;
}): boolean {
  if (hasNonEmptyString(input.parentAgentId)) return true;
  if (DISPATCH_LABEL_KEYS.some(key => hasNonEmptyString(input.labels?.[key]))) return true;
  const meta = input.metadata;
  return Boolean(
    meta &&
      (hasNonEmptyString(meta[PA_DELEGATED_BOT_ID_METADATA_KEY]) ||
        hasNonEmptyString(meta[PA_DELEGATION_TASK_ID_METADATA_KEY])),
  );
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
  const meta = input.metadata;
  if (input.internal === true) return true;
  // Preserve conservative Boolean() checks for malformed PA extractor / event-run markers.
  if (Boolean(meta?.[PA_MEMORY_EXTRACTOR_METADATA_KEY])) return true;
  if (Boolean(meta?.[PA_EVENT_RUN_METADATA_KEY])) return true;
  if (hasGuardLabel(input.labels, "cheapskate.owner")) return true;
  const isPaResident =
    !Boolean(meta?.[PA_UNVERIFIED_HUB_METADATA_KEY]) &&
    hasNonEmptyString(meta?.[PA_BOT_ID_METADATA_KEY]);
  return (input.background === true || input.workspaceBackground === true) &&
    !isDispatchedOrScheduledSession(input) && !isPaResident;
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

export const WORKFLOW_ACCESS_LABEL_KEY = "workflow.access";
export const WORKFLOW_ROLE_LABEL_KEY = "workflow.role";
export const WORKFLOW_CLEANROOM_LABEL_KEY = "workflow.cleanroom";

type GuardLabels = Readonly<Record<string, unknown>> | null | undefined;

export function hasReviewRoleLabel(labels?: GuardLabels): boolean {
  return hasGuardLabel(labels, WORKFLOW_ROLE_LABEL_KEY,
    value => typeof value === "string" && /^(verifier|reviewer|judge)$/i.test(value.trim()));
}

// Both the launch guards and provider recovery must honor restrictions from either source.
export function isReadOnlyCapabilitySession(session?: { labels?: GuardLabels; metadata?: GuardLabels } | null): boolean {
  if (!session) return false;
  return [session.labels, session.metadata].some(fields =>
    hasGuardLabel(fields, WORKFLOW_ACCESS_LABEL_KEY,
      value => typeof value === "string" && /^(ro|read-only|readonly)$/i.test(value.trim())) ||
    hasReviewRoleLabel(fields) ||
    Object.entries(fields ?? {}).some(([name, value]) => {
      const key = labelToken(name);
      return (key === WORKFLOW_CLEANROOM_LABEL_KEY || key === READONLY_CAPABILITY_METADATA_KEY) &&
        isEnabledFlag(typeof value === "string" ? labelToken(value) : value);
    }),
  );
}

export function hasNativeModeGuardOptOut(input: GuardSession): boolean {
  return keepsManualMode(input) || isReadOnlyCapabilitySession(input);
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
