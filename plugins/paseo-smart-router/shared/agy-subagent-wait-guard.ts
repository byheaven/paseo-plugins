import { isHiddenHelperAgent } from "./bot-identity";
import { hasGuardLabel } from "./label-guards";
import { isAntigravityFamily, type ProviderRuntimeMeta } from "./provider-family";
import { readAgySubagentWaitGuardStamp } from "./route-metadata";

export const AGY_SUBAGENT_WAIT_GUARD_VERSION = 1;

export const AGY_SUBAGENT_WAIT_GUARD_MARKER = "[Paseo Subagent Wait Contract]";

export const AGY_SUBAGENT_WAIT_GUARD_PROMPT =
  `${AGY_SUBAGENT_WAIT_GUARD_MARKER} Do NOT call Antigravity's built-in schedule tool in Paseo sessions (neither for subagent waits nor for quota/timed waits): ` +
  "it holds the ACP turn open and blocks Paseo subagent callbacks and send_agent_prompt messages. " +
  "To wait for a subagent or peer agent reply, simply end your turn with no further tool calls; for timed wakeups, quota resets, or PR waits, use Paseo native create_heartbeat, subscribe_change_request, or Paseo schedules.";

export function isDispatchSchedule(request: {
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}): boolean {
  return Boolean(
    readAgySubagentWaitGuardStamp(request.metadata)?.dispatchSchedules &&
    hasGuardLabel(request.labels, "paseo.schedule-id", Boolean) &&
    hasGuardLabel(request.labels, "paseo.schedule-run", Boolean),
  );
}

export function shouldStampAgySubagentWaitGuard(input: {
  readonly settingsReady: boolean;
  readonly policyEnabled: boolean;
  readonly provider: string;
  readonly providerMeta?: readonly ProviderRuntimeMeta[] | null;
  readonly internal?: boolean;
  readonly background?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}): boolean {
  if (!input.settingsReady || !input.policyEnabled) return false;
  if (!isAntigravityFamily(input.provider, input.providerMeta)) return false;
  if (
    isHiddenHelperAgent({
      internal: input.internal,
      background: input.background,
      metadata: input.metadata,
    })
  ) {
    return false;
  }
  return true;
}

/**
 * Pure launch-contract helper for `agent.open.before`.
 * Reads ONLY the creation-time metadata stamp (never live host policy) so toggling or upgrading the
 * plugin never marks existing Antigravity sessions stale and triggers disruptive session reopens.
 */
export function appendAgySubagentWaitPromptIfStamped(
  request: {
    readonly provider: string;
    readonly purpose: string;
    readonly background?: boolean;
    readonly internal?: boolean;
    readonly metadata?: Readonly<Record<string, unknown>> | null;
    readonly labels?: Readonly<Record<string, string>> | null;
    readonly capabilities?: { readonly appendSystemPrompt?: boolean } | null;
    readonly appendSystemPrompt?: readonly string[];
  },
  providerMeta?: readonly ProviderRuntimeMeta[] | null,
): string[] | null {
  if (request.purpose !== "interactive") return null;
  if (!isAntigravityFamily(request.provider, providerMeta)) return null;
  if (
    isHiddenHelperAgent({
      background: request.background,
      internal: request.internal,
      metadata: request.metadata,
      labels: request.labels,
    })
  ) {
    return null;
  }
  if (request.capabilities?.appendSystemPrompt === false) return null;

  const stamp = readAgySubagentWaitGuardStamp(request.metadata);
  if (!stamp || stamp.version < AGY_SUBAGENT_WAIT_GUARD_VERSION) return null;

  const existing = Array.isArray(request.appendSystemPrompt) ? request.appendSystemPrompt : [];
  if (
    existing.some(
      (entry) => typeof entry === "string" && entry.includes(AGY_SUBAGENT_WAIT_GUARD_MARKER),
    )
  ) {
    return null;
  }
  if (!stamp.dispatchSchedules) return [...existing, AGY_SUBAGENT_WAIT_GUARD_PROMPT];
  if (isDispatchSchedule(request)) {
    return [...existing, AGY_SUBAGENT_WAIT_GUARD_MARKER +
      " Scheduled dispatcher: handle the routine and light follow-ups here. Hand repository changes and PR delivery to the project owner in a separate workspace before editing or subscribing. End this turn after handoff. If dispatch fails, report the blocker. Never use the built-in schedule tool."];
  }
  return [...existing, AGY_SUBAGENT_WAIT_GUARD_PROMPT +
    " Finish independent work and end this turn without polling. Reconcile queued events against current state before acting."];
}
