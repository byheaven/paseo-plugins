import { isMonthlyAllowanceError, ultraMonthlyWindow } from "../shared/omp-quota";
import { randomBytes } from "node:crypto";
import type { PluginHandlerContext, PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { isHiddenHelperAgent, residentBot } from "../shared/bot-identity";
import { isCompactionTurn } from "../shared/compaction";
import {
  checkErrorRetryEligibility,
  detectUnsettledHighRiskTool,
  hasPendingUserInput,
  type TimelineToolRowLike,
} from "../shared/error-retry";
import {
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
  parseRouteProvenance,
} from "../shared/route-metadata";
import { resolveProviderSwitchMode } from "../shared/mode-mapping";
import { isFamilyDisabled } from "../shared/provider-family";
import type { SmartRouterConfig } from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import type { CooldownStore } from "./cooldown-store";
import type { DecisionLogStore } from "./decision-log";
import { switchAgentProviderInPlace, type ProviderSwitchParams } from "./provider-switch";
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
  usageCache?: SmartRouterUsageCache;
  cooldownStore?: CooldownStore;
  decisionLog?: DecisionLogStore;
  probeUsage?: (paseo: Paseo, options?: { forceRefresh?: boolean }) => Promise<NormalizedUsageReport[]>;
  readDisabledProviders?: () => Promise<ReadonlySet<string>>;
  switchProvider?: (params: ProviderSwitchParams) => Promise<void>;
  onFallbackApplied?: (agentId: string, record: PiFallbackRecord, paseo: Paseo) => void;
}

export class PiFallbackCoordinator {
  private readonly agentLocks = new Map<string, Promise<void>>();

  constructor(private readonly deps?: PiFallbackCoordinatorDeps) {}

  private nowMs(): number {
    return this.deps?.now ? this.deps.now() : Date.now();
  }

  private serialize<T>(agentId: string, work: () => Promise<T>): Promise<T> {
    const result = (this.agentLocks.get(agentId) ?? Promise.resolve()).then(work);
    const tail = result.then(
      () => {},
      () => {},
    );
    this.agentLocks.set(agentId, tail);
    void tail.then(() => {
      if (this.agentLocks.get(agentId) === tail) this.agentLocks.delete(agentId);
    });
    return result;
  }

