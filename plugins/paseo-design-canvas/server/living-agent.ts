import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { LivingRequestedModel } from "../shared/design";
import {
  ALLOWED_LIVING_SMART_ROUTER_MODELS,
  type DesignCanvasConfig,
  isDisallowedLivingModelTarget,
  LIGHTWEIGHT_LIVING_MODEL_RE,
} from "../shared/settings";
import type { ResolvedLivingModel } from "./living-impact";
import { type PaseoApi, probeWorkspaceState } from "./workspace";

export const LIVING_REFRESH_LABEL = "design-canvas/living-refresh";
export const LIVING_RECAPTURE_LABEL = "design-canvas/living-recapture";

const SMART_ROUTER_PROVIDER = "smart-router";
const SMART_ROUTER_ROUTE_METADATA_KEY = "smart-router.route";
const SMART_ROUTER_RECOVERY_SWITCHES_KEY = "smart-router.recoverySwitches";
const SMART_ROUTER_DIRECT_REROUTE_KEY = "smart-router.directReroute";
const OPEN_CAPABILITY_TTL_MS = 5 * 60_000;

export interface LivingAgentSnapshot {
  id?: string;
  workspaceId?: string | null;
  provider?: string | null;
  model?: string | null;
  status?: string | null;
  background?: boolean;
  archivedAt?: string | null;
  labels?: Readonly<Record<string, string>> | null;
  metadata?: Readonly<Record<string, unknown>> | null;
  capabilities?: {
    tools?: boolean;
    disabledTools?: readonly string[];
  } | null;
  pendingPermissions?: readonly unknown[] | null;
  attentionReason?: string | null;
  activeTurn?: unknown;
  nextTurnPending?: boolean;
}

export type AgentDispatchProbeOutcome = "accepted" | "not_accepted" | "unknown";

export interface AgentDispatchProbeResult {
  outcome: AgentDispatchProbeOutcome;
  /** Convenience flag strictly true only when `outcome === "accepted"`. */
  accepted: boolean;
  agent: LivingAgentSnapshot | null;
  /** True when the agent is confirmed gone, closed, or archived on the host. */
  terminal: boolean;
}

/**
 * Thrown when `send()` fails with an ambiguous transport/timeout outcome AND we cannot confirm
 * that the worker agent rejected the prompt and terminated. Callers MUST preserve reservations
 * and staging directories so retries probe/recover the same agent rather than spawning duplicates.
 */
export class LivingDispatchAmbiguousError extends Error {
  readonly agentId: string;
  readonly resolvedModel: string;
  readonly messageId: string;
  readonly originalCause: unknown;

  constructor(
    message: string,
    info: { agentId: string; resolvedModel: string; messageId: string; cause: unknown },
  ) {
    super(message);
    this.name = "LivingDispatchAmbiguousError";
    this.agentId = info.agentId;
    this.resolvedModel = info.resolvedModel;
    this.messageId = info.messageId;
    this.originalCause = info.cause;
  }
}

interface RecaptureOpenCapability {
  canCommit: boolean;
  reason: string | null;
  at: number;
}

const recaptureOpenCapabilities = new Map<string, RecaptureOpenCapability>();

export function recordRecaptureOpenCapability(
  agentId: string,
  info: { canCommit: boolean; reason: string | null },
): void {
  const now = Date.now();
  if (recaptureOpenCapabilities.size > 64) {
    for (const [key, entry] of recaptureOpenCapabilities.entries()) {
      if (now - entry.at > OPEN_CAPABILITY_TTL_MS) recaptureOpenCapabilities.delete(key);
    }
  }
  recaptureOpenCapabilities.set(agentId, { ...info, at: now });
}

export function getRecaptureOpenCapability(agentId: string): { canCommit: boolean; reason: string | null } | null {
  const entry = recaptureOpenCapabilities.get(agentId);
  if (!entry) return null;
  if (Date.now() - entry.at > OPEN_CAPABILITY_TTL_MS) {
    recaptureOpenCapabilities.delete(agentId);
    return null;
  }
  return { canCommit: entry.canCommit, reason: entry.reason };
}

export function clearRecaptureOpenCapability(agentId: string): void {
  recaptureOpenCapabilities.delete(agentId);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function splitRequestedProviderModel(value: string): { provider: string; model: string } | null {
  const trimmed = value.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash >= trimmed.length - 1) return null;
  return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) };
}

function isNotFoundError(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return /not found|unknown agent|does not exist|no such agent|404/.test(msg);
}

