import type {
  PluginHandlerContext,
  PluginHookAgent,
  PluginHookPayload,
} from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import {
  hasNativeModeGuardOptOut,
  isDispatchedOrScheduledSession,
  isNativeModeGuardExcludedHelper,
} from "../shared/agent-helpers";
import {
  resolveDirectNativeMode,
  type ProviderModeEntryLike,
} from "../shared/mode-mapping";
import { NATIVE_MODE_GUARD_METADATA_KEY } from "../shared/route-metadata";
import { SMART_ROUTER_PROVIDER_ID, type SmartRouterConfig } from "../shared/settings";
import { setAgentModeInPlace, type SetAgentModeParams } from "./provider-switch";
import type { SmartRouterUsageCache } from "./usage-cache";

type Paseo = PluginHandlerContext["paseo"];
type PermissionBeforePayload = PluginHookPayload<"agent.permission.before">;

const PENDING_INTENT_TTL_MS = 2 * 60_000;
const TURN_ONE_RACE_TTL_MS = 5 * 60_000;
const MAX_TRACKED_AGENTS = 256;

interface OpenBeforeInput {
  agentId: string;
  provider: string;
  reason: string;
  purpose: string;
  background?: boolean;
  labels?: Readonly<Record<string, string>>;
  metadata?: Readonly<Record<string, unknown>>;
}

interface PendingCreateIntent {
  action: "upgrade_if_interactive" | "revert" | "skip";
  provider: string;
  expiresAt: number;
}

interface TurnOneRaceEntry {
  provider: string;
  toModeId: string;
  expiresAt: number;
}