  async onTurnAfter(
    event: { agent: PluginHookAgent; outcome: PluginTurnOutcome; turnId: string | null },
    paseo: Paseo,
  ): Promise<{ handled: boolean }> {
    if (event.agent.provider !== "pi" && event.agent.provider !== "omp") return { handled: false };
    return this.serialize(event.agent.id, async () => {
      const handle = paseo.agents.ref(event.agent.id);
      const snapshot = await refreshForRecovery(handle);
      if (!snapshot) return { handled: false };

      const currentModel = agentModel(snapshot);
      if (!isPiGoogleUltraSession(snapshot.provider, currentModel) || !currentModel) {
        return { handled: false };
      }

      const primaryMonthly = event.agent.provider === "omp" && snapshot.provider === "omp" &&
        event.outcome.kind === "failed" && isMonthlyAllowanceError(event.outcome.error?.message ?? "");
      if (primaryMonthly) {
        await this.deps?.cooldownStore?.observeOmpQuota(this.deps.usageCache?.peekReports() ?? [], this.nowMs(), true);
      }
      const page = await handle.timeline
        .refetch({ direction: "tail", limit: 1, wholeTurns: true })
        .catch(() => null);
      const entries = Array.isArray(page?.entries) ? page.entries : [];
      const lastUserIndex = entries.findLastIndex((row) => row.item.type === "user_message");
      const latestTurnId = entries[lastUserIndex]?.turnId;
      if (!page || (event.turnId && latestTurnId && event.turnId !== latestTurnId)) {
        return { handled: false };
      }
      const effectiveTurnId = event.turnId ?? latestTurnId ?? null;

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
      const ompQuota = snapshot.provider === "omp" && detected.reason === "quota_exhausted";
      const monthlyError = ompQuota && [detected.message, ...errorMessages].some(isMonthlyAllowanceError);
      if (monthlyError && !primaryMonthly) {
        await this.deps?.cooldownStore?.observeOmpQuota(this.deps.usageCache?.peekReports() ?? [], nowMs, true);
      }
      if (
        page.gap || page.error || page.staleCursor ||
        (snapshot.activeTurn && snapshot.activeTurn.turnId !== effectiveTurnId)
      ) {
        return { handled: false };
      }

      const prior =
        parsePiFallbackRecord(snapshot.metadata?.[PI_FALLBACK_METADATA_KEY]) ??
        parsePiFallbackRecord(snapshot.metadata?.[LEGACY_PI_FALLBACK_METADATA_KEY]);
      if (prior) {
        if (effectiveTurnId && prior.turnId === effectiveTurnId) return { handled: true };
        if (nowMs - timeMs(prior.at) < PI_FALLBACK_COOLDOWN_MS) return { handled: false };
      }

      const sideEffect = detectUnsettledHighRiskTool(
        entries as unknown as readonly TimelineToolRowLike[],
        effectiveTurnId,
      );
      if (sideEffect.blocked) return { handled: false };

      const mapped = mapPiGoogleUltraToAntigravity(
        currentModel,
        (snapshot as { thinkingOptionId?: string | null }).thinkingOptionId ?? null,
      );

      // A generic 429 can be the first sign of a new monthly stop, even with a warm cache.
      const cache = this.deps?.usageCache;
      const forceRefresh = ompQuota && !monthlyError &&
        !ultraMonthlyWindow(cache?.peekReports() ?? [], nowMs)?.exhausted;
      const probeReports = this.deps?.probeUsage
        ? this.deps.probeUsage(paseo, { forceRefresh })
        : cache
          ? cache.getUsageSnapshotForCreateHook(paseo, {
              forceRefresh, requireFresh: forceRefresh, waitBudgetMs: forceRefresh ? 7_500 : undefined,
            }).then(snapshot => snapshot.reports)
          : Promise.resolve([]);

      const [reports, hostDisabled, cooldowns] = await Promise.all([
        probeReports.catch(() => []),
        (this.deps?.readDisabledProviders ?? readLocalDisabledProviders)().catch(
          () => new Set<string>(),
        ),
        this.deps?.cooldownStore
          ? this.deps.cooldownStore.listActive(nowMs).catch(() => [])
          : Promise.resolve([]),
      ]);

      const monthly = monthlyError || (ompQuota && (ultraMonthlyWindow(reports, nowMs)?.exhausted === true ||
        cooldowns.some(c => c.provider === "omp" && c.scope === "google-ai-ultra")));
      if (monthly) await this.deps?.cooldownStore?.observeOmpQuota(reports, nowMs, monthlyError);

      const config = this.deps?.getConfig?.();
      if (isFamilyDisabled("better-paseo-antigravity", config?.cluster.disabledFamilies)) {
        return { handled: false };
      }

      const blockedProviders = new Set<string>(hostDisabled);
      const controls = config?.providerControls ?? {};
      for (const [providerId, ctrl] of Object.entries(controls)) {
        if (ctrl.paused) blockedProviders.add(providerId);
      }
      for (const c of cooldowns) {
        blockedProviders.add(c.provider);
      }

      const target = selectAntigravityFallbackTarget({
        model: mapped.model,
        reports,
        disabledProviders: blockedProviders,
        nowMs,
      });
      if (!target) return { handled: false };

      const targetReport = reports.find((r) => r.sourceId === target.provider);
      if (targetReport && targetReport.status !== "available") {
        return { handled: false };
      }

      const [providerMeta, hostProviders] = await Promise.all([
        this.deps?.usageCache ? this.deps.usageCache.getProviderMeta().catch(() => []) : Promise.resolve([]),
        this.deps?.usageCache ? this.deps.usageCache.getHostProviders(paseo).catch(() => null) : Promise.resolve(null),
      ]);
      const targetCatalog = hostProviders?.catalog.find((c) => c.id === target.provider);
      // The turn or permission mode can change while provider probes are outstanding.
      const fresh = await refreshForRecovery(handle);
      if (!fresh || fresh.provider !== snapshot.provider || agentModel(fresh) !== currentModel ||
          fresh.lastUserMessageAt !== snapshot.lastUserMessageAt ||
          (fresh.activeTurn && fresh.activeTurn.turnId !== effectiveTurnId) ||
          !(await isEligibleForPiFallback(paseo, fresh, detected.reason, monthly))) {
        return { handled: false };
      }
      const safeMode = resolveProviderSwitchMode({
        source: fresh,
        guardEnabled: this.deps?.getConfig?.().policy.nativeUnattendedModeGuard === true,
        nowMs,
        targetProvider: target.provider,
        targetCandidateModeId: target.modeId,
        targetProviderModes: targetCatalog?.modes,
        providerMeta,
      });
      if (!safeMode) return { handled: false };

      const nowIso = new Date(nowMs).toISOString();
      const messageId = `${PI_FALLBACK_MESSAGE_PREFIX}${nowMs.toString(36)}-${randomBytes(3).toString("hex")}`;
      const sourceProvider = snapshot.provider;
      const sourceLabel = sourceProvider === "omp" ? "OMP" : "Pi";
      const prompt = buildPiFallbackPrompt({
        reason: detected.reason,
        targetProvider: target.provider,
        targetModel: mapped.model,
        sourceProvider,
      });

      const record: PiFallbackRecord = {
        at: nowIso,
        turnId: effectiveTurnId,
        reason: detected.reason,
        fromModel: currentModel,
        toProvider: target.provider,
        toModel: mapped.model,
      };

      try {
        await (this.deps?.switchProvider ?? switchAgentProviderInPlace)({
          agentId: snapshot.id,
          provider: target.provider,
          model: mapped.model,
          modeId: safeMode.modeId ?? target.modeId,
          thinkingOptionId: mapped.thinkingOptionId,
          ...(safeMode.extraProviderOptions && Object.keys(safeMode.extraProviderOptions).length > 0
            ? { providerOptions: safeMode.extraProviderOptions }
            : {}),
          text: prompt,
          messageId,
        });
      } catch (error) {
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

      const existingRoute = parseRouteProvenance(snapshot.metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY]);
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
              toProvider: target.provider,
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

      await handle.setMetadata(metaPatch).catch(() => {});

      void this.deps?.decisionLog?.append({
        at: nowIso,
        kind: "pi_fallback",
        routeId: existingRoute?.routeId ?? null,
        routeName: existingRoute?.routeName ?? null,
        agentId: snapshot.id,
        agentTitle: snapshot.title ?? null,
        provider: target.provider,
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
