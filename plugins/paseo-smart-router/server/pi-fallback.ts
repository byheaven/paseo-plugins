import { appliesToModel, isMonthlyAllowanceError, ultraMonthlyWindow } from "../shared/omp-quota";
import { randomBytes } from "node:crypto";
import type { PluginHandlerContext, PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { isHiddenHelperAgent, residentBot } from "../shared/bot-identity";
import { isCompactionTurn } from "../shared/compaction";
import {
  checkErrorRetryEligibility,
  ERROR_RETRY_MAX_ATTEMPTS,
  hasPendingUserInput,
} from "../shared/error-retry";
import {
  ANTIGRAVITY_FALLBACK_PROVIDERS,
  LEGACY_PI_FALLBACK_METADATA_KEY,
  PI_FALLBACK_COOLDOWN_MS,
  PI_FALLBACK_MESSAGE_PREFIX,
  PI_FALLBACK_METADATA_KEY,
  buildPiFallbackPrompt,
  detectPiGoogleUltraFallback,
  isPiGoogleUltraSession,
  mapPiGoogleUltraToAntigravity,
  parsePiFallbackRecord,
  selectAntigravityFallbackTarget,
  type PiFallbackRecord,
  type PiFallbackReason,
} from "../shared/pi-fallback";
import {
  AUTO_RESUME_METADATA_KEY,
  LEGACY_AUTO_RESUME_METADATA_KEY,
  ERROR_ACK_AT_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  SMART_ROUTER_ROUTE_METADATA_KEY,
  hasNoCreditsBurnOptOut,
  parseRouteProvenance,
} from "../shared/route-metadata";
import { resolveProviderSwitchMode } from "../shared/mode-mapping";
import { DEFAULT_SMART_ROUTER_CONFIG, type SmartRouterConfig } from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { reportBlockedStop } from "./blocked-stop";
import type { FailureReporter } from "./failure-reporter";
import type { CooldownStore } from "./cooldown-store";
import type { DecisionLogStore } from "./decision-log";
import { verifyStrictSlotAdmission } from "./route-hook";
import { switchAgentProviderInPlace, type ProviderSwitchParams } from "./provider-switch";
import {
  commitRecoverySwitch,
  defaultAgentRecoveryLock,
  hasExceededRecoverySwitchBudget,
  inspectStopTurnSafety,
  stopTurnPosition,
  releaseRecoverySwitchIfUnchanged,
  reserveRecoverySwitch,
  type AgentRecoveryLock,
} from "./recovery-switches";
import {
  agentModel,
  isEnded,
  isSameWorkspaceChild,
  refreshForRecovery,
  timeMs,
  type ResumeAgent,
} from "./resume-lifecycle";
import { readLocalDisabledProviders, type SmartRouterUsageCache } from "./usage-cache";

type Paseo = PluginHandlerContext["paseo"];

function extractTurnErrorTexts(entries: readonly unknown[], turnId: string | null): {
  errorMessages: string[];
  closingAssistantText: string;
} {
  const errorMessages: string[] = [];
  let closingAssistantText = "";

  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as { turnId?: string | null; item?: Record<string, unknown> };
    if (turnId && row.turnId && row.turnId !== turnId) continue;
    const item = row.item;
    if (!item || typeof item !== "object") continue;
    if (item.type === "error" && typeof item.message === "string" && item.message.trim()) {
      errorMessages.push(item.message.trim());
    } else if (
      item.type === "notification" &&
      item.level !== "info" &&
      typeof item.message === "string" &&
      item.message.trim()
    ) {
      errorMessages.push(item.message.trim());
    } else if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
      closingAssistantText = item.text.trim();
    }
  }

  return { errorMessages, closingAssistantText };
}

async function isEligibleForPiFallback(
  paseo: Paseo, agent: ResumeAgent, reason: PiFallbackReason, monthly = false,
): Promise<boolean> {
  if (isEnded(agent)) return false;
  if (agent.provider === "omp" && (reason === "oauth_expired" || monthly)) {
    // Account-wide stops affect background work and children too.
    const { internal, metadata, labels } = agent;
    return !isHiddenHelperAgent({ internal, metadata, labels }) && !hasPendingUserInput(agent);
  }
  const isBot = residentBot(agent) !== null;
  let workspaceBackground = false;
  if (!isBot && agent.workspaceId) {
    const workspace = await paseo.workspaces.ref(agent.workspaceId).refresh().catch(() => null);
    if (!workspace) return false;
    workspaceBackground = workspace.background === true;
  }
  const sameWorkspaceChild = await isSameWorkspaceChild(paseo, agent);
  return checkErrorRetryEligibility({
    agent: {
      ...agent,
      parentAgentId: sameWorkspaceChild ? (agent.labels?.["paseo.parent-agent-id"] ?? "child") : null,
    },
    workspaceBackground,
  }).eligible;
}