function inspectSwitchList(raw: unknown, label: string): { violation: string | null; latestTarget: { provider: string; model: string } | null } {
  if (!Array.isArray(raw)) return { violation: null, latestTarget: null };
  let latestTarget: { provider: string; model: string } | null = null;
  for (const sw of raw) {
    const rec = asRecord(sw);
    if (!rec) continue;
    const fromProvider = asNonEmptyString(rec.fromProvider);
    const fromModel = asNonEmptyString(rec.fromModel);
    if (fromProvider || fromModel) {
      const fromValue = fromProvider && fromModel ? `${fromProvider}/${fromModel}` : (fromModel ?? fromProvider ?? "");
      if (fromValue && isDisallowedLivingModelTarget({ provider: fromProvider, model: fromModel, value: fromValue })) {
        return {
          violation: `Living Design policy violation: worker ${label} involved disallowed model "${fromValue}".`,
          latestTarget: null,
        };
      }
    }
    const toProvider = asNonEmptyString(rec.toProvider ?? rec.provider);
    const toModel = asNonEmptyString(rec.toModel ?? rec.model);
    if (!toProvider || !toModel) {
      return {
        violation: `Living Design policy violation: worker ${label} is missing a concrete target provider/model.`,
        latestTarget: null,
      };
    }
    const toValue = `${toProvider}/${toModel}`;
    if (
      toProvider.toLowerCase() === SMART_ROUTER_PROVIDER ||
      isDisallowedLivingModelTarget({ provider: toProvider, model: toModel, value: toValue })
    ) {
      return {
        violation: `Living Design policy violation: worker switched mid-session to disallowed model "${toValue}".`,
        latestTarget: null,
      };
    }
    latestTarget = { provider: toProvider, model: toModel };
  }
  return { violation: null, latestTarget };
}

/**
 * Positive compliance check for any Living Design worker agent (HTML refresh or screenshot recapture).
 * Always inspects Smart Router provenance & switch history BEFORE any model check, requires a
 * concrete non-Opus provider/model by default, rejects unresolved virtual routes, enforces route
 * provenance and mid-session switch constraints, and blocks native model drift.
 */
