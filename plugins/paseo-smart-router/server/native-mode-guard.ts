import type {
  PluginHandlerContext,
  PluginHookAgent,
  PluginHookPayload,
} from "@getpaseo/plugin/server";
import {
  hasNativeModeGuardOptOut,
  isDispatchedOrScheduledSession,
  isNativeModeGuardExcludedHelper,
  shouldGuardDispatch,
} from "../shared/agent-helpers";
import {
  resolveDirectNativeMode,
  type ProviderModeEntryLike,
} from "../shared/mode-mapping";
import {
  NATIVE_MODE_GUARD_METADATA_KEY,
  nativeModeGuardPatch,
  readNativeModeGuardRecord,
} from "../shared/route-metadata";
import { SMART_ROUTER_PROVIDER_ID, type SmartRouterConfig } from "../shared/settings";
import {
  prepareAgentModeChange,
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
  applying?: boolean;
  firstTurnId?: string;
  channel?: ReturnType<typeof prepareAgentModeChange>;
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

// Some Paseo versions first expose labels and background status at open, after config is saved.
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

  private discardIntent(agentId: string): void {
    this.pendingIntents.get(agentId)?.channel?.cancel();
    this.pendingIntents.delete(agentId);
  }

  private pruneExpired(nowMs: number): void {
    for (const [id, entry] of this.pendingIntents) {
      if (entry.expiresAt <= nowMs) this.discardIntent(id);
    }
    for (const [id, entry] of this.turnOneRaceAgents) {
      if (entry.expiresAt <= nowMs) this.turnOneRaceAgents.delete(id);
    }
    while (this.pendingIntents.size > MAX_TRACKED_AGENTS) {
      const oldest = this.pendingIntents.keys().next().value;
      if (!oldest) break;
      this.discardIntent(oldest);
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

    this.discardIntent(request.agentId);
    const guardRecord = readNativeModeGuardRecord(request.metadata);
    if (isNativeModeGuardExcludedHelper(request) || hasNativeModeGuardOptOut(request)) {
      this.pendingIntents.set(request.agentId, {
        action: guardRecord?.reason === "default_unattended" ? "revert" : "skip",
        provider: request.provider,
        expiresAt: nowMs + PENDING_INTENT_TTL_MS,
      });
      return;
    }

    if (isDispatchedOrScheduledSession(request)) {
      this.pendingIntents.set(request.agentId, {
        action: "upgrade_if_interactive",
        provider: request.provider,
        channel: !this.deps.setAgentMode && (!guardRecord || guardRecord.reason === "alias_normalized")
          ? prepareAgentModeChange() : undefined,
        expiresAt: nowMs + PENDING_INTENT_TTL_MS,
      });
    }
  }

  async onCreateAfter(agent: PluginHookAgent, paseo: Paseo): Promise<void> {
    const intent = this.pendingIntents.get(agent.id);
    if (intent?.applying) return;
    if (intent) intent.applying = true;
    try {
      await this.applyCreateIntent(agent, paseo, intent);
    } finally {
      if (intent && this.pendingIntents.get(agent.id) === intent) this.discardIntent(agent.id);
    }
  }

  private async applyCreateIntent(
    agent: PluginHookAgent, paseo: Paseo, intent?: PendingCreateIntent,
  ): Promise<void> {
    if (!this.isEnabled()) return;
    if (agent.provider === SMART_ROUTER_PROVIDER_ID) return;

    if (intent && (intent.action === "skip" || intent.expiresAt <= this.nowMs())) return;

    if (!intent && !shouldGuardDispatch(agent)) return;

    const handle = paseo.agents.ref(agent.id);
    const snapshot = (await handle.refresh().catch(() => null))?.agent as
      | AgentSnapshotLike
      | null
      | undefined;
    if (!snapshot || snapshot.provider !== agent.provider || (intent && intent.provider !== agent.provider)) return;

    const labels = snapshot.labels ?? null;
    const metadata = snapshot.metadata ?? agent.metadata;
    const background = Boolean(snapshot.background ?? agent.background);
    const internal = Boolean(snapshot.internal);
    const availableModes = snapshot.availableModes ?? undefined;
    const currentModeId = snapshot.currentModeId ?? null;
    const providerOptions = snapshot.options ?? null;
    const preActiveTurnId = intent?.firstTurnId ?? extractActiveTurnId(snapshot);

    const setMode = this.deps.setAgentMode ?? intent?.channel?.apply ?? setAgentModeInPlace;

    if (intent?.action === "revert") {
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

    if (!shouldGuardDispatch({
      parentAgentId: agent.parentAgentId, labels, metadata, internal, background,
      currentModeId, options: providerOptions, availableModes,
    })) return;

    const cachedMeta = this.deps.usageCache?.peekProviderMeta();
    const providerMeta = cachedMeta?.length
      ? cachedMeta : await this.deps.usageCache?.getProviderMeta().catch(() => []);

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
      if (!this.isEnabled()) return;
      if (intent && this.pendingIntents.get(agent.id) !== intent) return;
      // The daemon serializes settings. Queue both before a prompt can capture the old sandbox.
      await Promise.all([
        currentModeId === resolved.modeId ? undefined : setMode({
          agentId: agent.id,
          modeId: resolved.modeId,
          expectedProvider: snapshot.provider,
        }),
        resolved.extraProviderOptions ? handle.setOptions(resolved.extraProviderOptions) : undefined,
      ]);
      const nowMs = this.nowMs();
      // A turn may have started while the provider applied the new mode.
      const postSnap = (await handle.refresh().catch(() => null))?.agent as
        | AgentSnapshotLike
        | null
        | undefined;

      if (!postSnap) return;
      const postModeId = postSnap.currentModeId ?? null;
      const postOptions = postSnap.options ?? null;
      const postMetadata = postSnap.metadata ?? metadata;
      const postLabels = postSnap.labels ?? labels;
      const postBackground = Boolean(postSnap.background ?? background);
      const postInternal = Boolean(postSnap.internal ?? internal);
      // The hook can report the first turn before snapshots expose it.
      const postActiveTurnId = extractActiveTurnId(postSnap) ?? intent?.firstTurnId;
      const stillGuarded =
        this.isEnabled() && postSnap.provider === snapshot.provider &&
        postModeId === resolved.modeId && postOptions?.plan_mode !== true &&
        shouldGuardDispatch({
          parentAgentId: agent.parentAgentId,
          internal: postInternal, background: postBackground,
          metadata: postMetadata, labels: postLabels,
        });
      if (!stillGuarded) return;
      if (postActiveTurnId && (!preActiveTurnId || preActiveTurnId === postActiveTurnId) &&
          (!intent?.firstTurnId || intent.firstTurnId === postActiveTurnId) &&
          !this.hasTurnEnded(agent.id, postActiveTurnId)) {
        this.pruneExpired(nowMs);
        this.turnOneRaceAgents.set(agent.id, {
          provider: snapshot.provider,
          toModeId: resolved.modeId,
          turnId: postActiveTurnId,
          expiresAt: nowMs + TURN_ONE_RACE_TTL_MS,
        });
        for (const perm of postSnap.pendingPermissions ?? []) {
          if (perm.kind === "tool" && perm.id) {
            await this.allowTurnOneTool(agent, perm.id, paseo);
          }
        }
      }
      await handle.setMetadata(nativeModeGuardPatch(resolved, currentModeId, nowMs));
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
    if (payload.request.kind !== "tool") return;
    await this.allowTurnOneTool(payload.agent, payload.request.id, paseo);
  }

  private async allowTurnOneTool(agent: PluginHookAgent, requestId: string, paseo: Paseo): Promise<void> {
    const nowMs = this.nowMs();
    const raceEntry = this.turnOneRaceAgents.get(agent.id);
    if (!raceEntry) return;
    if (raceEntry.expiresAt <= nowMs || this.hasTurnEnded(agent.id, raceEntry.turnId)) {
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
      !live || !this.isEnabled() || live.provider !== raceEntry.provider ||
      this.turnOneRaceAgents.get(agent.id) !== raceEntry ||
      !liveTurnId ||
      liveTurnId !== raceEntry.turnId ||
      liveModeId !== raceEntry.toModeId ||
      liveOptions?.plan_mode === true ||
      !shouldGuardDispatch({
        parentAgentId: agent.parentAgentId,
        internal: Boolean(live.internal),
        background: Boolean(live.background ?? agent.background),
        metadata: liveMetadata, labels: liveLabels,
      })
    ) {
      this.turnOneRaceAgents.delete(agent.id);
      return;
    }

    if (
      Array.isArray(live.pendingPermissions) &&
      !live.pendingPermissions.some((p) => p?.id === requestId)
    ) {
      return;
    }

    const permKey = `${agent.id}:${requestId}`;
    if (this.inFlightPermissions.has(permKey)) return;
    this.inFlightPermissions.add(permKey);
    try {
      await handle.respondToPermission({
        requestId,
        response: { behavior: "allow" },
      });
    } catch (error) {
      console.warn(
        "[smart-router:native-mode-guard] turn-1 tool permission auto-allow failed",
        agent.id,
        requestId,
        error,
      );
    } finally {
      this.inFlightPermissions.delete(permKey);
    }
  }

  onTurnBefore(agentId: string, turnId: string | null): void {
    // Turn and creation notifications do not wait for each other. Only creation consumes the intent.
    const pending = this.pendingIntents.get(agentId);
    if (pending && turnId) pending.firstTurnId ??= turnId;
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
    this.discardIntent(agentId);
    this.turnOneRaceAgents.delete(agentId);
    this.endedTurnIds.delete(agentId);
  }

  dispose(): void {
    for (const intent of this.pendingIntents.values()) intent.channel?.cancel();
    this.pendingIntents.clear();
    this.turnOneRaceAgents.clear();
    this.endedTurnIds.clear();
    this.inFlightPermissions.clear();
  }
}
