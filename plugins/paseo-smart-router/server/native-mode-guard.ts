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
import {
  NATIVE_MODE_GUARD_METADATA_KEY,
  readNativeModeGuardRecord,
} from "../shared/route-metadata";
import { SMART_ROUTER_PROVIDER_ID, type SmartRouterConfig } from "../shared/settings";
import {
  setAgentModeInPlace,
  type SetAgentModeParams,
  type SetAgentModeResult,
} from "./provider-switch";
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
  turnId: string;
  expiresAt: number;
}

interface AgentSnapshotLike {
  provider: string;
  cwd?: string | null;
  workspaceId?: string | null;
  labels?: Record<string, string> | null;
  metadata?: Record<string, unknown> | null;
  background?: boolean;
  internal?: boolean;
  availableModes?: readonly ProviderModeEntryLike[] | null;
  currentModeId?: string | null;
  options?: Record<string, unknown> | null;
  activeTurn?: { turnId?: string | null } | null;
  pendingPermissions?: readonly { id: string; kind?: string }[] | null;
}

function extractActiveTurnId(snapshot: AgentSnapshotLike | null | undefined): string | null {
  const id = snapshot?.activeTurn?.turnId;
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

function pickFallbackInteractiveMode(
  modes: readonly ProviderModeEntryLike[] | undefined,
): string | null {
  if (!modes || modes.length === 0) return null;
  const preferredOrder = ["auto-review", "auto", "default", "acceptEdits", "accept-edits", "ask"];
  for (const id of preferredOrder) {
    if (modes.some((m) => m.id === id)) return id;
  }
  const nonUnattended = modes.find((m) => m.isUnattended !== true && m.id !== "plan");
  return nonUnattended?.id ?? null;
}

async function isWorkspaceBackground(
  paseo: Paseo | null | undefined,
  workspaceId: string | null | undefined,
): Promise<boolean> {
  if (!workspaceId || typeof paseo?.workspaces?.ref !== "function") return false;
  try {
    const ws = await paseo.workspaces.ref(workspaceId).refresh();
    return Boolean((ws as { background?: boolean } | null)?.background === true);
  } catch {
    return false;
  }
}

async function lookupProviderDefaultModeId(
  providerId: string,
  paseo: Paseo,
  usageCache?: SmartRouterUsageCache,
): Promise<string | null> {
  if (usageCache) {
    const hostProviders = await usageCache.getHostProviders(paseo).catch(() => null);
    const fromCatalog = hostProviders?.catalog.find((c) => c.id === providerId)?.defaultModeId;
    if (typeof fromCatalog === "string" && fromCatalog.trim()) {
      return fromCatalog.trim();
    }
  }
  if (typeof paseo?.providers?.snapshot === "function") {
    const snap = (await paseo.providers.snapshot().catch(() => null)) as {
      entries?: Array<{ provider?: string; id?: string; defaultModeId?: string | null }>;
      providers?: Array<{ provider?: string; id?: string; defaultModeId?: string | null }>;
    } | null;
    const entries = snap?.entries ?? snap?.providers ?? [];
    const match = entries.find((e) => (e.provider ?? e.id) === providerId);
    if (typeof match?.defaultModeId === "string" && match.defaultModeId.trim()) {
      return match.defaultModeId.trim();
    }
  }
  return null;
}

/**
 * Coordinates post-create native mode enforcement for Paseo versions whose `agent.create.before`
 * payload omits `labels` and `background`.
 *
 * - Observes `labels` (`paseo.parent-agent-id`, `paseo.schedule-id`, `paseo.schedule-run`,
 *   `smart-router.keep-mode`) and `background` on `agent.open.before` (`reason === "create"`).
 * - On `agent.create.after`, upgrades dispatched/scheduled sessions that opened in an interactive
 *   approval mode (never `plan`, never opted-out, never hidden/background-workspace helpers, never
 *   undoing a user's deliberate downgrade on reopen), and reverts any `default_unattended` fill if
 *   `open.before` revealed an agent-level `background` helper or label opt-out using the provider's
 *   authoritative `defaultModeId`.
 * - Keeps a single-turn, `kind === "tool"`-only permission race guard anchored to the live Turn-1
 *   `turnId` and verified live `currentModeId`/`plan_mode` state whenever `setMode` raced with an
 *   active initial turn; cleared immediately on `agent.turn.after`, live mode downgrade, or agent
 *   close/archive.
 */
export class NativeModeGuardCoordinator {
  private readonly pendingIntents = new Map<string, PendingCreateIntent>();
  private readonly turnOneRaceAgents = new Map<string, TurnOneRaceEntry>();
  private readonly endedTurnIds = new Map<string, Set<string>>();
  private readonly inFlightPermissions = new Set<string>();

  constructor(
    private readonly deps: {
      getConfig: () => SmartRouterConfig;
      usageCache?: SmartRouterUsageCache;
      setAgentMode?: (params: SetAgentModeParams) => Promise<SetAgentModeResult>;
      now?: () => number;
    },
  ) {}

  private nowMs(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private isEnabled(): boolean {
    return this.deps.getConfig().policy.nativeUnattendedModeGuard === true;
  }

  private hasTurnEnded(agentId: string, turnId: string): boolean {
    return this.endedTurnIds.get(agentId)?.has(turnId) === true;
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
    while (this.endedTurnIds.size > MAX_TRACKED_AGENTS) {
      const oldest = this.endedTurnIds.keys().next().value;
      if (!oldest) break;
      this.endedTurnIds.delete(oldest);
    }
  }

  onOpenBefore(request: OpenBeforeInput): void {
    if (!this.isEnabled()) return;
    if (request.reason !== "create" || request.purpose !== "interactive") return;
    if (request.provider === SMART_ROUTER_PROVIDER_ID) return;

    const nowMs = this.nowMs();
    this.pruneExpired(nowMs);

    const guardRecord = readNativeModeGuardRecord(request.metadata);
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
        cwd: agent.cwd,
        metadata: agent.metadata,
      }) &&
      !hasNativeModeGuardOptOut({ metadata: agent.metadata })
        ? "upgrade_if_interactive"
        : null);

    if (!effectiveAction) return;

    const handle = paseo.agents.ref(agent.id);
    const snapshot = (await handle.refresh().catch(() => null))?.agent as
      | AgentSnapshotLike
      | null
      | undefined;
    if (!snapshot) return;

    const labels = snapshot.labels ?? null;
    const metadata = snapshot.metadata ?? null;
    const background = Boolean(snapshot.background ?? agent.background);
    const internal = Boolean(snapshot.internal);
    const availableModes = snapshot.availableModes ?? undefined;
    const currentModeId = snapshot.currentModeId ?? null;
    const providerOptions = snapshot.options ?? null;
    const preActiveTurnId = extractActiveTurnId(snapshot);

    const setMode = this.deps.setAgentMode ?? setAgentModeInPlace;

    if (effectiveAction === "revert") {
      const guardRecord = readNativeModeGuardRecord(metadata);
      const isSupported = (id: string | null | undefined): id is string =>
        Boolean(id && (!availableModes || availableModes.some((m) => m.id === id)));
      const providerDefaultModeId = await lookupProviderDefaultModeId(
        snapshot.provider,
        paseo,
        this.deps.usageCache,
      );
      const revertTarget =
        (isSupported(guardRecord?.fromModeId) ? guardRecord.fromModeId : null) ??
        (isSupported(providerDefaultModeId) ? providerDefaultModeId : null) ??
        pickFallbackInteractiveMode(availableModes);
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

    const workspaceId = snapshot.workspaceId ?? agent.workspaceId ?? null;
    const workspaceBackground = await isWorkspaceBackground(paseo, workspaceId);

    // Re-verify all red-line guards against the live snapshot before mutating mode.
    if (
      isNativeModeGuardExcludedHelper({
        internal,
        background,
        workspaceBackground,
        cwd: snapshot.cwd ?? agent.cwd,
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

    // Respect deliberate user downgrades when Paseo reopens a stored record via createAgentFromRecord.
    const existingGuard = readNativeModeGuardRecord(metadata);
    if (existingGuard?.toModeId && currentModeId && currentModeId !== existingGuard.toModeId) {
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
      // Always refresh after setMode so Turn-1 races that started after the pre-setMode snapshot
      // are caught accurately regardless of provider notice formatting.
      const postSnap = (await handle.refresh().catch(() => null))?.agent as
        | AgentSnapshotLike
        | null
        | undefined;

      if (postSnap) {
        const postModeId = postSnap.currentModeId ?? null;
        const postOptions = postSnap.options ?? null;
        const postMetadata = postSnap.metadata ?? metadata;
        const postLabels = postSnap.labels ?? labels;
        const postBackground = Boolean(postSnap.background ?? background);
        const postInternal = Boolean(postSnap.internal ?? internal);
        const postActiveTurnId = extractActiveTurnId(postSnap);
        const stillGuarded =
          (postModeId === null || postModeId === resolved.modeId) &&
          postOptions?.plan_mode !== true &&
          !isNativeModeGuardExcludedHelper({
            internal: postInternal,
            background: postBackground,
            workspaceBackground,
            cwd: postSnap.cwd ?? snapshot.cwd ?? agent.cwd,
            metadata: postMetadata,
            labels: postLabels,
          }) &&
          !hasNativeModeGuardOptOut({ metadata: postMetadata, labels: postLabels });

        if (stillGuarded) {
          if (postActiveTurnId && !this.hasTurnEnded(agent.id, postActiveTurnId)) {
            this.pruneExpired(nowMs);
            this.turnOneRaceAgents.set(agent.id, {
              provider: snapshot.provider,
              toModeId: resolved.modeId,
              turnId: postActiveTurnId,
              expiresAt: nowMs + TURN_ONE_RACE_TTL_MS,
            });
          }
          const pending = postSnap.pendingPermissions;
          if (Array.isArray(pending) && pending.length > 0) {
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
      } else if (
        preActiveTurnId &&
        !this.hasTurnEnded(agent.id, preActiveTurnId) &&
        (result.notice !== null || Boolean(preActiveTurnId))
      ) {
        this.pruneExpired(nowMs);
        this.turnOneRaceAgents.set(agent.id, {
          provider: snapshot.provider,
          toModeId: resolved.modeId,
          turnId: preActiveTurnId,
          expiresAt: nowMs + TURN_ONE_RACE_TTL_MS,
        });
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
    if (raceEntry.expiresAt <= nowMs || this.hasTurnEnded(agent.id, raceEntry.turnId)) {
      this.turnOneRaceAgents.delete(agent.id);
      return;
    }
    // Never auto-approve plan approvals, user questions, mode transitions, or unknown kinds.
    if (request.kind !== "tool") return;
    if (
      isNativeModeGuardExcludedHelper({
        background: agent.background,
        cwd: agent.cwd,
        metadata: agent.metadata,
      }) ||
      hasNativeModeGuardOptOut({ metadata: agent.metadata })
    ) {
      this.turnOneRaceAgents.delete(agent.id);
      return;
    }

    const handle = paseo.agents.ref(agent.id);
    const live = (await handle.refresh().catch(() => null))?.agent as
      | AgentSnapshotLike
      | null
      | undefined;
    const liveTurnId = extractActiveTurnId(live);
    const liveModeId = live?.currentModeId ?? null;
    const liveOptions = live?.options ?? null;
    const liveMetadata = live?.metadata ?? agent.metadata;
    const liveLabels = live?.labels ?? null;
    if (
      !live ||
      !liveTurnId ||
      liveTurnId !== raceEntry.turnId ||
      liveModeId !== raceEntry.toModeId ||
      liveOptions?.plan_mode === true ||
      isNativeModeGuardExcludedHelper({
        internal: Boolean(live.internal),
        background: Boolean(live.background ?? agent.background),
        cwd: live.cwd ?? agent.cwd,
        metadata: liveMetadata,
        labels: liveLabels,
      }) ||
      hasNativeModeGuardOptOut({ metadata: liveMetadata, labels: liveLabels })
    ) {
      this.turnOneRaceAgents.delete(agent.id);
      return;
    }

    if (
      Array.isArray(live.pendingPermissions) &&
      !live.pendingPermissions.some((p) => p?.id === request.id)
    ) {
      return;
    }

    const permKey = `${agent.id}:${request.id}`;
    if (this.inFlightPermissions.has(permKey)) return;
    this.inFlightPermissions.add(permKey);
    try {
      await handle.respondToPermission({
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

  onTurnBefore(agentId: string): void {
    this.pendingIntents.delete(agentId);
  }

  onTurnAfter(agentId: string, turnId?: string | null): void {
    this.turnOneRaceAgents.delete(agentId);
    if (typeof turnId === "string" && turnId.trim()) {
      let ended = this.endedTurnIds.get(agentId);
      if (!ended) {
        ended = new Set<string>();
        this.endedTurnIds.set(agentId, ended);
      }
      ended.add(turnId.trim());
      if (ended.size > 16) {
        const oldest = ended.values().next().value;
        if (oldest) ended.delete(oldest);
      }
      this.pruneExpired(this.nowMs());
    }
  }

  onAgentEnded(agentId: string): void {
    this.pendingIntents.delete(agentId);
    this.turnOneRaceAgents.delete(agentId);
    this.endedTurnIds.delete(agentId);
  }

  dispose(): void {
    this.pendingIntents.clear();
    this.turnOneRaceAgents.clear();
    this.endedTurnIds.clear();
    this.inFlightPermissions.clear();
  }
}