export function disallowedLivingAgentReason(
  agent: LivingAgentSnapshot | null | undefined,
  options?: {
    requested?: Pick<ResolvedLivingModel, "provider" | "isRoute"> | LivingRequestedModel | null;
    workspaceId?: string;
    requireConcreteModel?: boolean;
  },
): string | null {
  if (!agent) return "Could not verify the Living Design worker session on this host.";
  if (options?.workspaceId && agent.workspaceId && agent.workspaceId !== options.workspaceId) {
    return `Living Design worker resolved into unexpected workspace "${agent.workspaceId}" instead of "${options.workspaceId}".`;
  }

  // Always inspect Smart Router provenance and switch records FIRST (even if agent.model is null).
  const meta = asRecord(agent.metadata);
  const routeProv = asRecord(meta?.[SMART_ROUTER_ROUTE_METADATA_KEY]);
  let latestRouteTarget: { provider: string; model: string } | null = null;
  if (routeProv) {
    const routeId = asNonEmptyString(routeProv.routeId)?.toLowerCase() ?? null;
    if (!routeId || !ALLOWED_LIVING_SMART_ROUTER_MODELS.has(routeId)) {
      return `Living Design policy violation: Smart Router provenance used disallowed route "${routeId ?? "unknown"}".`;
    }
    const provProvider = asNonEmptyString(routeProv.provider);
    const provModel = asNonEmptyString(routeProv.model);
    if (!provProvider || !provModel) {
      return "Living Design policy violation: Smart Router provenance is missing resolved provider/model.";
    }
    if (
      provProvider.toLowerCase() === SMART_ROUTER_PROVIDER ||
      isDisallowedLivingModelTarget({
        provider: provProvider,
        model: provModel,
        value: `${provProvider}/${provModel}`,
      })
    ) {
      return `Living Design policy violation: Smart Router provenance resolved to disallowed model "${provProvider}/${provModel}".`;
    }
    latestRouteTarget = { provider: provProvider, model: provModel };
    const switchCheck = inspectSwitchList(routeProv.switches, "route switch history");
    if (switchCheck.violation) return switchCheck.violation;
    if (switchCheck.latestTarget) latestRouteTarget = switchCheck.latestTarget;
  }

  const recoveryCheck = inspectSwitchList(meta?.[SMART_ROUTER_RECOVERY_SWITCHES_KEY], "recovery switch history");
  if (recoveryCheck.violation) return recoveryCheck.violation;

  const provider = asNonEmptyString(agent.provider);
  const model = asNonEmptyString(agent.model);
  const requireConcrete = options?.requireConcreteModel !== false || Boolean(options?.requested);

  if (!provider || !model) {
    if (requireConcrete || provider?.toLowerCase() === "claude" || provider?.toLowerCase() === SMART_ROUTER_PROVIDER) {
      return `Living Design policy violation: worker session did not report a concrete provider/model (got "${provider ?? "unknown"}/${model ?? "none"}").`;
    }
    return null;
  }

  if (provider.toLowerCase() === SMART_ROUTER_PROVIDER) {
    return `Living Design policy violation: virtual route "${provider}/${model}" did not resolve to a concrete non-Opus provider/model.`;
  }

  const fullValue = `${provider}/${model}`;
  if (isDisallowedLivingModelTarget({ provider, model, value: fullValue })) {
    return `Living Design policy violation: worker resolved to disallowed model "${fullValue}".`;
  }

  const requested = options?.requested;
  if (requested) {
    const parsedReq = splitRequestedProviderModel(requested.provider);
    if (!parsedReq) {
      return `Invalid Living Design model specification "${requested.provider}".`;
    }
    if (requested.isRoute) {
      const expectedRouteId = parsedReq.model.toLowerCase();
      if (!ALLOWED_LIVING_SMART_ROUTER_MODELS.has(expectedRouteId)) {
        return `Living Design policy violation: Smart Router route "${requested.provider}" is not allowed.`;
      }
      if (!routeProv) {
        return `Living Design policy violation: Smart Router route "${requested.provider}" did not record verifiable route provenance.`;
      }
      const actualRouteId = asNonEmptyString(routeProv.routeId)?.toLowerCase();
      if (actualRouteId !== expectedRouteId) {
        return `Living Design policy violation: requested route "${expectedRouteId}" resolved under "${actualRouteId ?? "unknown"}".`;
      }
      const initialProvProvider = asNonEmptyString(routeProv.provider);
      const initialProvModel = asNonEmptyString(routeProv.model);
      const matchesInitial =
        Boolean(initialProvProvider && initialProvModel) &&
        initialProvProvider!.toLowerCase() === provider.toLowerCase() &&
        initialProvModel!.toLowerCase() === model.toLowerCase();
      const matchesLatestSwitch =
        Boolean(latestRouteTarget) &&
        latestRouteTarget!.provider.toLowerCase() === provider.toLowerCase() &&
        latestRouteTarget!.model.toLowerCase() === model.toLowerCase();
      const matchesRecovery =
        Boolean(recoveryCheck.latestTarget) &&
        recoveryCheck.latestTarget!.provider.toLowerCase() === provider.toLowerCase() &&
        recoveryCheck.latestTarget!.model.toLowerCase() === model.toLowerCase();
      if (!matchesInitial && !matchesLatestSwitch && !matchesRecovery) {
        const expectedDesc = latestRouteTarget
          ? `${latestRouteTarget.provider}/${latestRouteTarget.model}`
          : `${initialProvProvider ?? "unknown"}/${initialProvModel ?? "none"}`;
        return `Living Design policy violation: worker "${fullValue}" does not match Smart Router winner "${expectedDesc}".`;
      }
    } else {
      if (model.toLowerCase() !== parsedReq.model.toLowerCase()) {
        return `Living Design policy violation: requested native model "${requested.provider}" drifted to "${fullValue}".`;
      }
      if (!LIGHTWEIGHT_LIVING_MODEL_RE.test(model)) {
        return `Living Design policy violation: native worker model "${fullValue}" is not a compliant lightweight model.`;
      }
    }
  }

  return null;
}

export function isAgentPendingPermission(agent: LivingAgentSnapshot | null | undefined): boolean {
  if (!agent) return false;
  if (agent.attentionReason === "permission") return true;
  return Array.isArray(agent.pendingPermissions) && agent.pendingPermissions.length > 0;
}

export function isAgentTurnActiveOrQueued(agent: LivingAgentSnapshot | null | undefined): boolean {
  if (!agent) return false;
  if (agent.archivedAt) return false;
  if (agent.status === "running" || agent.status === "initializing") return true;
  if (Boolean(agent.activeTurn) || Boolean(agent.nextTurnPending)) return true;
  return isAgentPendingPermission(agent);
}