export interface PiFallbackCoordinatorDeps {
  now?: () => number;
  getConfig?: () => SmartRouterConfig;
  isSettingsUsable?: () => boolean;
  recoveryLock?: AgentRecoveryLock;
  reporter?: FailureReporter;
  usageCache?: SmartRouterUsageCache;
  cooldownStore?: CooldownStore;
  decisionLog?: DecisionLogStore;
  probeUsage?: (paseo: Paseo, options?: { forceRefresh?: boolean }) => Promise<NormalizedUsageReport[]>;
  readDisabledProviders?: () => Promise<ReadonlySet<string>>;
  checkAntigravityNoCredits?: (providerId: string) => Promise<boolean>;
  switchProvider?: (params: ProviderSwitchParams) => Promise<void>;
  onFallbackApplied?: (agentId: string, record: PiFallbackRecord, paseo: Paseo) => void;
}

export class PiFallbackCoordinator {
  private readonly recoveryLock: AgentRecoveryLock;

  constructor(private readonly deps?: PiFallbackCoordinatorDeps) {
    this.recoveryLock = deps?.recoveryLock ?? defaultAgentRecoveryLock;
  }

  private nowMs(): number {
    return this.deps?.now ? this.deps.now() : Date.now();
  }

  private isUsable(): boolean {
    return this.deps?.isSettingsUsable ? this.deps.isSettingsUsable() : true;
  }

  private serialize<T>(agentId: string, work: () => Promise<T>): Promise<T> {
    return this.recoveryLock.run(agentId, work);
  }