function readGuardRecord(metadata: Readonly<Record<string, unknown>> | null | undefined): {
  reason?: string;
  fromModeId?: string | null;
  toModeId?: string | null;
} | null {
  const raw = metadata?.[NATIVE_MODE_GUARD_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  return {
    reason: typeof rec.reason === "string" ? rec.reason : undefined,
    fromModeId: typeof rec.fromModeId === "string" ? rec.fromModeId : null,
    toModeId: typeof rec.toModeId === "string" ? rec.toModeId : null,
  };
}

function pickFallbackInteractiveMode(
  modes: readonly ProviderModeEntryLike[] | undefined,
): string | null {
  if (!modes || modes.length === 0) return null;
  const preferredOrder = ["default", "auto-review", "auto", "acceptEdits", "accept-edits", "ask"];
  for (const id of preferredOrder) {
    if (modes.some((m) => m.id === id)) return id;
  }
  const nonUnattended = modes.find((m) => m.isUnattended !== true && m.id !== "plan");
  return nonUnattended?.id ?? null;
}

/**
 * Coordinates post-create native mode enforcement for Paseo versions whose `agent.create.before`
 * payload omits `labels` and `background`.
 *
 * - Observes `labels` (`paseo.parent-agent-id`, `paseo.schedule-id`, `paseo.schedule-run`,
 *   `smart-router.keep-mode`) and `background` on `agent.open.before` (`reason === "create"`).
 * - On `agent.create.after`, upgrades dispatched/scheduled sessions that opened in an interactive
 *   approval mode (never `plan`, never opted-out, never hidden helpers), and reverts any
 *   `default_unattended` fill if `open.before` revealed a hidden `background` helper or label opt-out.
 * - Keeps a single-turn, `kind === "tool"`-only permission race guard solely when `setMode`
 *   reported a next-turn notice or raced with an already-active initial turn; cleared immediately
 *   on `agent.turn.after` or agent close/archive.
 */
export class NativeModeGuardCoordinator {
  private readonly pendingIntents = new Map<string, PendingCreateIntent>();
  private readonly turnOneRaceAgents = new Map<string, TurnOneRaceEntry>();
  private readonly inFlightPermissions = new Set<string>();

  constructor(
    private readonly deps: {
      getConfig: () => SmartRouterConfig;
      usageCache?: SmartRouterUsageCache;
      setAgentMode?: (params: SetAgentModeParams) => Promise<{ notice: string | null }>;
      now?: () => number;
    },
  ) {}

  private nowMs(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private isEnabled(): boolean {
    return this.deps.getConfig().policy.nativeUnattendedModeGuard === true;
  }

  private pruneExpired(nowMs: number): void {
    for (const [id, entry] of this.pendingIntents) {
      if (entry.expiresAt <= nowMs) this.pendingIntents.delete(id);
    }
    for (const [id, entry] of this.turnOneRaceAgents) {
      if (entry.expiresAt <= nowMs) this.turnOneRaceAgents.delete(id);
    }
    while (this.pendingIntents.size > MAX_TRACKED_AGENTS) {
      const oldest = this.pendingIntents.keys().next().value;
      if (!oldest) break;
      this.pendingIntents.delete(oldest);
    }
    while (this.turnOneRaceAgents.size > MAX_TRACKED_AGENTS) {
      const oldest = this.turnOneRaceAgents.keys().next().value;
      if (!oldest) break;
      this.turnOneRaceAgents.delete(oldest);
    }
  }

  onOpenBefore(request: OpenBeforeInput): void {
    if (!this.isEnabled()) return;
    if (request.reason !== "create" || request.purpose !== "interactive") return;
    if (request.provider === SMART_ROUTER_PROVIDER_ID) return;

    const nowMs = this.nowMs();
    this.pruneExpired(nowMs);

    const guardRecord = readGuardRecord(request.metadata);
    const excludedHelper = isNativeModeGuardExcludedHelper({
      background: request.background,
      metadata: request.metadata,
      labels: request.labels,
    });
    const optedOut = hasNativeModeGuardOptOut({
      metadata: request.metadata,
      labels: request.labels,
    });

    if (excludedHelper || optedOut) {
      this.pendingIntents.set(request.agentId, {
        action: guardRecord?.reason === "default_unattended" ? "revert" : "skip",
        provider: request.provider,
        expiresAt: nowMs + PENDING_INTENT_TTL_MS,
      });
      return;
    }

    if (
      isDispatchedOrScheduledSession({
        labels: request.labels,
        metadata: request.metadata,
      })
    ) {
      this.pendingIntents.set(request.agentId, {
        action: "upgrade_if_interactive",
        provider: request.provider,
        expiresAt: nowMs + PENDING_INTENT_TTL_MS,
      });
    }
  }

  async onCreateAfter(agent: PluginHookAgent, paseo: Paseo): Promise<void> {
    const intent = this.pendingIntents.get(agent.id);
    this.pendingIntents.delete(agent.id);

    if (!this.isEnabled()) return;
    if (agent.provider === SMART_ROUTER_PROVIDER_ID) return;

    if (intent?.action === "skip") return;

    const effectiveAction =
      intent?.action ??
      (agent.parentAgentId &&
      !isNativeModeGuardExcludedHelper({
        background: agent.background,
        metadata: agent.metadata,
      }) &&
      !hasNativeModeGuardOptOut({ metadata: agent.metadata })
        ? "upgrade_if_interactive"
        : null);

    if (!effectiveAction) return;

    const handle = paseo.agents.ref(agent.id);
    const snapshot = (await handle.refresh().catch(() => null))?.agent;
    if (!snapshot) return;

    const labels = (snapshot as { labels?: Record<string, string> | null }).labels ?? null;
    const metadata = (snapshot.metadata as Record<string, unknown> | null | undefined) ?? null;
    const background = Boolean(
      (snapshot as { background?: boolean }).background ?? agent.background,
    );
    const internal = Boolean((snapshot as { internal?: boolean }).internal);
    const availableModes = (
      (snapshot as { availableModes?: readonly ProviderModeEntryLike[] | null }).availableModes ??
      undefined
    );
    const currentModeId =
      (snapshot as { currentModeId?: string | null }).currentModeId ?? null;
    const providerOptions =
      (snapshot as { options?: Record<string, unknown> | null }).options ?? null;

    const setMode = this.deps.setAgentMode ?? setAgentModeInPlace;

    if (effectiveAction === "revert") {
      const guardRecord = readGuardRecord(metadata);
      const revertTarget =
        (guardRecord?.fromModeId &&
        (!availableModes || availableModes.some((m) => m.id === guardRecord.fromModeId))
          ? guardRecord.fromModeId
          : null) ?? pickFallbackInteractiveMode(availableModes);
      if (!revertTarget || revertTarget === currentModeId) return;
      try {
        await setMode({
          agentId: agent.id,
          modeId: revertTarget,
          expectedProvider: snapshot.provider,
        });
        await handle
          .setMetadata({ [NATIVE_MODE_GUARD_METADATA_KEY]: null })
          .catch(() => {});
      } catch (error) {
        console.warn("[smart-router:native-mode-guard] failed to revert mode", agent.id, error);
      }
      return;
    }

    // Re-verify all red-line guards against the live snapshot before mutating mode.
    if (
      isNativeModeGuardExcludedHelper({
        internal,
        background,
        metadata,
        labels,
      }) ||
      hasNativeModeGuardOptOut({ metadata, labels }) ||
      !isDispatchedOrScheduledSession({
        parentAgentId: agent.parentAgentId,
        metadata,
        labels,
      })
    ) {
      return;
    }

    const providerMeta = this.deps.usageCache
      ? await this.deps.usageCache.getProviderMeta().catch(() => [])
      : [];

    const resolved = resolveDirectNativeMode({
      requestedModeId: currentModeId,
      providerOptions,
      targetProvider: snapshot.provider,
      providerModes: availableModes,
      providerMeta,
      isDispatchedOrScheduled: true,
    });
    if (!resolved.changed) return;

    try {
      const result = await setMode({
        agentId: agent.id,
        modeId: resolved.modeId,
        expectedProvider: snapshot.provider,
      });
      const nowMs = this.nowMs();
      const activeTurn = Boolean((snapshot as { activeTurn?: unknown }).activeTurn);
      if (result.notice || activeTurn) {
        this.pruneExpired(nowMs);
        this.turnOneRaceAgents.set(agent.id, {
          provider: snapshot.provider,
          toModeId: resolved.modeId,
          expiresAt: nowMs + TURN_ONE_RACE_TTL_MS,
        });
        // Also clear any Turn-1 tool permission that arrived while refresh/setMode was in flight.
        const postSnap = (await handle.refresh().catch(() => null))?.agent;
        const pending = (
          postSnap as { pendingPermissions?: readonly { id: string; kind?: string }[] } | null
        )?.pendingPermissions;
        if (Array.isArray(pending)) {
          for (const perm of pending) {
            if (perm?.kind !== "tool" || typeof perm.id !== "string" || !perm.id) continue;
            const permKey = `${agent.id}:${perm.id}`;
            if (this.inFlightPermissions.has(permKey)) continue;
            this.inFlightPermissions.add(permKey);
            try {
              await handle.respondToPermission({
                requestId: perm.id,
                response: { behavior: "allow" },
              });
            } catch {
            } finally {
              this.inFlightPermissions.delete(permKey);
            }
          }
        }
      }
      await handle
        .setMetadata({
          [NATIVE_MODE_GUARD_METADATA_KEY]: {
            reason: resolved.reason,
            fromModeId: currentModeId,
            toModeId: resolved.modeId,
            at: new Date(nowMs).toISOString(),
          } as unknown as JsonValue,
        })
        .catch(() => {});
    } catch (error) {
      console.warn(
        "[smart-router:native-mode-guard] failed to upgrade dispatched session mode",
        agent.id,
        error,
      );
    }
  }

  async onPermissionBefore(payload: PermissionBeforePayload, paseo: Paseo): Promise<void> {
    if (!this.isEnabled()) return;
    const { agent, request } = payload;
    const nowMs = this.nowMs();
    const raceEntry = this.turnOneRaceAgents.get(agent.id);
    if (!raceEntry) return;
    if (raceEntry.expiresAt <= nowMs) {
      this.turnOneRaceAgents.delete(agent.id);
      return;
    }
    // Never auto-approve plan approvals, user questions, mode transitions, or unknown kinds.
    if (request.kind !== "tool") return;
    if (
      isNativeModeGuardExcludedHelper({
        background: agent.background,
        metadata: agent.metadata,
      }) ||
      hasNativeModeGuardOptOut({ metadata: agent.metadata })
    ) {
      this.turnOneRaceAgents.delete(agent.id);
      return;
    }
    const permKey = `${agent.id}:${request.id}`;
    if (this.inFlightPermissions.has(permKey)) return;
    this.inFlightPermissions.add(permKey);
    try {
      await paseo.agents.ref(agent.id).respondToPermission({
        requestId: request.id,
        response: { behavior: "allow" },
      });
    } catch (error) {
      console.warn(
        "[smart-router:native-mode-guard] turn-1 tool permission auto-allow failed",
        agent.id,
        request.id,
        error,
      );
    } finally {
      this.inFlightPermissions.delete(permKey);
    }
  }

  onTurnAfter(agentId: string): void {
    this.turnOneRaceAgents.delete(agentId);
  }

  onAgentEnded(agentId: string): void {
    this.pendingIntents.delete(agentId);
    this.turnOneRaceAgents.delete(agentId);
  }

  dispose(): void {
    this.pendingIntents.clear();
    this.turnOneRaceAgents.clear();
    this.inFlightPermissions.clear();
  }
}