export function isAgentTerminal(agent: LivingAgentSnapshot | null | undefined): boolean {
  if (!agent) return false;
  if (agent.archivedAt) return true;
  return (
    agent.status === "closed" ||
    agent.status === "archived" ||
    agent.status === "failed" ||
    agent.status === "error" ||
    agent.status === "cancelled"
  );
}

/**
 * Inspects an agent after an ambiguous/timed-out `send()` to distinguish:
 * - `"accepted"`: daemon confirmed turn active/queued or message recorded in timeline
 * - `"not_accepted"`: agent is gone or clean timeline inspection confirmed message was not received
 * - `"unknown"`: transient lookup/timeline error or no timeline inspection on an idle agent
 */
export async function probeAgentMessageAccepted(
  paseo: PaseoApi,
  agentId: string,
  expectedSnippets?: string | readonly string[],
  options?: {
    /** The agent had work of its own before, so being busy says nothing about this message. */
    busyWithOthers?: boolean;
  },
): Promise<AgentDispatchProbeResult> {
  const handle = paseo.agents.ref(agentId) as {
    refresh?: () => Promise<{ agent?: LivingAgentSnapshot } | null>;
    timeline?: {
      refetch?: (opts: { direction: "tail"; limit: number }) => Promise<{ entries?: unknown[]; rows?: unknown[] } | null>;
    };
  };

  let refreshed: LivingAgentSnapshot | null = null;
  try {
    refreshed = (await handle.refresh?.())?.agent ?? null;
  } catch (err) {
    if (isNotFoundError(err)) {
      return { outcome: "not_accepted", accepted: false, agent: null, terminal: true };
    }
    return { outcome: "unknown", accepted: false, agent: null, terminal: false };
  }

  if (!refreshed) {
    return { outcome: "not_accepted", accepted: false, agent: null, terminal: true };
  }

  const busy = isAgentTurnActiveOrQueued(refreshed);
  if (busy && !options?.busyWithOthers) {
    return { outcome: "accepted", accepted: true, agent: refreshed, terminal: false };
  }

  const terminal = isAgentTerminal(refreshed);
  const snippets = (Array.isArray(expectedSnippets) ? expectedSnippets : expectedSnippets ? [expectedSnippets] : [])
    .map((s) => s.trim())
    .filter(Boolean);

  if (typeof handle.timeline?.refetch === "function") {
    try {
      const timelineRes = await handle.timeline.refetch({ direction: "tail", limit: 5 });
      const rows = Array.isArray(timelineRes?.entries)
        ? timelineRes.entries
        : Array.isArray(timelineRes?.rows)
          ? timelineRes.rows
          : [];
      if (rows.length > 0) {
        if (snippets.length === 0) {
          return { outcome: "accepted", accepted: true, agent: refreshed, terminal };
        }
        const serialized = JSON.stringify(rows);
        if (snippets.some((snippet) => serialized.includes(snippet))) {
          return { outcome: "accepted", accepted: true, agent: refreshed, terminal };
        }
      }
      // A message waiting behind the running turn is not in the timeline yet.
      return { outcome: busy ? "unknown" : "not_accepted", accepted: false, agent: refreshed, terminal };
    } catch {
      return { outcome: "unknown", accepted: false, agent: refreshed, terminal };
    }
  }

  // Without timeline inspection, an idle non-terminal agent cannot be proven unaccepted.
  if (terminal) {
    return { outcome: "not_accepted", accepted: false, agent: refreshed, terminal: true };
  }
  return { outcome: "unknown", accepted: false, agent: refreshed, terminal: false };
}

/**
 * Attempts to archive `agentId` and returns true ONLY when archiving succeeded or a live lookup
 * confirms the agent is already gone, archived, or closed.
 */
export async function archiveAgentConfirmed(paseo: PaseoApi, agentId: string): Promise<boolean> {
  const ref = paseo.agents.ref(agentId) as {
    archive?: () => Promise<unknown>;
    refresh?: () => Promise<{ agent?: LivingAgentSnapshot } | null>;
  };
  try {
    if (typeof ref.archive === "function") {
      await ref.archive();
      return true;
    }
  } catch (err) {
    if (isNotFoundError(err)) return true;
  }
  try {
    const refreshed = (await ref.refresh?.())?.agent ?? null;
    return !refreshed || isAgentTerminal(refreshed);
  } catch (err) {
    return isNotFoundError(err);
  }
}

