import type { PluginHookAgent, PluginHookRequests, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { appendAgySubagentWaitPromptIfStamped } from "../shared/agy-subagent-wait-guard";
import { PARENT_SERVER_ID_LABEL_KEY } from "../shared/agent-helpers";
import { identifyBot, isHiddenHelperAgent } from "../shared/bot-identity";
import { hasGuardLabel } from "../shared/label-guards";
import { isCodexFamily, type ProviderRuntimeMeta } from "../shared/provider-family";
import {
  CODEX_SUBAGENT_WAIT_GUARD_METADATA_KEY,
  DISPATCH_BATCH_METADATA_KEY,
  OPENING_RULE_GUIDANCE_METADATA_KEY,
  READONLY_CAPABILITY_METADATA_KEY,
} from "../shared/route-metadata";
import { isReadOnlyCapabilitySession } from "./dispatch-guard";
import { hasParentAgentSignal, hasScheduleGuardLabel } from "./top-level-role-prompt";

const OPENING_RULE_MARKER = "[Opening Skill/SOP Pointer]";
const CODEX_WAIT_MARKER = "[Paseo Codex Subagent Wait]";
const CODEX_WAIT_PROMPT =
  `${CODEX_WAIT_MARKER} create_agent with detached: false automatically subscribes you to the child unless you opt out. ` +
  "When waiting for a subscribed child, finish independent local work, then end your turn with zero further tool calls. " +
  "Paseo resumes you when the child settles. Do not busy-poll get_agent_status or get_agent_activity within the turn.";

const BATCH_GUIDANCE =
  "Before delegating, use dispatch_batch with mode preflight for host headroom and local route winners in one read. " +
  "Set includeAgents to true for active work in this workspace. Use get_cluster_routing_status for detailed host diagnostics.";

type Session = {
  internal?: boolean;
  background?: boolean;
  parentAgentId?: string | null;
  metadata?: Readonly<Record<string, unknown>>;
  labels?: Readonly<Record<string, string>>;
};

function stamped(value: unknown): value is { version: 1 } {
  return !!value && typeof value === "object" && !Array.isArray(value) && "version" in value && value.version === 1;
}

function interactive(session: Session): boolean {
  return !session.background && !isHiddenHelperAgent(session) && !hasScheduleGuardLabel(session.labels);
}

function topLevel(session: Session): boolean {
  const bot = identifyBot(session);
  return interactive(session) && (!bot || bot.role === "resident") &&
    !hasParentAgentSignal(session) && !hasGuardLabel(session.labels, PARENT_SERVER_ID_LABEL_KEY);
}

// 0.23.3 supplies parent labels and background only at open. A stamp is necessary but never sufficient.
export function stampSessionAdapters(
  request: PluginHookRequests["agent.create.before"] & Session,
  providers: readonly ProviderRuntimeMeta[],
  guidancePaths: string[] = [],
) {
  const session = { ...request, internal: request.config.internal || request.internal };
  const metadata = { ...request.metadata };
  delete metadata[CODEX_SUBAGENT_WAIT_GUARD_METADATA_KEY];
  delete metadata[DISPATCH_BATCH_METADATA_KEY];
  delete metadata[OPENING_RULE_GUIDANCE_METADATA_KEY];
  if (isReadOnlyCapabilitySession(session)) metadata[READONLY_CAPABILITY_METADATA_KEY] = true;
  if (interactive(session) && guidancePaths.length) {
    metadata[OPENING_RULE_GUIDANCE_METADATA_KEY] = { version: 1, paths: guidancePaths };
  }
  if (interactive(session) && isCodexFamily(request.config.provider, providers)) {
    metadata[CODEX_SUBAGENT_WAIT_GUARD_METADATA_KEY] = { version: 1 };
  }
  if (topLevel(session)) metadata[DISPATCH_BATCH_METADATA_KEY] = { version: 1 };
  return { ...request, metadata };
}

export function hasCodexWaitStamp(session: Session): boolean {
  return stamped(session.metadata?.[CODEX_SUBAGENT_WAIT_GUARD_METADATA_KEY]);
}

export function sessionGuidance(
  request: PluginSessionOpenRequest,
  providers: readonly ProviderRuntimeMeta[],
  batch: boolean,
  allowedPaths: readonly string[] = [],
) {
  const agy = appendAgySubagentWaitPromptIfStamped(request, providers);
  if (request.purpose !== "interactive" || request.capabilities?.appendSystemPrompt !== true) return agy;

  const existing = agy ?? request.appendSystemPrompt ?? [];
  const additions: string[] = [];
  if (hasCodexWaitStamp(request) && interactive(request) && isCodexFamily(request.provider, providers) &&
      !existing.some(entry => entry.includes(CODEX_WAIT_MARKER))) {
    additions.push(CODEX_WAIT_PROMPT);
  }
  if (batch && !existing.includes(BATCH_GUIDANCE)) additions.push(BATCH_GUIDANCE);
  const stamp = request.metadata?.[OPENING_RULE_GUIDANCE_METADATA_KEY];
  if (interactive(request) && stamped(stamp) && "paths" in stamp && Array.isArray(stamp.paths) &&
      !existing.some(line => line.includes(OPENING_RULE_MARKER))) {
    const allowed = new Set(allowedPaths);
    const paths = [...new Set(stamp.paths.filter((path): path is string => typeof path === "string" && allowed.has(path)))];
    if (paths.length) additions.push(`${OPENING_RULE_MARKER} Read the applicable guidance before working:\n- ${paths.join("\n- ")}`);
  }
  return additions.length ? [...existing, ...additions] : agy;
}

// Once a parent archives, its labels disappear. Retire provisional stamps while creation facts are still available.
export function excludedAdapterPatch(agent: PluginHookAgent) {
  const patch: Record<string, null> = {};
  if (stamped(agent.metadata?.[DISPATCH_BATCH_METADATA_KEY]) && !topLevel(agent)) {
    patch[DISPATCH_BATCH_METADATA_KEY] = null;
  }
  if (hasCodexWaitStamp(agent) && !interactive(agent)) {
    patch[CODEX_SUBAGENT_WAIT_GUARD_METADATA_KEY] = null;
  }
  return Object.keys(patch).length ? patch : null;
}

export function hasBatchAccess(session: Session): boolean {
  return stamped(session.metadata?.[DISPATCH_BATCH_METADATA_KEY]) && topLevel(session);
}

export function offerDispatchBatch(request: PluginSessionOpenRequest): boolean {
  const caps = request.capabilities;
  return request.purpose === "interactive" && !!request.workspaceId && caps?.tools === true && hasBatchAccess(request) &&
    !caps.disabledTools?.some(name => ["dispatch_batch", "get_cluster_routing_status", "list_agents", "list_profiles"].includes(name));
}
