import { z } from "zod";
import type {
  PluginAgentPermissionDecision,
  PluginHandlerContext,
  PluginHookAgent,
  PluginHookPayload,
} from "@getpaseo/plugin/server";
import {
  NATIVE_MODE_GUARD_OPT_OUT_METADATA_KEY,
  hasNativeModeGuardOptOut,
  isDispatchedOrScheduledSession,
  isNativeModeGuardExcludedHelper,
  shouldGuardDispatch,
} from "../shared/agent-helpers";
import {
  isAntigravityFamily,
  isBuiltinOrPrefixedProviderId,
  isClaudeFamily,
  isCodexFamily,
  resolveProviderBaseFamily,
} from "../shared/provider-family";
import { PARENT_AGENT_ID_LABEL_KEY } from "../shared/bot-identity";
import {
  isInteractiveApprovalMode,
  resolveDirectNativeMode,
  resolveUnattendedMode,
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
import { DEFERRED_DEFAULT, isReadOnlyDispatch } from "./dispatch-guard";
import type { SmartRouterUsageCache } from "./usage-cache";

type Paseo = PluginHandlerContext["paseo"];
type PermissionBeforePayload = PluginHookPayload<"agent.permission.before">;

const PENDING_INTENT_TTL_MS = 2 * 60_000;
const PENDING_GUARD = "smart-router.pendingNativeMode";
const PERMISSION_HOOK_BUDGET_MS = 2_500;
const RETRY_MS = [50, 250, 1_000, 4_000] as const;
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const MAX_TRACKED_AGENTS = 256;

function raceWithAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise<T | null>((resolve) => {
    const onAbort = () => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(signal.aborted ? null : value);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve(null);
      },
    );
  });
}

function createBoundedSignal(outer: AbortSignal | undefined, budgetMs: number): {
  readonly signal: AbortSignal;
  readonly dispose: () => void;
} {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (outer?.aborted) {
    controller.abort();
    return { signal: controller.signal, dispose: () => {} };
  }
  outer?.addEventListener("abort", onOuterAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), budgetMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onOuterAbort);
    },
  };
}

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
  pending?: Set<string>;
  firstTurnId?: string;
  ended?: boolean;
  parentAgentId?: string;
  labels?: Readonly<Record<string, string>>;
  target?: string;
  channel?: ReturnType<typeof prepareAgentModeChange>;
  action: "upgrade_if_interactive" | "restore_default" | "revert" | "skip";
  provider: string;
  expiresAt: number;
}

const checkpointSchema = z.object({
  agentId: z.string(),
  provider: z.string(),
  turnId: z.string().nullable(),
  fromModeId: z.string().nullable(),
  fromPlan: z.boolean(),
  toModeId: z.string(),
  planExited: z.boolean().optional(),
  awaitingPlanExit: z.boolean().optional(),
});

type Checkpoint = z.infer<typeof checkpointSchema>;
type AgentHandle = ReturnType<Paseo["agents"]["ref"]>;
interface RestoringLaunch {
  pending: Set<string>;
  endedTurn?: string | null;
  done: Promise<void>;
}

interface GuardedLaunch extends Checkpoint {
  handle: AgentHandle;
  ended: boolean;
  confirmed: boolean;
  modeApplied: boolean;
  planCleared: boolean;
  exitingPlan?: boolean;
  finishPlan?: boolean;
  responding: Set<string>;
  running?: Promise<void>;
  retry?: ReturnType<typeof setTimeout>;
  failures: number;
  saved?: string | null;
}

type PendingRequest = { id: string; kind?: string; name?: string; metadata?: Record<string, unknown> };

interface AgentSnapshotLike {
  id?: string;
  archivedAt?: string | null;
  status?: string;
  parentAgentId?: string | null;
  provider: string;
  labels?: Record<string, string> | null;
  metadata?: Record<string, unknown> | null;
  background?: boolean;
  internal?: boolean;
  availableModes?: readonly ProviderModeEntryLike[] | null;
  currentModeId?: string | null;
  options?: Record<string, unknown> | null;
  activeTurn?: { turnId?: string | null } | null;
  pendingPermissions?: readonly PendingRequest[] | null;
}