export interface SpawnVerifiedLivingAgentInput {
  paseo: PaseoApi;
  workspaceId: string;
  model: ResolvedLivingModel;
  idempotencyKey: string;
  title: string;
  labels: Record<string, string>;
  metadata?: Record<string, JsonValue>;
  autoArchive?: boolean;
  /** When true, aborts before sending if the host cannot expose `design_commit_recapture` to this session. */
  requireRecaptureCommitTool?: boolean;
  prompt: string;
  messageId: string;
  getConfig?: () => DesignCanvasConfig;
  onAgentVerified?: (info: { agentId: string; resolvedModel: string }) => Promise<void> | void;
}

export interface SpawnVerifiedLivingAgentResult {
  agentId: string;
  resolvedModel: string;
  acceptedAfterAmbiguousSend: boolean;
}

async function archiveQuietly(paseo: PaseoApi, agentId: string): Promise<void> {
  const ref = paseo.agents.ref(agentId) as { archive?: () => Promise<unknown> };
  await ref.archive?.().catch(() => {});
}

function recaptureCapabilityViolation(
  agentId: string,
  snapshot: LivingAgentSnapshot | null | undefined,
): string | null {
  const recorded = getRecaptureOpenCapability(agentId);
  if (recorded && !recorded.canCommit) {
    return (
      recorded.reason ??
      'Selected provider cannot expose required tool "design_commit_recapture" for standalone screenshot recapture.'
    );
  }
  if (snapshot?.capabilities?.tools === false) {
    return `Provider "${snapshot.provider ?? "unknown"}" does not support plugin tools required for screenshot recapture ("design_commit_recapture").`;
  }
  if (snapshot?.capabilities?.disabledTools?.includes("design_commit_recapture")) {
    return `Tool "design_commit_recapture" is disabled by provider policy on "${snapshot.provider ?? "unknown"}"; cannot run screenshot recapture.`;
  }
  return null;
}

/**
 * Shared zero-token pre-send guarded launcher for Living Design workers (both HTML refreshes and
 * standalone screenshot recapture sessions):
 * 1. Re-checks live settings and active (non-archiving) workspace state.
 * 2. Creates the background agent WITHOUT a prompt and with `smart-router.directReroute: false`.
 * 3. Positively verifies resolved concrete native provider/model, Smart Router provenance, and
 *    required tool capabilities before persisting via `onAgentVerified`.
 * 4. Re-verifies host agent state, model policy, settings, workspace, and tool capability
 *    IMMEDIATELY BEFORE `send()` so mid-bind mutations never emit a single disallowed token.
 * 5. On `send()` failure, distinguishes accepted / confirmed-unaccepted / unknown outcomes so
 *    ambiguous failures keep reservations intact instead of spawning duplicate workers.
 */