  async onTurnAfter(
    event: { agent: PluginHookAgent; outcome: PluginTurnOutcome; turnId: string | null },
    paseo: Paseo,
  ): Promise<{ handled: boolean }> {
    if (event.agent.provider !== "pi" && event.agent.provider !== "omp") return { handled: false };
    if (!this.isUsable()) return { handled: false };
    return this.serialize(event.agent.id, async () => {
      if (!this.isUsable()) return { handled: false };
      const handle = paseo.agents.ref(event.agent.id);
      const snapshot = await refreshForRecovery(handle);
      if (!snapshot) return { handled: false };

      const currentModel = agentModel(snapshot);
      if (!isPiGoogleUltraSession(snapshot.provider, currentModel) || !currentModel) {
        return { handled: false };
      }

      const currentCutoffPct = (this.deps?.getConfig?.() ?? DEFAULT_SMART_ROUTER_CONFIG).policy.weeklyCutoffPct;
      const primaryMonthly = event.agent.provider === "omp" && snapshot.provider === "omp" &&
        event.outcome.kind === "failed" && isMonthlyAllowanceError(event.outcome.error?.message ?? "");
      if (primaryMonthly) {
        await this.deps?.cooldownStore?.observeOmpQuota(
          this.deps.usageCache?.peekReports() ?? [],
          this.nowMs(),
          true,
          currentCutoffPct,
        );
      }
      const page = await handle.timeline
        .refetch({ direction: "tail", limit: 1, wholeTurns: true })
        .catch(() => null);
      const entries = Array.isArray(page?.entries) ? page.entries : [];
      const lastUserIndex = entries.findLastIndex((row) => row.item.type === "user_message");
      const latestTurnId = entries[lastUserIndex]?.turnId;
      const effectiveTurnId = event.turnId ?? latestTurnId ?? null;
      const position = stopTurnPosition(entries, effectiveTurnId, snapshot);
      if (position === "superseded") return { handled: false };

      const compactionTurn = isCompactionTurn(entries, effectiveTurnId);
      const { errorMessages, closingAssistantText } = extractTurnErrorTexts(entries, effectiveTurnId);
      const nowMs = this.nowMs();

      const detected = detectPiGoogleUltraFallback({
        outcome: event.outcome,
        errorMessages,
        closingAssistantText,
        isCompactionTurn: compactionTurn,
        nowMs,
      });
      if (!detected) return { handled: false };

      if (snapshot.provider !== event.agent.provider) return { handled: false };
      const isQuotaStop = detected.reason === "quota_exhausted";
      const ompQuota = snapshot.provider === "omp" && isQuotaStop;
      const monthlyError = ompQuota && [detected.message, ...errorMessages].some(isMonthlyAllowanceError);
      if (monthlyError && !primaryMonthly) {
        await this.deps?.cooldownStore?.observeOmpQuota(
          this.deps.usageCache?.peekReports() ?? [],
          nowMs,
          true,
          currentCutoffPct,
        );
      }
      if (snapshot.activeTurn && snapshot.activeTurn.turnId !== effectiveTurnId) {
        return { handled: false };
      }

      const prior =
        parsePiFallbackRecord(snapshot.metadata?.[PI_FALLBACK_METADATA_KEY]) ??
        parsePiFallbackRecord(snapshot.metadata?.[LEGACY_PI_FALLBACK_METADATA_KEY]);
      if (prior) {
        if (effectiveTurnId && prior.turnId === effectiveTurnId) return { handled: true };
        if (nowMs - timeMs(prior.at) < PI_FALLBACK_COOLDOWN_MS) return { handled: false };
      }
      if (hasExceededRecoverySwitchBudget(snapshot.metadata, nowMs)) {
        return { handled: false };
      }

      const block = await inspectStopTurnSafety({ handle, stopTurnId: effectiveTurnId, initialPage: page });
      if (position === "unlocated" && (!block.blocked || block.cause === "tool")) return { handled: false };
      if (block.blocked) {
        // Quota stops belong to AutoResume, which also retires the matching wait job.
        if (isQuotaStop || !this.deps?.reporter) return { handled: false };
        await reportBlockedStop({
          reporter: this.deps.reporter, paseo, snapshot, block, turnId: effectiveTurnId,
          error: detected.message, attempts: 0, maxAttempts: ERROR_RETRY_MAX_ATTEMPTS,
          nowMs: () => this.nowMs(), notifyDirectly: event.outcome.kind !== "failed",
          rules: this.deps.getConfig?.().botHandoff.botRules, enabled: () => this.isUsable(),
        });
        return { handled: true };
      }

      const mapped = mapPiGoogleUltraToAntigravity(
        currentModel,
        (snapshot as { thinkingOptionId?: string | null }).thinkingOptionId ?? null,
      );

      // A generic 429 can be the first sign of a new monthly stop, even with a warm cache.
      const cache = this.deps?.usageCache;
      const forceRefresh = ompQuota && !monthlyError &&
        !ultraMonthlyWindow(cache?.peekReports() ?? [], nowMs, currentCutoffPct)?.exhausted;
      const query = {
        forceRefresh, requireFresh: true, waitBudgetMs: 7_500,
        antigravityProviders: ANTIGRAVITY_FALLBACK_PROVIDERS,
      };
      const probeReports = this.deps?.probeUsage
        ? this.deps.probeUsage(paseo, query)
        : cache
          ? cache.getUsageSnapshotForCreateHook(paseo, query).then(snapshot => snapshot.reports)
          : Promise.resolve([]);

      const [reports, hostDisabled, hostProviders, providerMeta] = await Promise.all([
        probeReports.catch(() => []),
        (this.deps?.readDisabledProviders ?? readLocalDisabledProviders)().catch(() => null),
        cache?.getHostProviders(paseo, { forceRefresh: true }).catch(() => null),
        cache?.getProviderMeta(true).catch(() => null),
      ]);

      // Read live policy and reconciled cooldowns AFTER async probes settle so raising
      // `weeklyCutoffPct` mid-probe clears threshold cooldowns before judging exhaustion.
      const postProbeNowMs = this.nowMs();
      const liveCutoffPct = (this.deps?.getConfig?.() ?? DEFAULT_SMART_ROUTER_CONFIG).policy.weeklyCutoffPct;
      if (this.deps?.cooldownStore) {
        await this.deps.cooldownStore.reconcileOmpThresholdCooldown(liveCutoffPct, postProbeNowMs).catch(() => {});
      }
      const cooldowns = this.deps?.cooldownStore
        ? await this.deps.cooldownStore.listActive(postProbeNowMs).catch(() => null)
        : [];

      const monthly = monthlyError || (ompQuota && (ultraMonthlyWindow(reports, postProbeNowMs, liveCutoffPct)?.exhausted === true ||
        cooldowns?.some(c => c.provider === "omp" && c.scope === "google-ai-ultra")));
      if (monthly) await this.deps?.cooldownStore?.observeOmpQuota(reports, postProbeNowMs, monthlyError, liveCutoffPct);

      // Non-monthly renewable 429s on both Pi and OMP belong to the unified AutoResume state
      // machine rather than bypassing per-route `wait_only` or unified wait thresholds (F11).
      if (isQuotaStop && !monthly) return { handled: false };

      if (!this.isUsable()) return { handled: false };
      if (!hostDisabled || !cooldowns || hostProviders?.catalogSource !== "snapshot" ||
          !providerMeta || cache?.peekProviderMetaUnavailable()) return { handled: false };
      // The turn or permission mode can change while provider probes are outstanding.
      const fresh = await refreshForRecovery(handle);
      if (!fresh || fresh.provider !== snapshot.provider || agentModel(fresh) !== currentModel ||
          fresh.lastUserMessageAt !== snapshot.lastUserMessageAt ||
          (fresh.activeTurn && fresh.activeTurn.turnId !== effectiveTurnId) ||
          hasExceededRecoverySwitchBudget(fresh.metadata, this.nowMs()) ||
          !(await isEligibleForPiFallback(paseo, fresh, detected.reason, monthly))) {
        return { handled: false };
      }
      const config = this.deps?.getConfig?.() ?? DEFAULT_SMART_ROUTER_CONFIG;
      if (!config.recovery.enabled || !config.recovery.piFallbackEnabled) {
        return { handled: false };
      }
      const existingRoute = parseRouteProvenance(fresh.metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY]);
      const configuredRoute = existingRoute
        ? config.routes.find((r) => r.id === existingRoute.routeId) ?? null
        : null;
      // On `wait_only` routes, monthly exhaustion escalates to Bot with `noAutoDowngrade` via
      // AutoResume instead of auto-downgrading here (F11).
      if (monthly && configuredRoute?.failoverPolicy?.mode === "wait_only") {
        return { handled: false };
      }
      // If a session is route-bound, restrict strictly to enabled candidates in that route; if
      // the route was deleted, fail closed rather than searching the entire host catalog (F11).
      const scopedCatalog = existingRoute
        ? configuredRoute
          ? hostProviders.catalog.filter((entry) =>
              configuredRoute.candidates.some(
                (c) => c.enabled !== false && c.provider === entry.id && c.model === mapped.model,
              ),
            )
          : []
        : hostProviders.catalog;
      const strictNoCreditsBurn = hasNoCreditsBurnOptOut(snapshot.metadata, snapshot.labels) ||
        hasNoCreditsBurnOptOut(fresh.metadata, fresh.labels);
      const admission = { ...this.deps, getConfig: () => this.deps?.getConfig?.() ?? DEFAULT_SMART_ROUTER_CONFIG };
      const disabledProviders = new Set([
        ...hostDisabled, ...hostProviders.disabledProviders,
        ...cooldowns.filter(c => appliesToModel(c, c.provider, mapped.model)).map(c => c.provider),
      ]);
      const select = () => selectAntigravityFallbackTarget({
        ...mapped, reports, config, catalog: scopedCatalog, providerMeta, disabledProviders,
        admission: {
          strictNoCreditsBurn,
          knownProtectedProviders: cache?.peekKnownProtectedProviders(),
          knownCreditsProviders: cache?.peekKnownCreditsProviders(),
          revokedCreditsProviders: cache?.peekRevokedCreditsBurnProviders(),
        },
        nowMs: this.nowMs(),
      });
      let target = select();
      while (target) {
        const check = await verifyStrictSlotAdmission(
          fresh, { provider: target.id, model: mapped.model }, admission, { required: strictNoCreditsBurn },
        );
        if (check.admitted) break;
        disabledProviders.add(target.id);
        target = select();
      }
      // Pi has no selectable modes. Start attended there, and reject missing OMP permissions.
      const sourceMode = fresh.currentModeId?.trim() || (fresh.provider === "pi" ? "default" : null);
      if (!target || !sourceMode) return { handled: false };
      const safeMode = resolveProviderSwitchMode({
        source: { ...fresh, currentModeId: sourceMode },
        guardEnabled: config.policy.nativeUnattendedModeGuard,
        nowMs,
        targetProvider: target.id,
        targetProviderModes: target.modes,
        providerMeta,
      });
      if (!safeMode?.modeId || !target.modes.some(m => m.id === safeMode.modeId)) {
        return { handled: false };
      }

      const nowIso = new Date(nowMs).toISOString();
      const messageId = `${PI_FALLBACK_MESSAGE_PREFIX}${nowMs.toString(36)}-${randomBytes(3).toString("hex")}`;
      const sourceProvider = snapshot.provider;
      const sourceLabel = sourceProvider === "omp" ? "OMP" : "Pi";
      const prompt = buildPiFallbackPrompt({
        reason: detected.reason,
        targetProvider: target.id,
        targetModel: mapped.model,
        sourceProvider,
      });

      const record: PiFallbackRecord = {
        at: nowIso,
        turnId: effectiveTurnId,
        reason: detected.reason,
        fromModel: currentModel,
        toProvider: target.id,
        toModel: mapped.model,
      };

      const reservation = await reserveRecoverySwitch({
        handle,
        metadata: fresh.metadata,
        trigger: "pi_fallback",
        fromProvider: sourceProvider,
        fromModel: currentModel,
        toProvider: target.id,
        toModel: mapped.model,
        nowMs,
      });

      try {
        const check = await verifyStrictSlotAdmission(
          fresh, { provider: target.id, model: mapped.model }, admission, { handle, required: strictNoCreditsBurn },
        );
        if (!check.admitted) {
          await releaseRecoverySwitchIfUnchanged({ handle, switchId: reservation.id, expectedFromProvider: sourceProvider });
          return { handled: false };
        }
        await (this.deps?.switchProvider ?? switchAgentProviderInPlace)({
          agentId: snapshot.id,
          provider: target.id,
          model: mapped.model,
          modeId: safeMode.modeId,
          thinkingOptionId: mapped.thinkingOptionId,
          ...(safeMode.extraProviderOptions && Object.keys(safeMode.extraProviderOptions).length > 0
            ? { providerOptions: safeMode.extraProviderOptions }
            : {}),
          text: prompt,
          messageId,
        });
      } catch (error) {
        await releaseRecoverySwitchIfUnchanged({
          handle,
          switchId: reservation.id,
          expectedFromProvider: sourceProvider,
        });
        console.warn("[smart-router:pi-fallback] provider switch failed", snapshot.id, error);
        return { handled: false };
      }

      const metaPatch: Record<string, JsonValue> = {
        ...safeMode.guardPatch,
        ...(monthly ? { [AUTO_RESUME_METADATA_KEY]: null, [LEGACY_AUTO_RESUME_METADATA_KEY]: null } : {}),
        [PI_FALLBACK_METADATA_KEY]: record as unknown as JsonValue,
        [LEGACY_PI_FALLBACK_METADATA_KEY]: null,
        [LAST_ERROR_METADATA_KEY]: null,
        [ERROR_ACK_AT_METADATA_KEY]: nowIso,
      };

      if (existingRoute) {
        // Preserve creation-time provenance fields immutably; append fallback event to switches.
        const updatedRoute = {
          ...existingRoute,
          switches: [
            ...existingRoute.switches,
            {
              at: nowIso,
              fromProvider: sourceProvider,
              fromModel: currentModel,
              toProvider: target.id,
              toModel: mapped.model,
              reason:
                detected.reason === "oauth_expired"
                  ? `${sourceLabel} OAuth 过期`
                  : `${sourceLabel} 月度配额耗尽`,
              trigger: "pi_fallback" as const,
            },
          ].slice(-10),
        };
        metaPatch[SMART_ROUTER_ROUTE_METADATA_KEY] = updatedRoute as unknown as JsonValue;
      }

      await commitRecoverySwitch({
        handle,
        switchId: reservation.id,
        fallbackRecords: reservation.records,
        extraPatch: metaPatch,
      }).catch(() => {});

      void this.deps?.decisionLog?.append({
        at: nowIso,
        kind: "pi_fallback",
        routeId: existingRoute?.routeId ?? null,
        routeName: existingRoute?.routeName ?? null,
        agentId: snapshot.id,
        agentTitle: snapshot.title ?? null,
        provider: target.id,
        model: mapped.model,
        thinkingOptionId: mapped.thinkingOptionId,
        serviceTier: null,
        tier: null,
        reason: "mid_session_failover",
        reasonSummary:
          detected.reason === "oauth_expired"
            ? `${sourceLabel} google-ai-ultra OAuth 过期，原地回退至 Antigravity`
            : `${sourceLabel} google-ai-ultra 额度耗尽，原地回退至 Antigravity`,
        quotaSummary: null,
        fromProvider: sourceProvider,
        fromModel: currentModel,
      });

      this.deps?.onFallbackApplied?.(snapshot.id, record, paseo);
      return { handled: true };
    });
  }
}