function extractActiveTurnId(snapshot: AgentSnapshotLike | null | undefined): string | null {
  const id = snapshot?.activeTurn?.turnId;
  return typeof id === "string" && id.trim() ? id.trim() : null;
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

function matchesDispatch(snapshot: AgentSnapshotLike, provider: string): boolean {
  return snapshot.provider === provider && !snapshot.archivedAt && snapshot.status !== "closed" &&
    shouldGuardDispatch(snapshot);
}

function canAnswer(kind: string | undefined): boolean {
  return kind === "tool" || kind === "mode" || kind === "plan" || kind === "other";
}

function isCodexPlan(request: PendingRequest): boolean {
  return request.kind === "plan" && request.name === "CodexPlanApproval" &&
    request.metadata?.source === "codex_plan_approval";
}

async function readAgent(handle: AgentHandle): Promise<AgentSnapshotLike | undefined> {
  return (await handle.refresh().catch(() => null))?.agent;
}

export class NativeModeGuardCoordinator {
  private readonly pendingIntents = new Map<string, PendingCreateIntent>();
  private readonly launches = new Map<string, GuardedLaunch>();
  private readonly restoring = new Map<string, RestoringLaunch>();
  private readonly suspended = new Map<string, AgentHandle>();
  private generation = 0;
  private disposed = false;

  constructor(
    private readonly deps: {
      getConfig: () => SmartRouterConfig;
      isSettingsUsable?: () => boolean;
      usageCache?: SmartRouterUsageCache;
      setAgentMode?: (params: SetAgentModeParams) => Promise<SetAgentModeResult>;
      tryClaimRequest?: (agentId: string, requestId: string) => boolean;
      releaseClaimedRequest?: (agentId: string, requestId: string) => void;
      hookBudgetMs?: number;
      now?: () => number;
    },
  ) {}

  private nowMs(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private isEnabled(): boolean {
    return !this.disposed && this.deps.isSettingsUsable?.() !== false &&
      this.deps.getConfig().policy.nativeUnattendedModeGuard === true;
  }

  private discardIntent(agentId: string): void {
    this.pendingIntents.get(agentId)?.channel?.cancel();
    this.pendingIntents.delete(agentId);
  }

  private pruneExpired(nowMs: number): void {
    for (const [id, entry] of this.pendingIntents) {
      if (entry.expiresAt <= nowMs) this.discardIntent(id);
    }
    while (this.pendingIntents.size > MAX_TRACKED_AGENTS) {
      const oldest = this.pendingIntents.keys().next().value;
      if (!oldest) break;
      this.discardIntent(oldest);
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

    if (!isDispatchedOrScheduledSession(request) && typeof request.metadata?.[DEFERRED_DEFAULT] === "string") {
      this.pendingIntents.set(request.agentId, {
        action: "restore_default", provider: request.provider, expiresAt: nowMs + PENDING_INTENT_TTL_MS,
        channel: this.deps.setAgentMode ? undefined : prepareAgentModeChange(),
      });
      return;
    }

    if (isDispatchedOrScheduledSession(request)) {
      // Open has the labels, but cannot change mode or await a write to the opening session.
      const cache = this.deps.usageCache;
      const readOnlyByLabel = isReadOnlyDispatch(undefined, "", request.labels);
      const target = !readOnlyByLabel && !guardRecord && isAntigravityFamily(request.provider, cache?.peekProviderMeta())
        ? resolveUnattendedMode({
            targetProvider: request.provider,
            providerModes: cache?.peekHostProviders().catalog.find(p => p.id === request.provider)?.modes,
            providerMeta: cache?.peekProviderMeta(),
          }) : undefined;
      this.pendingIntents.set(request.agentId, {
        action: "upgrade_if_interactive",
        parentAgentId: request.labels?.[PARENT_AGENT_ID_LABEL_KEY],
        labels: request.labels,
        target,
        provider: request.provider,
        channel: !readOnlyByLabel && !this.deps.setAgentMode && (!guardRecord || guardRecord.reason === "alias_normalized")
          ? prepareAgentModeChange() : undefined,
        expiresAt: nowMs + PENDING_INTENT_TTL_MS,
      });
    }
  }

  needsCreateAction(agentId: string): boolean {
    const intent = this.pendingIntents.get(agentId);
    return Boolean(intent && intent.action !== "upgrade_if_interactive");
  }

  needsChildPrompt(agent: PluginHookAgent): boolean {
    const intent = this.pendingIntents.get(agent.id);
    return Boolean(agent.parentAgentId && intent?.action === "upgrade_if_interactive" &&
      intent.parentAgentId === agent.parentAgentId && !intent.applying && !intent.ended);
  }

  // The first accepted agent message is published before turn.before, but after create.after.
  // Do not authorize a tool, clear Plan or switch mode until we have read the dispatch.
  async onChildPrompt(agent: PluginHookAgent, paseo: Paseo, text?: string): Promise<void> {
    if (!this.needsChildPrompt(agent)) return;
    const openLabels = this.pendingIntents.get(agent.id)?.labels;
    const agentLabels = (agent as { labels?: Readonly<Record<string, string>> }).labels;
    if (
      !text ||
      isReadOnlyDispatch(agent.title, text, openLabels) ||
      isReadOnlyDispatch(agent.title, text, agentLabels)
    ) {
      this.discardIntent(agent.id);
      await paseo.agents.ref(agent.id).setMetadata({ [NATIVE_MODE_GUARD_OPT_OUT_METADATA_KEY]: true });
      return;
    }
    await this.onCreateAfter(agent, paseo);
  }

  async onCreateAfter(agent: PluginHookAgent, paseo: Paseo): Promise<void> {
    if (!this.isEnabled() || agent.provider === SMART_ROUTER_PROVIDER_ID) return;
    const openLabels = this.pendingIntents.get(agent.id)?.labels;
    const agentLabels = (agent as { labels?: Readonly<Record<string, string>> }).labels;
    if (
      agent.parentAgentId &&
      (isReadOnlyDispatch(agent.title, "", openLabels) || isReadOnlyDispatch(agent.title, "", agentLabels)) &&
      !this.needsCreateAction(agent.id)
    ) {
      this.discardIntent(agent.id);
      await paseo.agents.ref(agent.id).setMetadata({ [NATIVE_MODE_GUARD_OPT_OUT_METADATA_KEY]: true });
      return;
    }
    const id = agent.id;
    let intent = this.pendingIntents.get(id);
    if (intent?.applying || this.launches.has(id)) return;
    if (!intent) {
      if (!shouldGuardDispatch(agent)) return;
      intent = { action: "upgrade_if_interactive", provider: agent.provider,
        expiresAt: this.nowMs() + PENDING_INTENT_TTL_MS };
      this.pendingIntents.set(id, intent);
    }
    intent.applying = true;
    try {
      if (intent.action === "skip" || intent.provider !== agent.provider ||
          intent.expiresAt <= this.nowMs()) return;
      const handle = paseo.agents.ref(id);
      const current = () => this.pendingIntents.get(id) === intent && this.isEnabled();
      const setMode = this.deps.setAgentMode ?? intent.channel?.apply ?? setAgentModeInPlace;
      const read = readAgent(handle);
      // Both consecutive launch hooks must independently confirm the same parent.
      // Send on the preconnected channel before the first round trip on the prompt path.
      const early = intent.target && intent.parentAgentId && intent.parentAgentId === agent.parentAgentId &&
        !readNativeModeGuardRecord(agent.metadata) && shouldGuardDispatch(agent)
        ? setMode({ agentId: id, modeId: intent.target, expectedProvider: agent.provider })
            .catch(() => null) : undefined;
      let snapshot = await read;
      for (const ms of RETRY_MS) {
        if (snapshot || !current()) break;
        await delay(ms);
        snapshot = await readAgent(handle);
      }
      if (!snapshot || !current() || (snapshot.id && snapshot.id !== id) ||
          snapshot.provider !== agent.provider) return;
      if (intent.action === "restore_default") {
        // Only the opening hook can distinguish an unlinked launch from a pending child.
        // Restore the provider's own default without authorizing any tool on its behalf.
        const from = agent.metadata?.[DEFERRED_DEFAULT];
        const target = resolveUnattendedMode({ targetProvider: agent.provider,
          providerMeta: this.deps.usageCache?.peekProviderMeta(), providerModes: snapshot.availableModes ?? undefined });
        if (!agent.parentAgentId && !isDispatchedOrScheduledSession(snapshot) && !isNativeModeGuardExcludedHelper(snapshot) &&
            !hasNativeModeGuardOptOut(snapshot) && snapshot.options?.plan_mode !== true && !snapshot.archivedAt &&
            typeof from === "string" && snapshot.currentModeId === from && target && target !== from) {
          await setMode({ agentId: id, modeId: target, expectedProvider: agent.provider });
        }
        await handle.setMetadata({ [DEFERRED_DEFAULT]: null });
        return;
      }
      if (intent.action === "revert") {
        const previous = readNativeModeGuardRecord(snapshot.metadata ?? agent.metadata);
        const modes = snapshot.availableModes ?? undefined;
        const fallback = await lookupProviderDefaultModeId(agent.provider, paseo, this.deps.usageCache);
        const family = resolveProviderBaseFamily(agent.provider, this.deps.usageCache?.peekProviderMeta());
        const safe = (id: string) => isInteractiveApprovalMode(id, agent.provider, family, modes);
        const interactive = modes?.filter(m => safe(m.id));
        const target = [snapshot.currentModeId, previous?.fromModeId, fallback, pickFallbackInteractiveMode(interactive),
          agent.provider === "antigravity" ? "default" : null]
          .find(mode => mode && safe(mode) && (!interactive?.length || interactive.some(m => m.id === mode)));
        if (!current() || !target) return;
        try {
          if (target !== snapshot.currentModeId) {
            await setMode({ agentId: id, modeId: target, expectedProvider: agent.provider });
          }
          await handle.setMetadata({ [NATIVE_MODE_GUARD_METADATA_KEY]: null });
        } catch (error) {
          console.warn("[smart-router:native-mode-guard] failed to revert mode", id, error);
        }
        return;
      }
      if (hasNativeModeGuardOptOut(agent) || !matchesDispatch(snapshot, agent.provider)) return;
      if (agent.parentAgentId && isReadOnlyDispatch(agent.title, "", snapshot.labels)) {
        // If a late read-only label appeared after open.before while an early Antigravity mode write was in flight,
        // wait for it and restore an interactive mode before opting out.
        if (early) {
          await early.catch(() => null);
          const modes = snapshot.availableModes ?? undefined;
          const fallback = await lookupProviderDefaultModeId(agent.provider, paseo, this.deps.usageCache);
          const family = resolveProviderBaseFamily(agent.provider, this.deps.usageCache?.peekProviderMeta());
          const safe = (modeId: string) => isInteractiveApprovalMode(modeId, agent.provider, family, modes);
          const interactive = modes?.filter((m) => safe(m.id));
          const revertTarget = [
            snapshot.currentModeId,
            fallback,
            pickFallbackInteractiveMode(interactive),
            isAntigravityFamily(agent.provider, this.deps.usageCache?.peekProviderMeta()) ? "default" : null,
          ].find((mode) => mode && safe(mode) && (!interactive?.length || interactive.some((m) => m.id === mode)));
          if (revertTarget) {
            await setMode({ agentId: id, modeId: revertTarget, expectedProvider: agent.provider }).catch(() => null);
          }
        }
        await handle.setMetadata({ [NATIVE_MODE_GUARD_OPT_OUT_METADATA_KEY]: true });
        return;
      }
      const resolved = this.resolve(snapshot);
      // The early write may already be visible while the provider still needs turn-one approvals.
      const target = resolved.changed ? resolved.modeId : intent.target;
      if (!target || (!resolved.changed && (!early || snapshot.currentModeId !== target ||
          !await early || !current()))) return;
      const launch = this.track({
        agentId: id, provider: agent.provider, fromModeId: resolved.changed ? snapshot.currentModeId ?? null : null,
        fromPlan: snapshot.options?.plan_mode === true, toModeId: target,
        turnId: intent.firstTurnId ?? extractActiveTurnId(snapshot),
      }, handle, Boolean(intent.ended));
      if (intent.ended && intent.firstTurnId) launch.finishPlan = true;
      const endedBeforeRegistration = launch.ended;
      await Promise.all([
        this.apply(launch, snapshot, setMode, early),
        ...Array.from(intent.pending ?? [], id => this.answer(launch, id)),
      ]);
      if (endedBeforeRegistration && !launch.confirmed) await this.retryIdle(launch);
    } finally {
      if (this.pendingIntents.get(id) === intent) this.discardIntent(id);
    }
  }

  private resolve(snapshot: AgentSnapshotLike) {
    return resolveDirectNativeMode({
      requestedModeId: snapshot.currentModeId,
      providerOptions: snapshot.options,
      targetProvider: snapshot.provider,
      providerModes: snapshot.availableModes ?? undefined,
      providerMeta: this.deps.usageCache?.peekProviderMeta(),
      isDispatchedOrScheduled: true,
    });
  }

  private track(record: Checkpoint, handle: AgentHandle, ended: boolean): GuardedLaunch {
    const launch: GuardedLaunch = {
      ...record, handle, ended, responding: new Set(), failures: 0, confirmed: false,
      modeApplied: record.fromModeId === record.toModeId, planCleared: !record.fromPlan,
    };
    this.launches.set(record.agentId, launch);
    return launch;
  }

  private isCurrent(launch: GuardedLaunch): boolean {
    return this.isEnabled() && this.launches.get(launch.agentId) === launch;
  }

  private stop(launch: GuardedLaunch, clear = true): void {
    if (this.launches.get(launch.agentId) !== launch) return;
    this.launches.delete(launch.agentId);
    clearTimeout(launch.retry);
    if (clear && launch.saved !== undefined) {
      void launch.handle.setMetadata({ [PENDING_GUARD]: null }).catch(() => {});
    }
  }

  private validate(launch: GuardedLaunch, live: AgentSnapshotLike): boolean {
    if (!this.isCurrent(launch)) return false;
    const mode = live.currentModeId ?? null;
    const plan = live.options?.plan_mode === true;
    if ((launch.exitingPlan || launch.awaitingPlanExit) && !launch.modeApplied && mode === "acceptEdits" && !launch.planExited) {
      launch.planExited = true;
      launch.awaitingPlanExit = false;
      launch.saved = undefined;
    }
    const previous = launch.planExited ? "acceptEdits" : launch.fromModeId;
    if ((live.id && live.id !== launch.agentId) || !matchesDispatch(live, launch.provider) ||
        (mode !== launch.toModeId && (launch.modeApplied || mode !== previous)) ||
        (plan && launch.planCleared)) {
      this.stop(launch);
      return false;
    }
    launch.modeApplied ||= mode === launch.toModeId;
    launch.planCleared ||= !plan;
    const active = extractActiveTurnId(live);
    if (active) {
      launch.turnId ??= active;
      if (active !== launch.turnId) {
        launch.ended = true;
        launch.finishPlan = false;
      }
    }
    return true;
  }

  private async checkpoint(launch: GuardedLaunch): Promise<void> {
    if (launch.saved === launch.turnId || !this.isCurrent(launch)) return;
    const { agentId, provider, fromModeId, fromPlan, toModeId, turnId } = launch;
    launch.saved = turnId;
    try {
      await launch.handle.setMetadata({
        [PENDING_GUARD]: { agentId, provider, fromModeId, fromPlan, toModeId, turnId,
          ...(launch.planExited ? { planExited: true } : {}),
          ...(launch.awaitingPlanExit ? { awaitingPlanExit: true } : {}) },
      });
    } catch (error) {
      launch.saved = undefined;
      console.warn("[smart-router:native-mode-guard] could not persist pending change", agentId, error);
    }
  }

  private apply(
    launch: GuardedLaunch, snapshot: AgentSnapshotLike,
    setMode: (params: SetAgentModeParams) => Promise<SetAgentModeResult | null>,
    early?: Promise<SetAgentModeResult | null>,
  ): Promise<void> {
    if (launch.running) return launch.running;
    const run = this.changeMode(launch, snapshot, setMode, early).finally(() => {
      launch.running = undefined;
    });
    launch.running = run;
    return run;
  }

  private async changeMode(
    launch: GuardedLaunch, snapshot: AgentSnapshotLike,
    setMode: (params: SetAgentModeParams) => Promise<SetAgentModeResult | null>,
    early?: Promise<SetAgentModeResult | null>,
  ): Promise<void> {
    if (!this.validate(launch, snapshot)) return;
    const { handle, agentId, provider, toModeId } = launch;
    // Permission progress must never depend on the provider accepting a live configuration change.
    const [mode] = await Promise.allSettled([
      early ?? (launch.modeApplied ? undefined : setMode({ agentId, modeId: toModeId, expectedProvider: provider })),
      launch.planCleared ? undefined : handle.setOptions({ plan_mode: false }),
      this.sweep(launch, snapshot),
    ]);
    if (!this.isCurrent(launch)) return;
    const live = await readAgent(handle);
    if (!live) return this.scheduleRetry(launch);
    if (!this.validate(launch, live)) return;
    await this.sweep(launch, live);
    if (!this.isCurrent(launch)) return;
    if (launch.modeApplied && launch.planCleared) {
      // A provider can already have started the prompt before Paseo publishes its turn ID.
      const deferred = mode.status === "fulfilled" && Boolean(mode.value?.notice);
      const keep = !launch.ended && (Boolean(launch.turnId) || deferred);
      try {
        await handle.setMetadata({
          ...nativeModeGuardPatch({ modeId: toModeId, reason: "dispatched_unattended" },
            launch.fromModeId, this.nowMs()),
          ...(!keep && !launch.ended ? { [PENDING_GUARD]: null } : {}),
        });
        launch.confirmed = true;
        if (!keep) {
          if (launch.ended) await this.finishIdle(launch);
          else this.stop(launch, false);
        }
      } catch {
        this.scheduleRetry(launch);
      }
      return;
    }
    if (!extractActiveTurnId(live) && !launch.turnId) this.scheduleRetry(launch);
  }

  private scheduleRetry(launch: GuardedLaunch): void {
    if (!this.isCurrent(launch) || launch.retry) return;
    const ms = RETRY_MS[launch.failures++];
    if (ms === undefined) {
      console.warn("[smart-router:native-mode-guard] mode still pending after idle retries", launch.agentId);
      return;
    }
    launch.retry = setTimeout(() => {
      launch.retry = undefined;
      void this.retryIdle(launch);
    }, ms);
    launch.retry.unref?.();
  }

  private async retryIdle(launch: GuardedLaunch): Promise<void> {
    if (!this.isCurrent(launch) || launch.running) return;
    if (launch.confirmed && launch.ended) return this.finishIdle(launch);
    const live = await readAgent(launch.handle);
    if (!live) return this.scheduleRetry(launch);
    if (!this.validate(launch, live)) return;
    if (extractActiveTurnId(live)) {
      await this.sweep(launch, live);
      if (launch.ended) this.scheduleRetry(launch);
      return;
    }
    await this.apply(launch, live, this.deps.setAgentMode ?? setAgentModeInPlace);
    if (!launch.confirmed) this.scheduleRetry(launch);
  }

  private async finishIdle(launch: GuardedLaunch): Promise<void> {
    if (!this.isCurrent(launch) || launch.retry) return;
    // Codex emits this request directly before turn_completed. Allowing it starts a new turn.
    if (launch.finishPlan && launch.fromPlan &&
        isCodexFamily(launch.provider, this.deps.usageCache?.peekProviderMeta())) {
      const live = await readAgent(launch.handle);
      if (!live) return this.scheduleRetry(launch);
      if (!this.validate(launch, live)) return;
      if (launch.finishPlan && extractActiveTurnId(live)) return this.scheduleRetry(launch);
      const plan = live.pendingPermissions?.find(isCodexPlan);
      if (launch.finishPlan && plan) {
        try {
          await launch.handle.respondToPermission({ requestId: plan.id, response: { behavior: "allow" } });
        } catch {
          return this.scheduleRetry(launch);
        }
      }
    }
    this.stop(launch);
  }

  private async sweep(launch: GuardedLaunch, live: AgentSnapshotLike): Promise<void> {
    if (!this.isCurrent(launch)) return;
    if (launch.ended) return this.checkpoint(launch);
    const saving = this.checkpoint(launch);
    const pending = live.pendingPermissions?.filter(p => p.id && canAnswer(p.kind)) ?? [];
    await Promise.all([saving, ...pending.map(p => this.answer(launch, p.id))]);
  }

  /**
   * Paseo >=0.22.5 blocking pre-broadcast gate:
   * - Never blocks on pending launch creation, checkpoint restore, or Claude ExitPlanMode
   *   (which requires explicit `selectedActionId: "implement_resume"` + plan-exit tracking).
   * - Returns `{ type: "allow" }` for eligible active guarded launches under a tight read-only
   *   budget so ordinary first-turn approvals never flash pending UI or attention alerts.
   */
  async onPermissionBefore(
    { agent, request }: PermissionBeforePayload,
    paseo: Paseo,
    signal?: AbortSignal,
  ): Promise<PluginAgentPermissionDecision> {
    if (!this.isEnabled() || signal?.aborted || !canAnswer(request.kind) || hasNativeModeGuardOptOut(agent)) {
      return { type: "passthrough" };
    }
    if (isCodexPlan(request)) return { type: "passthrough" };

    const launch = this.launches.get(agent.id);
    if (!launch) {
      const intent = this.pendingIntents.get(agent.id);
      if (intent?.action === "upgrade_if_interactive" && !intent.ended) {
        (intent.pending ??= new Set()).add(request.id);
      } else if (agent.metadata?.[PENDING_GUARD] || this.restoring.has(agent.id)) {
        // Never await restore() inside the blocking permission hook (avoids self-deadlock on pendingPermissions).
        void this.restore(agent.id, paseo, request.id).catch(() => {});
      }
      return { type: "passthrough" };
    }
    if (launch.provider !== agent.provider || launch.ended) return { type: "passthrough" };

    const budget = createBoundedSignal(signal, this.deps.hookBudgetMs ?? PERMISSION_HOOK_BUDGET_MS);
    try {
      let providerMeta = this.deps.usageCache?.peekProviderMeta();
      if (
        !isBuiltinOrPrefixedProviderId(launch.provider) &&
        (!providerMeta || !providerMeta.some((entry) => entry.id === launch.provider))
      ) {
        providerMeta =
          (await raceWithAbort(
            this.deps.usageCache?.getProviderMeta(false).catch(() => null) ?? Promise.resolve(null),
            budget.signal,
          )) ?? providerMeta;
      }
      if (budget.signal.aborted || !this.isCurrent(launch) || launch.ended) {
        return { type: "passthrough" };
      }
      const unresolvedCustomProvider =
        !isBuiltinOrPrefixedProviderId(launch.provider) &&
        (!providerMeta || !providerMeta.some((entry) => entry.id === launch.provider));
      const claude = isClaudeFamily(launch.provider, providerMeta);
      const exitPlan = claude && request.kind === "plan" && request.name === "ExitPlanMode";
      // Keep Claude ExitPlanMode on explicit respondToPermission so selectedActionId + plan-exit state stay authoritative.
      if (exitPlan) {
        const timer = setTimeout(() => {
          if (this.isCurrent(launch) && !launch.ended) {
            void this.answer(launch, request.id).catch(() => {});
          }
        }, 0);
        timer.unref?.();
        return { type: "passthrough" };
      }
      if ((claude || unresolvedCustomProvider) && launch.modeApplied) {
        return { type: "passthrough" };
      }

      const live = await raceWithAbort(readAgent(launch.handle), budget.signal);
      if (!live || budget.signal.aborted || !this.isCurrent(launch) || launch.ended) {
        return { type: "passthrough" };
      }
      if (!this.validate(launch, live) || launch.ended) {
        return { type: "passthrough" };
      }
      const existingPending = live.pendingPermissions?.find((p) => p.id === request.id);
      if (existingPending && (!canAnswer(existingPending.kind) || isCodexPlan(existingPending))) {
        return { type: "passthrough" };
      }
      if ((claude || unresolvedCustomProvider) && launch.modeApplied) {
        return { type: "passthrough" };
      }
      const active = extractActiveTurnId(live);
      if (!active || active !== launch.turnId) {
        // Turn snapshot has not caught up yet: let Paseo surface pending and retry asynchronously.
        const timer = setTimeout(() => {
          if (this.isCurrent(launch) && !launch.ended) {
            void this.answer(launch, request.id).catch(() => {});
          }
        }, 0);
        timer.unref?.();
        return { type: "passthrough" };
      }
      if (budget.signal.aborted || !this.isCurrent(launch) || launch.ended) {
        return { type: "passthrough" };
      }
      return { type: "allow" };
    } finally {
      budget.dispose();
    }
  }

  /**
   * Event-driven post-broadcast trigger (Paseo >=0.22.5 `agent_permission_request`):
   * handles requests that intentionally passed through `agent.permission.before` (such as
   * Claude `ExitPlanMode`, pending-intent launches, restoring sessions, or requests delayed
   * behind another plugin's permission hook) once they actually land in `pendingPermissions`.
   */
  onPermissionSurfaced(agentId: string, requestId: string, paseo: Paseo): void {
    if (!this.isEnabled() || !agentId || !requestId) return;
    const launch = this.launches.get(agentId);
    if (launch) {
      if (!launch.ended && this.isCurrent(launch)) {
        void this.answer(launch, requestId).catch(() => {});
      }
      return;
    }
    const intent = this.pendingIntents.get(agentId);
    if (intent?.action === "upgrade_if_interactive" && !intent.ended) {
      (intent.pending ??= new Set()).add(requestId);
      return;
    }
    if (this.restoring.has(agentId)) {
      void this.restore(agentId, paseo, requestId).catch(() => {});
    }
  }

  private async answer(launch: GuardedLaunch, requestId: string): Promise<void> {
    if (launch.ended || !this.isCurrent(launch) || launch.responding.has(requestId)) return;
    launch.responding.add(requestId);
    try {
      for (const ms of [0, ...RETRY_MS]) {
        if (ms) await delay(ms);
        if (launch.ended || !this.isCurrent(launch)) return;
        const live = await readAgent(launch.handle);
        if (!live) continue;
        if (!this.validate(launch, live) || launch.ended) return;
        const active = extractActiveTurnId(live);
        if (!active || active !== launch.turnId) continue;
        const pending = live.pendingPermissions?.find(p => p.id === requestId);
        if (!pending) {
          // A hook can arrive before the corresponding snapshot update.
          if (ms < RETRY_MS[1]) continue;
          return;
        }
        if (!canAnswer(pending.kind) || isCodexPlan(pending)) return;
        let providerMeta = this.deps.usageCache?.peekProviderMeta();
        if (
          !isBuiltinOrPrefixedProviderId(launch.provider) &&
          (!providerMeta || !providerMeta.some((entry) => entry.id === launch.provider))
        ) {
          providerMeta =
            (await this.deps.usageCache?.getProviderMeta(false).catch(() => null)) ?? providerMeta;
        }
        const unresolvedCustomProvider =
          !isBuiltinOrPrefixedProviderId(launch.provider) &&
          (!providerMeta || !providerMeta.some((entry) => entry.id === launch.provider));
        const claude = isClaudeFamily(launch.provider, providerMeta);
        const exitPlan = claude && pending.kind === "plan" && pending.name === "ExitPlanMode";
        // In Bypass, Claude forwards explicit user/organization rules and hooks to the user;
        // fail closed if a custom non-prefixed provider's family cannot yet be confirmed.
        if ((claude || unresolvedCustomProvider) && launch.modeApplied && !(exitPlan && launch.fromModeId === "plan")) {
          return;
        }
        if (this.deps.tryClaimRequest && !this.deps.tryClaimRequest(launch.agentId, requestId)) {
          return;
        }
        if (exitPlan) launch.exitingPlan = true;
        try {
          await launch.handle.respondToPermission({
            requestId,
            response: {
              behavior: "allow",
              ...(exitPlan && launch.modeApplied ? { selectedActionId: "implement_resume" } : {}),
            },
          });
          if (exitPlan && this.isCurrent(launch) && !launch.modeApplied) {
            launch.awaitingPlanExit = !launch.planExited;
            launch.saved = undefined;
            const after = await readAgent(launch.handle);
            if (!after || this.validate(launch, after)) await this.checkpoint(launch);
          }
          return;
        } catch (error) {
          this.deps.releaseClaimedRequest?.(launch.agentId, requestId);
          if (ms === RETRY_MS.at(-1)) {
            console.warn("[smart-router:native-mode-guard] pending permission failed", launch.agentId, error);
          }
        } finally {
          if (exitPlan) launch.exitingPlan = false;
        }
      }
    } finally {
      launch.responding.delete(requestId);
    }
  }

  onTurnBefore(agentId: string, turnId: string | null): void {
    if (!turnId) return;
    const intent = this.pendingIntents.get(agentId);
    if (intent) intent.firstTurnId ??= turnId;
    const loading = this.restoring.get(agentId);
    if (loading?.endedTurn && loading.endedTurn !== turnId) loading.endedTurn = null;
    const launch = this.launches.get(agentId);
    if (!launch) return;
    launch.turnId ??= turnId;
    if (launch.turnId !== turnId) {
      launch.ended = true;
      launch.finishPlan = false;
    } else if (!launch.ended) void this.checkpoint(launch);
  }

  async onTurnAfter(agentId: string, turnId?: string | null): Promise<void> {
    const intent = this.pendingIntents.get(agentId);
    if (intent && (!intent.firstTurnId || !turnId || intent.firstTurnId === turnId)) intent.ended = true;
    const launch = this.launches.get(agentId);
    if (!launch) {
      const loading = this.restoring.get(agentId);
      if (loading) loading.endedTurn = turnId ?? null;
      return;
    }
    if (!launch.ended && launch.turnId && turnId && launch.turnId !== turnId) return;
    if (!launch.ended && turnId && launch.turnId === turnId) launch.finishPlan = true;
    launch.ended = true;
    clearTimeout(launch.retry);
    launch.retry = undefined;
    launch.failures = 0;
    await launch.running;
    await this.retryIdle(launch);
  }

  // Startup and a permission hook may observe the same checkpoint in either order.
  private restore(id: string, paseo: Paseo, requestId?: string): Promise<void> {
    const existing = this.restoring.get(id);
    if (existing) {
      if (requestId) existing.pending.add(requestId);
      return existing.done;
    }
    const loading: RestoringLaunch = {
      pending: new Set(requestId ? [requestId] : []),
      done: Promise.resolve().then(() => this.restoreLaunch(id, paseo, loading)).finally(() => {
        if (this.restoring.get(id) === loading) this.restoring.delete(id);
      }),
    };
    this.restoring.set(id, loading);
    return loading.done;
  }

  private async restoreLaunch(id: string, paseo: Paseo, loading: RestoringLaunch): Promise<void> {
    const handle = paseo.agents.ref(id);
    let live = await readAgent(handle);
    for (const ms of RETRY_MS) {
      if (live || this.restoring.get(id) !== loading) break;
      await delay(ms);
      live = await readAgent(handle);
    }
    if (!live || this.restoring.get(id) !== loading || !this.isEnabled() ||
        this.launches.has(id) || this.pendingIntents.has(id)) return;
    const parsed = checkpointSchema.safeParse(live.metadata?.[PENDING_GUARD]);
    const retire = () => handle.setMetadata({ [PENDING_GUARD]: null }).catch(() => {});
    if (!parsed.success || parsed.data.agentId !== id) {
      if (live.metadata?.[PENDING_GUARD] != null) await retire();
      return;
    }
    const record = parsed.data;
    const resolved = this.resolve({
      ...live, currentModeId: record.fromModeId, options: { plan_mode: record.fromPlan },
    });
    if (!resolved.changed || resolved.modeId !== record.toModeId ||
        !matchesDispatch(live, record.provider)) {
      await retire();
      return;
    }
    const active = extractActiveTurnId(live);
    const ended = loading.endedTurn !== undefined;
    const launch = this.track(record, handle, ended || !active || active !== record.turnId);
    launch.finishPlan = Boolean(record.turnId && loading.endedTurn === record.turnId);
    launch.saved = record.turnId;
    if (!this.validate(launch, live)) return;
    if (!active || ended) return this.retryIdle(launch);
    await Promise.all([
      this.sweep(launch, live),
      ...Array.from(loading.pending, requestId => this.answer(launch, requestId)),
    ]);
  }

  async recover(paseo: Paseo): Promise<void> {
    this.suspended.clear();
    const generation = this.generation;
    let cursor: string | undefined;
    do {
      const page = await paseo.agents.list({ includeBackground: true, page: { limit: 100, cursor } });
      if (generation !== this.generation || !this.isEnabled()) return;
      await Promise.all(page.entries.map(({ agent }) => {
        if (agent.metadata?.[PENDING_GUARD] && !this.launches.has(agent.id)) {
          return this.restore(agent.id, paseo);
        }
      }));
      cursor = page.pageInfo?.hasMore ? page.pageInfo.nextCursor ?? undefined : undefined;
    } while (cursor && generation === this.generation && this.isEnabled());
  }

  onAgentEnded(agentId: string): void {
    this.restoring.delete(agentId);
    this.discardIntent(agentId);
    const launch = this.launches.get(agentId);
    if (launch) this.stop(launch);
  }

  reset(clearCheckpoints = true): void {
    this.generation++;
    this.restoring.clear();
    for (const id of this.pendingIntents.keys()) this.discardIntent(id);
    for (const launch of this.launches.values()) {
      if (launch.saved !== undefined) this.suspended.set(launch.agentId, launch.handle);
      this.stop(launch, false);
    }
    if (!clearCheckpoints) return;
    if (!this.disposed) {
      for (const handle of this.suspended.values()) {
        void handle.setMetadata({ [PENDING_GUARD]: null }).catch(() => {});
      }
    }
    this.suspended.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
  }
}