export async function spawnVerifiedLivingAgent(
  input: SpawnVerifiedLivingAgentInput,
): Promise<SpawnVerifiedLivingAgentResult> {
  if (input.getConfig && !input.getConfig().livingCatchupEnabled) {
    throw new Error("Living Design is disabled in Design Canvas settings.");
  }
  const wsState = await probeWorkspaceState(input.paseo, input.workspaceId);
  if (wsState === "archived") {
    throw new Error("This workspace is archived or being archived; cannot start a Living Design sync session.");
  }

  const created = await input.paseo.workspaces.ref(input.workspaceId).agents.create({
    idempotencyKey: input.idempotencyKey,
    title: input.title,
    background: true,
    ...(input.autoArchive ? { autoArchive: true } : {}),
    labels: input.labels,
    metadata: {
      ...(input.metadata ?? {}),
      [SMART_ROUTER_DIRECT_REROUTE_KEY]: false,
    },
    config: { provider: input.model.provider },
  });

  const handleWithCurrent = created as unknown as {
    id: string;
    current?: () => LivingAgentSnapshot | null;
  };
  const createdSnapshot = typeof handleWithCurrent.current === "function" ? handleWithCurrent.current() : null;
  const refreshed = (await input.paseo.agents.ref(created.id).refresh().catch(() => null))?.agent as
    | LivingAgentSnapshot
    | undefined;

  if (input.requireRecaptureCommitTool) {
    const capError = recaptureCapabilityViolation(created.id, refreshed ?? createdSnapshot);
    if (capError) {
      clearRecaptureOpenCapability(created.id);
      await archiveQuietly(input.paseo, created.id);
      throw new Error(capError);
    }
  }

  // Check created snapshot first in case it already reveals a disallowed target, then enforce full positive verification on refreshed state.
  if (createdSnapshot) {
    const snapProvider = asNonEmptyString(createdSnapshot.provider);
    const snapModel = asNonEmptyString(createdSnapshot.model);
    if (
      snapProvider &&
      snapModel &&
      snapProvider.toLowerCase() !== SMART_ROUTER_PROVIDER &&
      isDisallowedLivingModelTarget({ provider: snapProvider, model: snapModel, value: `${snapProvider}/${snapModel}` })
    ) {
      await archiveQuietly(input.paseo, created.id);
      throw new Error(
        `Living Design policy violation: spawned worker resolved to disallowed model "${snapProvider}/${snapModel}".`,
      );
    }
  }

  const violation = disallowedLivingAgentReason(refreshed, {
    requested: input.model,
    workspaceId: input.workspaceId,
    requireConcreteModel: true,
  });
  if (violation) {
    await archiveQuietly(input.paseo, created.id);
    throw new Error(violation);
  }

  const resolvedModel = `${refreshed!.provider}/${refreshed!.model}`;

  if (input.getConfig && !input.getConfig().livingCatchupEnabled) {
    await archiveQuietly(input.paseo, created.id);
    throw new Error("Living Design was disabled before the sync session started.");
  }

  await input.onAgentVerified?.({ agentId: created.id, resolvedModel });

  // Re-verify live host state IMMEDIATELY BEFORE send() so mutations during onAgentVerified cannot slip through.
  if (input.getConfig && !input.getConfig().livingCatchupEnabled) {
    await archiveQuietly(input.paseo, created.id);
    throw new Error("Living Design was disabled before the sync prompt was sent.");
  }
  const wsBeforeSend = await probeWorkspaceState(input.paseo, input.workspaceId);
  if (wsBeforeSend === "archived") {
    await archiveQuietly(input.paseo, created.id);
    throw new Error("This workspace is archived or being archived; aborted before sending Living Design prompt.");
  }
  const preSendRefreshed = (await input.paseo.agents.ref(created.id).refresh().catch(() => null))?.agent as
    | LivingAgentSnapshot
    | undefined;
  if (input.requireRecaptureCommitTool) {
    const capBeforeSend = recaptureCapabilityViolation(created.id, preSendRefreshed);
    if (capBeforeSend) {
      clearRecaptureOpenCapability(created.id);
      await archiveQuietly(input.paseo, created.id);
      throw new Error(capBeforeSend);
    }
  }
  const preSendViolation = disallowedLivingAgentReason(preSendRefreshed, {
    requested: input.model,
    workspaceId: input.workspaceId,
    requireConcreteModel: true,
  });
  if (preSendViolation) {
    await archiveQuietly(input.paseo, created.id);
    throw new Error(preSendViolation);
  }
  const finalResolvedModel = `${preSendRefreshed!.provider}/${preSendRefreshed!.model}`;

  const agentRef = input.paseo.agents.ref(created.id) as {
    send?: (text: string, options?: { messageId?: string; activeTurnBehavior?: "queue" | "steer" | "interrupt" }) => Promise<unknown>;
  };
  if (typeof agentRef.send !== "function") {
    await archiveQuietly(input.paseo, created.id);
    throw new Error("Paseo host API does not support sending prompts to the Living Design worker.");
  }

  try {
    await agentRef.send(input.prompt, { messageId: input.messageId });
    return { agentId: created.id, resolvedModel: finalResolvedModel, acceptedAfterAmbiguousSend: false };
  } catch (sendError) {
    const probe = await probeAgentMessageAccepted(input.paseo, created.id, [input.messageId, input.idempotencyKey]).catch(
      (): AgentDispatchProbeResult => ({
        outcome: "unknown",
        accepted: false,
        agent: null,
        terminal: false,
      }),
    );
    if (probe.outcome === "accepted") {
      return { agentId: created.id, resolvedModel: finalResolvedModel, acceptedAfterAmbiguousSend: true };
    }
    if (probe.outcome === "not_accepted") {
      const confirmedDead = probe.terminal || (await archiveAgentConfirmed(input.paseo, created.id));
      if (confirmedDead) {
        throw sendError;
      }
    }
    const baseMsg = sendError instanceof Error ? sendError.message : String(sendError);
    throw new LivingDispatchAmbiguousError(
      `Living Design sync dispatch could not be confirmed (${baseMsg}). Keeping the pending session reservation to prevent duplicate workers.`,
      {
        agentId: created.id,
        resolvedModel: finalResolvedModel,
        messageId: input.messageId,
        cause: sendError,
      },
    );
  }
}
