import { isOpenAiTarget } from "../shared/cyber-policy-failover";
import { randomBytes } from "node:crypto";
import { defineAgentTool, type AgentToolDefinition, type PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  BOT_SWITCH_MESSAGE_PREFIX,
  evaluateUsageReadiness,
  formatStrictReadinessDenial,
  readAgentAutoResumeState,
} from "../shared/auto-resume";
import { STRICT_CREDITS_GUARD_VERSION, hostHealthSnapshotSchema, type HostHealthSnapshot } from "../shared/cluster";
import {
  resolveProviderSwitchMode,
  type ProviderModeEntryLike,
} from "../shared/mode-mapping";
import { appliesToModel } from "../shared/omp-quota";
import {
  buildProviderMetaMap,
  inferBaseFamilyFromId,
  isAntigravityFamily,
  isCodexFamily,
  isFamilyDisabled,
  resolveKnownFamilyOrFailClosed,
  resolveModelFamily,
  type ProviderFamilyLookup,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import {
  CODEX_CREDITS_TIER_PROVIDER_KEY,
  CODEX_FAST_MANAGED_METADATA_KEY,
  CODEX_FAST_PINNED_METADATA_KEY,
  RECOVERY_SWITCHES_METADATA_KEY,
  SMART_ROUTER_ROUTE_METADATA_KEY,
  SMART_ROUTER_TARGET_MODEL_METADATA_KEY,
  classifySessionOrigin,
  hasNoCreditsBurnOptOut,
  parseRecoverySwitches,
  parseRouteProvenance,
} from "../shared/route-metadata";
import {
  classifyCodexFastSessionKind,
  evaluateCodexFastDecision,
  isCreditsBurnReportFresh,
  resolveProviderBillingMode,
} from "../shared/routing-engine";
import {
  executeSwitchInputSchema,
  executeSwitchOutputSchema,
  type ExecuteSwitchOutput,
} from "../shared/rpc";
import {
  canBurnCreditsForSession,
  diagnoseNoCreditsBurnBlock,
  isBlockedByNoCreditsBurn,
  parseStrictIsoTzMs,
  type SmartRouterConfig,
} from "../shared/settings";
import {
  getCodexCreditsRemaining,
  hasConflictingUsageReports,
  hasPaidSubscriptionCredits,
  isProtectedPaidCreditsReport,
  type NormalizedUsageReport,
} from "../shared/usage-types";
import { hasAntigravityNoCreditsLaunch } from "./account-identity";
import type { CooldownStore } from "./cooldown-store";
import { isReadOnlyCapabilitySession } from "./dispatch-guard";
import { invokePluginRpc } from "./host-rpc";
import { switchAgentProviderInPlace, type ProviderSwitchParams } from "./provider-switch";
import {
  commitRecoverySwitch,
  defaultAgentRecoveryLock,
  hasExceededRecoverySwitchBudget,
  describeStopTurnBlock,
  inspectStopTurnSafety,
  hasPolicyFailoverHistory,
  releaseRecoverySwitchIfUnchanged,
  reserveRecoverySwitch,
  type AgentRecoveryLock,
} from "./recovery-switches";
import {
  agentModel,
  isEligible,
  obsoleteJob,
  refreshForRecovery,
  timeMs,
  type ResumeAgent,
} from "./resume-lifecycle";
import { verifyStrictSlotAdmission } from "./route-hook";
import type { SmartRouterUsageCache } from "./usage-cache";

type Paseo = PluginHandlerContext["paseo"];

const CREDITS_BURN_FRESH_TTL_MS = 60_000;

export type LocalSwitchInput = z.output<typeof executeSwitchInputSchema>;

const switchAgentProviderInputSchema = executeSwitchInputSchema.extend({
  serverId: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("Optional linked host serverId when switching an agent hosted on another machine."),
});

export interface SwitchToolDeps {
  hasReadOnlyMarker?: (agentId: string) => Promise<boolean>;
  now?: () => number;
  getConfig?: () => SmartRouterConfig;
  ensureSettingsReady?: () => Promise<boolean>;
  isSettingsUsable?: () => boolean;
  usageCache?: SmartRouterUsageCache;
  cooldownStore?: CooldownStore;
  recoveryLock?: AgentRecoveryLock;
  fetchRemoteHostHealth?: (serverId: string) => Promise<HostHealthSnapshot | null>;
  executeRemoteSwitch?: (
    serverId: string,
    input: LocalSwitchInput,
  ) => Promise<ExecuteSwitchOutput>;
  switchProvider?: (params: ProviderSwitchParams) => Promise<void>;
  checkAntigravityNoCredits?: (providerId: string) => Promise<boolean>;
  wrapRemoteHosts?: (paseo: Paseo) => Paseo;
}

function isRpcMethodMissingError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /method not found|unknown rpc|not registered|unhandled rpc|404/i.test(message);
}

async function readUsageForDelegatedSwitch(params: {
  usageCache: SmartRouterUsageCache;
  paseo: Paseo;
  allowCreditsBurn: boolean;
  nowMs: number;
  antigravityProviderId?: string | null;
}): Promise<{
  reports: readonly NormalizedUsageReport[];
  fetchedAtMs: number | null;
  revision: number | null;
}> {
  const { usageCache, paseo, allowCreditsBurn, nowMs, antigravityProviderId } = params;
  const peeked =
    typeof usageCache.peekUsageSnapshot === "function"
      ? usageCache.peekUsageSnapshot()
      : null;
  const missingTargetAgy = Boolean(
    antigravityProviderId &&
      (!peeked || !peeked.reports.some((r) => r.sourceId === antigravityProviderId)),
  );
  const peekedFreshForCredits = Boolean(
    peeked &&
      peeked.reports.length > 0 &&
      peeked.fetchedAtMs > 0 &&
      nowMs - peeked.fetchedAtMs <= CREDITS_BURN_FRESH_TTL_MS,
  );
  if (
    typeof usageCache.getUsageSnapshotForCreateHook === "function" &&
    (allowCreditsBurn ? !peekedFreshForCredits : !peeked || peeked.isExpired || missingTargetAgy)
  ) {
    const snap = await usageCache
      .getUsageSnapshotForCreateHook(paseo, {
        forceRefresh: allowCreditsBurn && !peekedFreshForCredits,
        requireFresh: allowCreditsBurn,
        waitBudgetMs: 5_000,
        ...(antigravityProviderId ? { antigravityProviders: [antigravityProviderId] } : {}),
      })
      .catch(() => null);
    if (snap) {
      return {
        reports: snap.reports,
        fetchedAtMs: snap.fetchedAtMs > 0 ? snap.fetchedAtMs : null,
        revision: snap.revision,
      };
    }
  }
  if (peeked) {
    return {
      reports: peeked.reports,
      fetchedAtMs: peeked.fetchedAtMs > 0 ? peeked.fetchedAtMs : null,
      revision: peeked.revision,
    };
  }
  return {
    reports: usageCache.peekReports(),
    fetchedAtMs: null,
    revision: null,
  };
}

function isActiveDelegatedJob(
  agent: ResumeAgent,
  jobId: string | null,
  nowMs: number,
): ReturnType<typeof readAgentAutoResumeState> {
  const job = readAgentAutoResumeState(
    (agent.metadata as Record<string, unknown> | null | undefined) ?? null,
  );
  if (!job || job.mode !== "delegated" || nowMs >= timeMs(job.dueAt)) return null;
  if (jobId !== null && job.jobId !== jobId) return null;
  return job;
}

/**
 * Authoritative local execution of `switch_agent_provider` — called directly for local targets
 * and invoked via `smart-router.execute-switch` on the target host for cross-host switches so
 * billing, cooldown, route membership, safety inspection, and the 2/30m switch budget are always
 * enforced by the host that owns the conversation and its live quotas.
 */
export async function executeAuthorizedLocalSwitch(
  input: LocalSwitchInput,
  paseo: Paseo,
  deps?: SwitchToolDeps,
): Promise<ExecuteSwitchOutput> {
  const nowFn = deps?.now ?? (() => Date.now());
  const checkSettingsUsable = async (): Promise<void> => {
    if (deps?.ensureSettingsReady) {
      const ready = await deps.ensureSettingsReady();
      if (!ready) {
        throw new Error("本机智能路由配置尚未就绪，暂不允许执行跨引擎切换。");
      }
    }
    if (deps?.isSettingsUsable && !deps.isSettingsUsable()) {
      throw new Error("本机智能路由配置当前不可用或已损坏，暂不允许执行跨引擎切换。");
    }
  };

  await checkSettingsUsable();

  const selfServerId = await paseo.hosts
    .list()
    .then((directory) => directory.self?.serverId ?? null)
    .catch(() => null);

  const lock = deps?.recoveryLock ?? defaultAgentRecoveryLock;

  return lock.run(input.agentId, async () => {
    await checkSettingsUsable();

    const cfg = deps?.getConfig?.();
    const localProviderMeta: ProviderRuntimeMeta[] = deps?.usageCache
      ? await deps.usageCache.getProviderMeta().catch(() => [])
      : [];
    const metaUnavailable = deps?.usageCache?.peekProviderMetaUnavailable() ?? false;

    const disabledFamilies = cfg?.cluster.disabledFamilies;
    if (disabledFamilies && disabledFamilies.length > 0) {
      const targetFamily = resolveKnownFamilyOrFailClosed(
        input.provider,
        localProviderMeta,
        metaUnavailable,
      );
      if (targetFamily === null) {
        throw new Error(
          `本机配置元数据暂不可读，无法确认目标槽位「${input.provider}」是否属于禁用引擎族，已拒绝切换。`,
        );
      }
      if (isFamilyDisabled(targetFamily, disabledFamilies)) {
        throw new Error(
          `本机策略已禁用 ${targetFamily} 引擎族，拒绝将对话切换至「${input.provider}」。`,
        );
      }
    }

    const handle = paseo.agents?.ref?.(input.agentId);
    const nowMs = nowFn();
    const sourceResult = handle ? await refreshForRecovery(handle) : null;
    if (!sourceResult) {
      if (input.expectedJobId) {
        throw new Error(`无法读取目标会话「${input.agentId}」的最新状态，拒绝执行配额交办切模。`);
      }
      throw new Error(
        `无法读取源会话「${input.agentId}」的当前状态与计费护栏标记，为防误升权或绕过 credits 护栏，已拒绝切换。`,
      );
    }
    const source: ResumeAgent = sourceResult;
    const liveJob = isActiveDelegatedJob(source, null, nowMs);
    const hasActiveDelegation = liveJob !== null;

    if (hasActiveDelegation && !input.expectedJobId) {
      throw new Error(
        `目标会话「${input.agentId}」当前处于配额交办状态，必须传入匹配的 expectedJobId（\`${liveJob.jobId}\`）以通过限额恢复授权校验。`,
      );
    }

    if (input.expectedJobId) {
      if (
        !handle ||
        !source ||
        !liveJob ||
        liveJob.jobId !== input.expectedJobId ||
        source.activeTurn ||
        source.status === "running" ||
        source.status === "initializing" ||
        (await obsoleteJob(handle, source, liveJob)) ||
        !(await isEligible(paseo, source))
      ) {
        return {
          ok: false,
          skipped: true,
          text: "The quota handoff has ended.",
        };
      }
    }

    const noCreditsBurn = hasNoCreditsBurnOptOut(
      (source?.metadata as Record<string, unknown> | null | undefined) ?? null,
      source?.labels ?? null,
    );
    let usingCreditsBurn = false;
    let creditsReport: NormalizedUsageReport | undefined;
    let creditsSnapshotFetchedAtMs: number | null = null;
    let initialUsageSnap: {
      reports: readonly NormalizedUsageReport[];
      fetchedAtMs: number | null;
      revision: number | null;
    } | null = null;
    let initialKnownProtected: ReadonlySet<string> = new Set();
    let initialKnownCredits: ReadonlySet<string> = new Set();

    const violatesPolicy = (agent: ResumeAgent) => hasPolicyFailoverHistory(agent.metadata) &&
      isOpenAiTarget(input.provider, input.model, localProviderMeta, metaUnavailable);
    const policyMessage = "此会话已有策略切换记录，配额交办不得切回 OpenAI。";
    if (hasActiveDelegation && source && liveJob && handle) {
      if (violatesPolicy(source)) throw new Error(policyMessage);
      // 1) Re-check unsettled high-risk tools before allowing Bot-delegated switch (F5).
      const safety = await inspectStopTurnSafety({
        handle,
        stopTurnId: liveJob.stopTurnId ?? null,
        stoppedAt: liveJob.stoppedAt,
      });
      if (safety.blocked) {
        throw new Error(
          `${describeStopTurnBlock(safety)}，禁止执行配额交办切模。`,
        );
      }

      // 2) Enforce shared 2/30m recovery switch budget (F4).
      if (hasExceededRecoverySwitchBudget(source.metadata, nowMs)) {
        throw new Error("目标会话 30 分钟内已达自动/交办切模次数上限，已拒绝继续切模。");
      }

      // 3) Reconstruct and enforce route membership & family-lock boundaries even for legacy or
      // wait_only_long_horizon delegations and deleted routes (F7).
      const guard = liveJob.delegationGuard ?? null;
      const routeMeta = parseRouteProvenance(source.metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY]);
      const origin = classifySessionOrigin(source.metadata, cfg?.routes ?? []);
      const effectiveRouteId =
        guard?.routeId ??
        (origin.kind === "routed_active"
          ? origin.route.id
          : origin.kind === "routed_missing"
            ? origin.routeMeta.routeId
            : routeMeta?.routeId ?? null);
      const isRouteBound =
        guard?.scope === "in_route" ||
        guard?.scope === "wait_only_long_horizon" ||
        guard?.scope === "routed_missing" ||
        origin.kind === "routed_active" ||
        origin.kind === "routed_missing";

      if (isRouteBound) {
        if (!cfg || !effectiveRouteId) {
          throw new Error("无法核实路由绑定边界，拒绝执行配额交办切模。");
        }
        const route = cfg.routes.find((r) => r.id === effectiveRouteId);
        if (!route) {
          throw new Error(
            `原路由「${effectiveRouteId}」已不存在，无法确认合规候选边界，拒绝越界切模。`,
          );
        }
        const inRoute = route.candidates.some(
          (c) => c.enabled !== false && c.provider === input.provider && c.model === input.model,
        );
        if (!inRoute) {
          throw new Error(
            `目标「${input.provider}/${input.model}」不在原路由「${route.name}」的启用候选列表中，拒绝越界切模。`,
          );
        }
      }

      const isFamilyLocked =
        guard?.familyLocked === true ||
        (!guard &&
          !isRouteBound &&
          (origin.kind === "direct_native" ||
            origin.kind === "direct_rerouted" ||
            origin.kind === "direct_opted_out"));
      if (isFamilyLocked) {
        const sourceModelFamily =
          guard?.sourceModelFamily ??
          resolveModelFamily(source.provider, agentModel(source), localProviderMeta);
        const targetModelFamily = resolveModelFamily(
          input.provider,
          input.model,
          localProviderMeta,
        );
        if (targetModelFamily !== sourceModelFamily && !input.crossFamilyReason?.trim()) {
          throw new Error(
            `目标会话属于家族锁定的直连原生会话（原模型族：${sourceModelFamily}），跨家族切换至 ${targetModelFamily} 前必须通过 crossFamilyReason 说明已核实非跨家族独立审查、Design Stage 1 或用户显式锁模会话。`,
          );
        }
      }

      // 4) Enforce pause, cooldown (fail-closed on store error), billing, Free, and fresh credits
      // guardrails using the shared per-model `evaluateUsageReadiness` contract (F2).
      if (cfg) {
        if (cfg.providerControls[input.provider]?.paused) {
          throw new Error(`[SR:STRICT_BILLING_GUARD] 目标槽位「${input.provider}」已全局临时停用，拒绝配额交办切模。`);
        }

        if (deps?.cooldownStore) {
          let cooldowns;
          try {
            cooldowns = await deps.cooldownStore.listActive(nowFn());
          } catch {
            throw new Error(
              `[SR:STRICT_BILLING_GUARD] 无法核实目标槽位「${input.provider}」的限额冷却状态，已拒绝配额交办切模。`,
            );
          }
          if (cooldowns.some((c) => appliesToModel(c, input.provider, input.model))) {
            throw new Error(`[SR:STRICT_BILLING_GUARD] 目标槽位「${input.provider}」当前仍在限额冷却中，拒绝配额交办切模。`);
          }
        }

        if (deps?.usageCache) {
          const delegatedCreditsProviders = Object.entries(cfg.providerControls)
            .filter(([, ctrl]) => ctrl?.allowCreditsBurn === true || ctrl?.creditsKind === "expiring_free")
            .map(([id]) => id);
          await deps.usageCache
            .refreshDefaultHomeApiKeys({ creditsProviders: delegatedCreditsProviders })
            .catch(() => {});
        }
        const targetAcctKey = deps?.usageCache?.getStableAccountKey(input.provider, input.model) ?? null;
        const targetRevoked = deps?.usageCache?.peekRevokedCreditsBurnProviders() ?? null;
        if (
          noCreditsBurn &&
          isBlockedByNoCreditsBurn(cfg.providerControls[input.provider], {
            nowMs: nowFn(),
            accountKey: targetAcctKey,
            providerId: input.provider,
            revokedProviders: targetRevoked,
          })
        ) {
          throw new Error(
            `[SR:STRICT_BILLING_GUARD] 当前会话标记为严禁消耗自费 credits，拒绝切换至未获临期免费授权的 credits 槽位「${input.provider}」。`,
          );
        }

        if (deps?.usageCache) {
          const allowBurn = canBurnCreditsForSession(
            cfg.providerControls[input.provider],
            noCreditsBurn,
            {
              nowMs: nowFn(),
              accountKey: targetAcctKey,
              providerId: input.provider,
              revokedProviders: targetRevoked,
            },
          );
          const metaMap = buildProviderMetaMap(localProviderMeta);
          const targetMeta = metaMap.get(input.provider) ?? null;
          let knownProtected: ReadonlySet<string>;
          let knownCredits: ReadonlySet<string>;
          try {
            [knownProtected, knownCredits] = await Promise.all([
              deps.usageCache.getKnownProtectedProviders(),
              deps.usageCache.getKnownCreditsProviders(),
            ]);
          } catch {
            throw new Error(
              `[SR:STRICT_BILLING_GUARD] 无法核实目标槽位「${input.provider}」的受保护账户状态，已拒绝配额交办切模。`,
            );
          }

          const isTargetAgy = isAntigravityFamily(input.provider, localProviderMeta);
          if (isTargetAgy && noCreditsBurn) {
            const checkNoG1 =
              deps?.checkAntigravityNoCredits ??
              ((providerId: string) => hasAntigravityNoCreditsLaunch(providerId));
            if (!(await checkNoG1(input.provider).catch(() => false))) {
              throw new Error(
                `[SR:STRICT_BILLING_GUARD] 目标 Antigravity 槽位「${input.provider}」未显式配置唯一的 --settings '{"useG1Credits":false}' 启动参数，严格会话拒绝配额交办切模。`,
              );
            }
          }

          const usageSnap = await readUsageForDelegatedSwitch({
            usageCache: deps.usageCache,
            paseo,
            allowCreditsBurn: allowBurn,
            nowMs: nowFn(),
            antigravityProviderId: isTargetAgy ? input.provider : null,
          });
          initialUsageSnap = usageSnap;
          initialKnownProtected = knownProtected;
          initialKnownCredits = knownCredits;
          const matching = usageSnap.reports.filter((r) => r.sourceId === input.provider);
          const billingMode = resolveProviderBillingMode({
            providerId: input.provider,
            controlBillingMode: cfg.providerControls[input.provider]?.billingMode,
            meta: targetMeta,
            matchingReports: matching,
            knownProtectedProviders: knownProtected,
            knownCreditsProviders: knownCredits,
          });
          if (billingMode === "metered") {
            throw new Error(
              `[SR:STRICT_BILLING_GUARD] 目标槽位「${input.provider}」属于按量付费 API，配额交办禁止自动切入按量计费。`,
            );
          }

          const readinessNowMs = nowFn();
          const readiness = evaluateUsageReadiness({
            provider: input.provider,
            model: input.model,
            reports: usageSnap.reports,
            nowMs: readinessNowMs,
            providerMeta: localProviderMeta,
            weeklyCutoffPct: cfg.policy.weeklyCutoffPct,
            sessionCutoffPct: cfg.policy.sessionCutoffPct,
            excludeFreePlans: true,
            enforceStrictRecoveryGuards: true,
            allowCreditsBurn: allowBurn,
            knownProtectedProviders: knownProtected,
            knownCreditsProviders: knownCredits,
            snapshotFetchedAtMs: usageSnap.fetchedAtMs,
            creditsBurnFreshTtlMs: CREDITS_BURN_FRESH_TTL_MS,
          });

          if (readiness.status === "blocked") {
            throw new Error(readiness.detail);
          }
          if (readiness.status === "exhausted") {
            throw new Error(
              `[SR:STRICT_BILLING_GUARD] 目标槽位「${input.provider}」当前配额已耗尽或受 credits 保护（${readiness.windowLabel}），拒绝配额交办切模。`,
            );
          }
          if (
            readiness.status === "unverifiable" &&
            (allowBurn ||
              knownCredits.has(input.provider) ||
              matching.length > 0 ||
              isCodexFamily(input.provider, localProviderMeta) ||
              isTargetAgy)
          ) {
            throw new Error(
              `[SR:STRICT_BILLING_GUARD] 无法核实目标槽位「${input.provider}」的新鲜订阅余量或 credits 余额（${readiness.detail}），已拒绝配额交办切模。`,
            );
          }
          if (readiness.status === "ready" && readiness.usingCreditsBurn) {
            usingCreditsBurn = true;
            creditsReport = matching.length === 1 ? matching[0] : undefined;
            creditsSnapshotFetchedAtMs = usageSnap.fetchedAtMs;
          }
        }
      }
    }

    // Shared strict billing/credits authorization for non-delegated `smart-router.noCreditsBurn: true`
    // switches (C2, C4): prevents bypassing paid-credits, metered, cooldown, or busy-queue guards
    // outside active quota delegations.
    if (!hasActiveDelegation && noCreditsBurn) {
      if (!cfg) {
        throw new Error("[SR:STRICT_BILLING_GUARD] 本机智能路由配置不可用，严格会话禁止执行跨引擎切换。");
      }
      if (cfg.providerControls[input.provider]?.paused) {
        throw new Error(`[SR:STRICT_BILLING_GUARD] 目标槽位「${input.provider}」已全局停用，严格会话拒绝切换。`);
      }
      if (deps?.usageCache) {
        const strictSwitchCreditsProviders = Object.entries(cfg.providerControls)
          .filter(([, ctrl]) => ctrl?.allowCreditsBurn === true || ctrl?.creditsKind === "expiring_free")
          .map(([id]) => id);
        await deps.usageCache
          .refreshDefaultHomeApiKeys({ creditsProviders: strictSwitchCreditsProviders })
          .catch(() => {});
      }
      const targetAcctKey = deps?.usageCache?.getStableAccountKey(input.provider, input.model) ?? null;
      const targetRevoked = deps?.usageCache?.peekRevokedCreditsBurnProviders() ?? null;
      const checkNow = nowFn();
      const switchBlockReason = diagnoseNoCreditsBurnBlock(cfg.providerControls[input.provider], {
        nowMs: checkNow,
        accountKey: targetAcctKey,
        providerId: input.provider,
        revokedProviders: targetRevoked,
      });
      if (switchBlockReason) {
        throw new Error(
          `[SR:STRICT_BILLING_GUARD] 目标槽位「${input.provider}」被严格计费保护（smart-router.noCreditsBurn）拒绝切换：${switchBlockReason}。请改切至已就绪纯订阅槽位（可用 list_providers / get_cluster_routing_status 查看）。`,
        );
      }
      if (deps?.cooldownStore) {
        const cooldowns = await deps.cooldownStore.listActive(checkNow).catch(() => null);
        if (!cooldowns) {
          throw new Error(`[SR:STRICT_BILLING_GUARD] 无法核实目标槽位「${input.provider}」的限额冷却状态，严格会话拒绝切换。`);
        }
        if (cooldowns.some((c) => appliesToModel(c, input.provider, input.model))) {
          throw new Error(`[SR:STRICT_BILLING_GUARD] 目标槽位「${input.provider}」当前处于限额冷却中，严格会话拒绝切换。`);
        }
      }
      const allowBurn = canBurnCreditsForSession(
        cfg.providerControls[input.provider],
        true,
        {
          nowMs: checkNow,
          accountKey: targetAcctKey,
          providerId: input.provider,
          revokedProviders: targetRevoked,
        },
      );
      // C4 & Finding #6: Never queue a strict session onto a busy agent, because queued execution
      // could start after authorization/credits expire or diverge from the admitted state.
      const sourceBusy = Boolean(
        source.activeTurn ||
          source.status === "running" ||
          source.status === "initializing" ||
          (source as { nextTurnPending?: unknown }).nextTurnPending,
      );
      if (sourceBusy) {
        throw new Error(
          `[SR:STRICT_BILLING_GUARD] 目标会话当前正在运行中，禁止将严格会话排队切换至「${input.provider}」。`,
        );
      }
      if (!deps?.usageCache) {
        throw new Error(`[SR:STRICT_BILLING_GUARD] 无法核实目标槽位「${input.provider}」的实时配额与计费状态，严格会话拒绝切换。`);
      }
      const metaMap = buildProviderMetaMap(localProviderMeta);
      const targetMeta = metaMap.get(input.provider) ?? null;
      const [knownProtected, knownCredits] = await Promise.all([
        deps.usageCache.getKnownProtectedProviders(),
        deps.usageCache.getKnownCreditsProviders(),
      ]);
      const isTargetAgy = isAntigravityFamily(input.provider, localProviderMeta);
      if (isTargetAgy) {
        const checkNoG1 =
          deps?.checkAntigravityNoCredits ??
          ((providerId: string) => hasAntigravityNoCreditsLaunch(providerId));
        if (!(await checkNoG1(input.provider).catch(() => false))) {
          throw new Error(
            `[SR:STRICT_BILLING_GUARD] 目标 Antigravity 槽位「${input.provider}」未显式配置唯一的 --settings '{"useG1Credits":false}' 启动参数，严格会话拒绝切换。`,
          );
        }
      }
      const usageSnap = await readUsageForDelegatedSwitch({
        usageCache: deps.usageCache,
        paseo,
        allowCreditsBurn: allowBurn,
        nowMs: nowFn(),
        antigravityProviderId: isTargetAgy ? input.provider : null,
      });
      initialUsageSnap = usageSnap;
      initialKnownProtected = knownProtected;
      initialKnownCredits = knownCredits;
      const matching = usageSnap.reports.filter((r) => r.sourceId === input.provider);
      const billingMode = resolveProviderBillingMode({
        providerId: input.provider,
        controlBillingMode: cfg.providerControls[input.provider]?.billingMode,
        meta: targetMeta,
        matchingReports: matching,
        knownProtectedProviders: knownProtected,
        knownCreditsProviders: knownCredits,
      });
      if (billingMode === "metered") {
        throw new Error(
          `[SR:STRICT_BILLING_GUARD] 目标槽位「${input.provider}」属于按量付费 API，严格会话禁止切入按量计费。`,
        );
      }
      const readiness = evaluateUsageReadiness({
        provider: input.provider,
        model: input.model,
        reports: usageSnap.reports,
        nowMs: nowFn(),
        providerMeta: localProviderMeta,
        weeklyCutoffPct: cfg.policy.weeklyCutoffPct,
        sessionCutoffPct: cfg.policy.sessionCutoffPct,
        excludeFreePlans: true,
        enforceStrictRecoveryGuards: true,
        allowCreditsBurn: allowBurn,
        strictNoCreditsBurn: true,
        revokedCreditsProviders: targetRevoked,
        knownProtectedProviders: knownProtected,
        knownCreditsProviders: knownCredits,
        snapshotFetchedAtMs: usageSnap.fetchedAtMs,
        creditsBurnFreshTtlMs: CREDITS_BURN_FRESH_TTL_MS,
      });
      if (readiness.status !== "ready") {
        throw new Error(
          formatStrictReadinessDenial(input.provider, readiness, {
            verb: "拒绝切换",
            mode: "switch",
            weeklyCutoffPct: cfg.policy.weeklyCutoffPct,
            sessionCutoffPct: cfg.policy.sessionCutoffPct,
          }),
        );
      }
      if (readiness.usingCreditsBurn) {
        usingCreditsBurn = true;
        creditsReport = matching.length === 1 ? matching[0] : undefined;
        creditsSnapshotFetchedAtMs = usageSnap.fetchedAtMs;
      }
    }

    let targetProviderModes: readonly ProviderModeEntryLike[] | undefined;
    if (deps?.usageCache) {
      const hostProviders = await deps.usageCache.getHostProviders(paseo).catch(() => null);
      targetProviderModes = hostProviders?.catalog.find((c) => c.id === input.provider)?.modes;
    }

    const availableModeHint =
      targetProviderModes && targetProviderModes.length > 0
        ? `目标引擎可用 modeId：${targetProviderModes.map((m) => `"${m.id}"`).join("、")}。`
        : "";
    if (!source && !input.modeId?.trim()) {
      throw new Error(
        `无法读取源会话「${input.agentId}」的当前权限模式，为避免误升权，请显式指定 modeId。${availableModeHint}`,
      );
    }
    const mode = resolveProviderSwitchMode({
      source,
      guardEnabled: deps?.getConfig?.().policy.nativeUnattendedModeGuard === true,
      explicitModeId: input.modeId,
      targetProvider: input.provider,
      targetProviderOptions: input.providerOptions,
      targetProviderModes,
      providerMeta: localProviderMeta,
      nowMs: nowFn(),
    });
    if (!mode) {
      throw new Error(
        `无法在目标引擎「${input.provider}」安全保留当前会话权限模式「${source?.currentModeId ?? "unknown"}」，请显式指定 modeId。${availableModeHint}`,
      );
    }
    const effectiveModeId = mode.modeId ?? null;
    const mergedProviderOptions: Record<string, unknown> = {
      ...input.providerOptions,
      ...mode.extraProviderOptions,
    };
    const explicitSwitchTier =
      typeof input.providerOptions?.service_tier === "string" &&
      input.providerOptions.service_tier.trim().length > 0
        ? input.providerOptions.service_tier.trim()
        : null;
    const switchConfig = deps?.getConfig?.();
    const targetIsCodex = isCodexFamily(input.provider, localProviderMeta);
    let switchCodexFastManaged: {
      provider: string;
      serviceTier: string;
      sessionKind: "foreground" | "background";
    } | null = null;
    let switchCodexCreditsForced = false;
    if (!explicitSwitchTier && switchConfig?.policy.codexFast.enabled && targetIsCodex) {
      const targetControl = switchConfig.providerControls[input.provider];
      const targetMeta = localProviderMeta.find((m) => m.id === input.provider) ?? null;
      const switchNowMs = nowFn();
      const targetDisabledOnHost =
        deps?.usageCache?.peekHostProviders().disabledProviders.has(input.provider) === true;
      const targetEligibleBasic =
        targetControl?.paused !== true &&
        !targetDisabledOnHost &&
        targetMeta?.enabled !== false &&
        targetMeta?.authStatus !== "unauthenticated";
      if (targetEligibleBasic) {
        const peekedSnap = deps?.usageCache?.peekUsageSnapshot();
        const effectiveSnap = initialUsageSnap ?? peekedSnap ?? null;
        const switchReports = effectiveSnap?.reports ?? deps?.usageCache?.peekReports() ?? [];
        const matchingSwitchReports = switchReports.filter((r) => r.sourceId === input.provider);
        const switchBilling = resolveProviderBillingMode({
          providerId: input.provider,
          controlBillingMode: targetControl?.billingMode,
          meta: targetMeta,
          matchingReports: matchingSwitchReports,
          knownProtectedProviders: initialKnownProtected,
          knownCreditsProviders: initialKnownCredits,
        });
        const switchFreeOrProtected =
          switchConfig.policy.excludeFreePlans &&
          (initialKnownProtected.has(input.provider) ||
            matchingSwitchReports.some((r) => isProtectedPaidCreditsReport(r)));
        if (switchBilling !== "metered" && !switchFreeOrProtected) {
          const switchAcctKey =
            deps?.usageCache?.getStableAccountKey(input.provider, input.model) ?? null;
          const switchRevoked = deps?.usageCache?.peekRevokedCreditsBurnProviders() ?? null;
          const switchAllowBurn = canBurnCreditsForSession(targetControl, noCreditsBurn, {
            nowMs: switchNowMs,
            accountKey: switchAcctKey,
            providerId: input.provider,
            revokedProviders: switchRevoked,
          });
          const hasCreditsRisk =
            usingCreditsBurn ||
            targetControl?.allowCreditsBurn === true ||
            switchRevoked?.has(input.provider) === true ||
            initialKnownCredits.has(input.provider) ||
            matchingSwitchReports.some((r) => hasPaidSubscriptionCredits(r));

          let effectiveSwitchBurn = usingCreditsBurn;
          let switchCreditsBlocked = false;
          if (!effectiveSwitchBurn && hasCreditsRisk) {
            const snapFetchedMs =
              effectiveSnap &&
              typeof effectiveSnap.fetchedAtMs === "number" &&
              effectiveSnap.fetchedAtMs > 0
                ? effectiveSnap.fetchedAtMs
                : null;
            const readiness = evaluateUsageReadiness({
              provider: input.provider,
              model: input.model,
              reports: switchReports,
              nowMs: switchNowMs,
              providerMeta: localProviderMeta,
              weeklyCutoffPct: switchConfig.policy.weeklyCutoffPct,
              sessionCutoffPct: switchConfig.policy.sessionCutoffPct,
              excludeFreePlans: switchConfig.policy.excludeFreePlans,
              enforceStrictRecoveryGuards: true,
              allowCreditsBurn: switchAllowBurn,
              strictNoCreditsBurn: noCreditsBurn,
              revokedCreditsProviders: switchRevoked,
              knownProtectedProviders: initialKnownProtected,
              knownCreditsProviders: initialKnownCredits,
              snapshotFetchedAtMs: snapFetchedMs,
              creditsBurnFreshTtlMs: CREDITS_BURN_FRESH_TTL_MS,
            });
            if (readiness.status === "ready" && readiness.usingCreditsBurn) {
              effectiveSwitchBurn = true;
            } else if (readiness.status !== "ready") {
              // Never inject Fast on an unverified/exhausted credits-bearing slot (H3).
              switchCreditsBlocked = true;
            }
          }

          if (!switchCreditsBlocked) {
            const switchSessionKind = source
              ? classifyCodexFastSessionKind({
                  parentAgentId: (source as { parentAgentId?: string | null }).parentAgentId,
                  internal: (source as { internal?: boolean }).internal,
                  background: (source as { background?: boolean }).background,
                  metadata: source.metadata as Record<string, unknown> | null | undefined,
                  labels: source.labels,
                })
              : noCreditsBurn
                ? "background"
                : "foreground";
            const switchDeclaredAtMs = parseStrictIsoTzMs(
              switchConfig.policy.codexFast.earlyResetDeclaredAt,
            );
            const snapExpired =
              effectiveSnap !== null && "isExpired" in effectiveSnap && effectiveSnap.isExpired === true;
            const freshSwitchReport =
              !snapExpired &&
              matchingSwitchReports.length === 1 &&
              !hasConflictingUsageReports(matchingSwitchReports)
                ? matchingSwitchReports[0]
                : undefined;
            const switchFast = evaluateCodexFastDecision({
              policy: switchConfig.policy.codexFast,
              routingPolicy: switchConfig.policy,
              report: freshSwitchReport,
              nowMs: switchNowMs,
              usingCreditsBurn: effectiveSwitchBurn,
              sessionKind: switchSessionKind,
              thinkingOptionId: input.thinkingOptionId ?? null,
              reboundedAfterDeclaredAt:
                deps?.usageCache?.hasConfirmedReboundAfter(
                  input.provider,
                  switchDeclaredAtMs,
                  switchAcctKey,
                ) === true,
            });
            mergedProviderOptions.service_tier = switchFast.serviceTier;
            switchCodexFastManaged = {
              provider: input.provider,
              serviceTier: switchFast.serviceTier,
              sessionKind: switchSessionKind,
            };
            switchCodexCreditsForced = switchFast.reason === "credits_burn_no_fast";
          }
        }
      }
    }

    // Final pre-commit re-verification right before reserving budget and executing switch (F3, F6, F10, Finding #6).
    await checkSettingsUsable();
    let effectiveNoCreditsBurn = noCreditsBurn;
    if (handle) {
      const preCommit = await refreshForRecovery(handle);
      const preCommitNowMs = nowFn();
      if (!preCommit) {
        if (hasActiveDelegation) {
          return {
            ok: false,
            skipped: true,
            text: "The quota handoff has ended.",
          };
        }
        throw new Error(
          `切模提交前无法重新核实源会话「${input.agentId}」状态，为防绕过计费或委托护栏已中止切换。`,
        );
      }
      const preCommitNoCreditsBurn = hasNoCreditsBurnOptOut(
        (preCommit.metadata as Record<string, unknown> | null | undefined) ?? null,
        preCommit.labels ?? null,
      );
      effectiveNoCreditsBurn = noCreditsBurn || preCommitNoCreditsBurn;

      if (hasActiveDelegation && liveJob) {
        if (violatesPolicy(preCommit)) throw new Error(policyMessage);
        const preCommitJob = isActiveDelegatedJob(preCommit, liveJob.jobId, preCommitNowMs);
        if (
          !preCommitJob ||
          preCommit.activeTurn ||
          preCommit.status === "running" ||
          preCommit.status === "initializing" ||
          preCommit.provider !== source.provider ||
          agentModel(preCommit) !== agentModel(source) ||
          preCommit.currentModeId !== source.currentModeId ||
          (await obsoleteJob(handle, preCommit, preCommitJob)) ||
          !(await isEligible(paseo, preCommit))
        ) {
          return {
            ok: false,
            skipped: true,
            text: "The quota handoff has ended.",
          };
        }
      } else {
        const lateDelegation = isActiveDelegatedJob(preCommit, null, preCommitNowMs);
        if (lateDelegation) {
          throw new Error(
            `目标会话「${input.agentId}」在切模前进入配额交办状态，必须传入匹配的 expectedJobId（\`${lateDelegation.jobId}\`）。`,
          );
        }
        const preCommitBusy = Boolean(
          preCommit.activeTurn ||
            preCommit.status === "running" ||
            preCommit.status === "initializing" ||
            (preCommit as { nextTurnPending?: unknown }).nextTurnPending,
        );
        if (effectiveNoCreditsBurn && preCommitBusy) {
          throw new Error(
            `[SR:STRICT_BILLING_GUARD] 目标会话「${input.agentId}」在切模前变为运行中，禁止将严格会话排队切入「${input.provider}」。`,
          );
        }
      }
    }

    const commitNowMs = nowFn();
    const messageId = `${BOT_SWITCH_MESSAGE_PREFIX}${commitNowMs.toString(36)}-${randomBytes(3).toString("hex")}`;

    const reservation =
      hasActiveDelegation && handle
        ? await reserveRecoverySwitch({
            handle,
            metadata: source.metadata,
            trigger: "bot_switch",
            fromProvider: source.provider,
            fromModel: agentModel(source),
            toProvider: input.provider,
            toModel: input.model,
            nowMs: commitNowMs,
          })
        : null;

    if (hasActiveDelegation || effectiveNoCreditsBurn) {
      const abortWithRelease = async (message: string): Promise<never> => {
        if (reservation && handle) {
          await releaseRecoverySwitchIfUnchanged({
            handle,
            switchId: reservation.id,
            expectedFromProvider: source.provider,
          });
        }
        throw new Error(message);
      };

      const finalStrict = await verifyStrictSlotAdmission(
        source, input, deps, {
          required: effectiveNoCreditsBurn, handle,
          refresh: initialUsageSnap ? undefined : paseo,
        },
      );
      if (!finalStrict.admitted) {
        await abortWithRelease(`${finalStrict.reason}，严格会话已拒绝切换。`);
      }
      if (hasActiveDelegation && handle && liveJob) {
        const last = await refreshForRecovery(handle);
        if (last && violatesPolicy(last)) await abortWithRelease(policyMessage);
        if (!last || !isActiveDelegatedJob(last, liveJob.jobId, nowFn()) || last.activeTurn ||
            last.status === "running" || last.status === "initializing" ||
            last.provider !== source.provider || agentModel(last) !== agentModel(source) ||
            last.currentModeId !== source.currentModeId ||
            (!finalStrict.strict && hasNoCreditsBurnOptOut(last.metadata, last.labels)) ||
            finalStrict.stillAdmitted?.() === false) {
          await abortWithRelease("提交前交办状态或计费策略已变更，已停止切换。");
        }
      }
      const preCommitNow = nowFn();
      if (deps?.cooldownStore?.peekActive(preCommitNow).some((c) => appliesToModel(c, input.provider, input.model))) {
        await abortWithRelease(`目标槽位「${input.provider}」在切模前进入限额冷却，已拒绝切换。`);
      }

      const latestCfg = deps?.getConfig?.();
      if (deps?.isSettingsUsable && !deps.isSettingsUsable()) {
        await abortWithRelease("本机智能路由配置在切模前不可用，已拒绝切换。");
      }
      if (latestCfg?.providerControls[input.provider]?.paused) {
        await abortWithRelease(`目标槽位「${input.provider}」已全局停用，已拒绝切换。`);
      }
      const preCommitAcctKey =
        deps?.usageCache?.getStableAccountKey(input.provider, input.model) ?? null;
      const preCommitRevoked = deps?.usageCache?.peekRevokedCreditsBurnProviders() ?? null;
      if (!finalStrict.strict && deps?.usageCache && latestCfg) {
        const latestAllowBurn = canBurnCreditsForSession(
          latestCfg.providerControls[input.provider],
          false,
          {
            nowMs: preCommitNow,
            accountKey: preCommitAcctKey,
            providerId: input.provider,
            revokedProviders: preCommitRevoked,
          },
        );
        const latestSnap =
          typeof deps.usageCache.peekUsageSnapshot === "function"
            ? deps.usageCache.peekUsageSnapshot()
            : null;
        const cacheChanged = Boolean(
          latestSnap &&
            initialUsageSnap &&
            ((initialUsageSnap.revision !== null && latestSnap.revision !== initialUsageSnap.revision) ||
              (latestSnap.fetchedAtMs > 0 ? latestSnap.fetchedAtMs : null) !== initialUsageSnap.fetchedAtMs ||
              latestSnap.isExpired),
        );
        const effectiveReports = cacheChanged && latestSnap
          ? latestSnap.reports
          : (initialUsageSnap?.reports ?? deps.usageCache.peekReports());
        const effectiveFetchedAtMs = cacheChanged && latestSnap
          ? (latestSnap.fetchedAtMs > 0 ? latestSnap.fetchedAtMs : null)
          : (initialUsageSnap?.fetchedAtMs ?? creditsSnapshotFetchedAtMs);
        const matchingNow = effectiveReports.filter((r) => r.sourceId === input.provider);
        const targetIsProtectedOrBurn =
          usingCreditsBurn ||
          latestAllowBurn ||
          initialKnownCredits.has(input.provider) ||
          matchingNow.some((r) => hasPaidSubscriptionCredits(r)) ||
          isCodexFamily(input.provider, localProviderMeta) ||
          isAntigravityFamily(input.provider, localProviderMeta);

        if (targetIsProtectedOrBurn) {
          const finalReadiness = evaluateUsageReadiness({
            provider: input.provider,
            model: input.model,
            reports: effectiveReports,
            nowMs: preCommitNow,
            providerMeta: localProviderMeta,
            weeklyCutoffPct: latestCfg.policy.weeklyCutoffPct,
            sessionCutoffPct: latestCfg.policy.sessionCutoffPct,
            excludeFreePlans: true,
            enforceStrictRecoveryGuards: true,
            allowCreditsBurn: latestAllowBurn,
            knownProtectedProviders: initialKnownProtected,
            knownCreditsProviders: initialKnownCredits,
            snapshotFetchedAtMs: effectiveFetchedAtMs,
            creditsBurnFreshTtlMs: CREDITS_BURN_FRESH_TTL_MS,
          });
          if (finalReadiness.status !== "ready") {
            await abortWithRelease(
              `目标槽位「${input.provider}」的配额或 credits 状态在切模前已失效，已拒绝切换。`,
            );
          }
          if (usingCreditsBurn) {
            const effectiveReport = matchingNow.length === 1 ? matchingNow[0] : creditsReport;
            const effectiveCredits = effectiveReport ? getCodexCreditsRemaining(effectiveReport) : null;
            if (
              !latestAllowBurn ||
              effectiveCredits === null ||
              effectiveCredits <= 0 ||
              !isCreditsBurnReportFresh({
                report: effectiveReport,
                nowMs: preCommitNow,
                snapshotFetchedAtMs: effectiveFetchedAtMs,
                freshTtlMs: CREDITS_BURN_FRESH_TTL_MS,
              })
            ) {
              await abortWithRelease(
                `目标槽位「${input.provider}」的 credits 余额读数在切模前已过期或授权已关闭，已拒绝切换。`,
              );
            }
          }
        }
      }
    }

    if (
      handle &&
      isAntigravityFamily(input.provider, deps?.usageCache?.peekProviderMeta()) &&
      input.model?.trim()
    ) {
      const last = parseRecoverySwitches(source.metadata?.[RECOVERY_SWITCHES_METADATA_KEY]).at(-1);
      await handle
        .setMetadata({
          [SMART_ROUTER_TARGET_MODEL_METADATA_KEY]: {
            provider: input.provider,
            model: input.model.trim(),
            ...(!reservation && last?.status === "committed" && last.toProvider === input.provider
              ? { supersedes: last.id } : {}),
          },
        })
        .catch(() => {});
    }

    try {
      await (deps?.switchProvider ?? switchAgentProviderInPlace)({
        agentId: input.agentId,
        provider: input.provider,
        model: input.model,
        modeId: effectiveModeId,
        thinkingOptionId: input.thinkingOptionId ?? null,
        providerOptions: Object.keys(mergedProviderOptions).length ? mergedProviderOptions : null,
        text: input.prompt,
        messageId,
        serverId: null,
      });
    } catch (error) {
      if (reservation && handle && source) {
        await releaseRecoverySwitchIfUnchanged({
          handle,
          switchId: reservation.id,
          expectedFromProvider: source.provider,
        });
      }
      throw error;
    }

    const fastMetaPatch: Record<string, unknown> | undefined = explicitSwitchTier
      ? {
          [CODEX_FAST_PINNED_METADATA_KEY]: true,
          [CODEX_FAST_MANAGED_METADATA_KEY]: null,
          [CODEX_CREDITS_TIER_PROVIDER_KEY]: null,
        }
      : switchCodexFastManaged
        ? {
            [CODEX_FAST_MANAGED_METADATA_KEY]: switchCodexFastManaged,
            [CODEX_FAST_PINNED_METADATA_KEY]: null,
            [CODEX_CREDITS_TIER_PROVIDER_KEY]: switchCodexCreditsForced ? input.provider : null,
          }
        : !targetIsCodex &&
            (source?.metadata?.[CODEX_FAST_MANAGED_METADATA_KEY] ||
              source?.metadata?.[CODEX_CREDITS_TIER_PROVIDER_KEY])
          ? {
              [CODEX_FAST_MANAGED_METADATA_KEY]: null,
              [CODEX_CREDITS_TIER_PROVIDER_KEY]: null,
            }
          : undefined;
    const combinedPostSwitchPatch =
      mode.guardPatch || fastMetaPatch
        ? { ...(mode.guardPatch ?? {}), ...(fastMetaPatch ?? {}) }
        : undefined;

    if (handle && (combinedPostSwitchPatch || reservation)) {
      if (reservation) {
        await commitRecoverySwitch({
          handle,
          switchId: reservation.id,
          fallbackRecords: reservation.records,
          clearDelegationJobId: liveJob?.jobId ?? null,
          extraPatch: combinedPostSwitchPatch,
        }).catch((error) => {
          console.warn(
            "[smart-router:switch] failed to record post-switch metadata",
            input.agentId,
            error,
          );
        });
      } else if (combinedPostSwitchPatch && typeof handle.setMetadata === "function") {
        await handle.setMetadata(combinedPostSwitchPatch as never).catch((error) => {
          console.warn(
            "[smart-router:switch] failed to record post-switch metadata",
            input.agentId,
            error,
          );
        });
      }
    }

    return {
      ok: true,
      text: `Switched agent ${input.agentId} in-place to ${input.provider}/${input.model} and queued continuation prompt.`,
      agentId: input.agentId,
      serverId: selfServerId,
      provider: input.provider,
      model: input.model,
      modeId: effectiveModeId,
      messageId,
      strictCreditsGuardVersion: STRICT_CREDITS_GUARD_VERSION,
    };
  });
}

export function createSwitchAgentProviderTool(deps?: SwitchToolDeps): AgentToolDefinition {
  const nowFn = deps?.now ?? (() => Date.now());
  const fetchRemoteHealth =
    deps?.fetchRemoteHostHealth ??
    (async (serverId: string): Promise<HostHealthSnapshot | null> => {
      try {
        const raw = await invokePluginRpc<unknown>({
          serverId,
          pluginId: "paseo-smart-router",
          method: "smart-router.host-health",
          input: { refresh: false },
          timeoutMs: 4_000,
        });
        const parsed = hostHealthSnapshotSchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
      } catch {
        return null;
      }
    });

  const executeRemoteSwitch =
    deps?.executeRemoteSwitch ??
    (async (serverId: string, payload: LocalSwitchInput): Promise<ExecuteSwitchOutput> => {
      const raw = await invokePluginRpc<unknown>({
        serverId,
        pluginId: "paseo-smart-router",
        method: "smart-router.execute-switch",
        input: payload,
        timeoutMs: 25_000,
      });
      return executeSwitchOutputSchema.parse(raw);
    });

  return defineAgentTool({
    name: "switch_agent_provider",
    title: "Switch an agent's provider and model in-place",
    description:
      "Execute an in-place provider/model switch on an existing conversation and queue a continuation prompt. Pure execution tool: pass the exact destination provider, model, optional modeId/thinkingOptionId/providerOptions, and prompt.",
    input: switchAgentProviderInputSchema,
    async execute(input, { paseo: rawPaseo, agent: caller }) {
      // The tool may have been attached before the caller received its final labels.
      const denied = "[SR:READONLY_CAPABILITY_BLOCK] switch_agent_provider requires a verified writable caller. Return the request to the dispatcher.";
      if (!caller?.id || isReadOnlyCapabilitySession(caller)) throw new Error(denied);
      const live = (await rawPaseo.agents.ref(caller.id).refresh().catch(() => null))?.agent;
      if (!live || live.id !== caller.id || live.archivedAt || isReadOnlyCapabilitySession(live) ||
          await deps?.hasReadOnlyMarker?.(caller.id).catch(() => true)) throw new Error(denied);
      const paseo = deps?.wrapRemoteHosts ? deps.wrapRemoteHosts(rawPaseo) : rawPaseo;
      const targetServerId = input.serverId?.trim() || null;
      const selfServerId = await paseo.hosts
        .list()
        .then((directory) => directory.self?.serverId ?? null)
        .catch(() => null);

      const isRemoteTarget = Boolean(targetServerId && targetServerId !== selfServerId);
      const localPayload: LocalSwitchInput = {
        agentId: input.agentId,
        ...(input.expectedJobId !== undefined ? { expectedJobId: input.expectedJobId } : {}),
        provider: input.provider,
        model: input.model,
        ...(input.modeId !== undefined ? { modeId: input.modeId } : {}),
        ...(input.thinkingOptionId !== undefined
          ? { thinkingOptionId: input.thinkingOptionId }
          : {}),
        ...(input.providerOptions !== undefined ? { providerOptions: input.providerOptions } : {}),
        prompt: input.prompt,
        ...(input.crossFamilyReason !== undefined
          ? { crossFamilyReason: input.crossFamilyReason }
          : {}),
      };

      if (!isRemoteTarget) {
        const res = await executeAuthorizedLocalSwitch(localPayload, paseo, deps);
        return {
          text: res.text,
          structuredContent: res,
        };
      }

      // Cross-host switches MUST delegate authorization, budget reservation, and execution to the
      // target host's authoritative `smart-router.execute-switch` RPC (F1).
      const shouldTryAuthoritativeRpc =
        Boolean(deps?.executeRemoteSwitch) ||
        Boolean(input.expectedJobId) ||
        (!deps?.switchProvider && !deps?.fetchRemoteHostHealth);
      if (shouldTryAuthoritativeRpc) {
        // Older peers can accept the RPC while treating a quoted strict label as absent.
        const checkRemoteCapability = !deps?.executeRemoteSwitch || Boolean(deps?.fetchRemoteHostHealth);
        if (checkRemoteCapability) {
          const capHealth = await fetchRemoteHealth(targetServerId!).catch(() => null);
          if ((capHealth?.strictCreditsGuardVersion ?? 0) < STRICT_CREDITS_GUARD_VERSION) {
            const capRemote = await paseo.hosts.client(targetServerId!).catch(() => null);
            try {
              const capHandle = capRemote?.agents?.ref?.(input.agentId);
              const capSource = capHandle ? await refreshForRecovery(capHandle) : null;
              if (!capSource) {
                throw new Error(
                  `[SR:STRICT_BILLING_GUARD] 目标主机「${targetServerId}」尚未升级至 strictCreditsGuardVersion >= ${STRICT_CREDITS_GUARD_VERSION} 且无法核实源会话状态，拒绝跨主机切换。`,
                );
              }
              if (
                hasNoCreditsBurnOptOut(
                  (capSource.metadata as Record<string, unknown> | null | undefined) ?? null,
                  capSource.labels ?? null,
                )
              ) {
                throw new Error(
                  `[SR:STRICT_BILLING_GUARD] 目标主机「${targetServerId}」尚未升级至支持严格 credits v${STRICT_CREDITS_GUARD_VERSION} 护栏的 Smart Router，拒绝跨主机切换严格会话「${input.agentId}」。`,
                );
              }
            } finally {
              if (capRemote) await capRemote.dispose().catch(() => {});
            }
          }
        }
        try {
          const remoteRes = await executeRemoteSwitch(targetServerId!, localPayload);
          return {
            text: remoteRes.ok !== true || remoteRes.skipped || remoteRes.text.includes(targetServerId!)
              ? remoteRes.text
              : `Switched agent ${input.agentId} on ${targetServerId} in-place to ${input.provider}/${input.model} and queued continuation prompt.`,
            structuredContent: {
              ...remoteRes,
              serverId: remoteRes.serverId ?? targetServerId,
            },
          };
        } catch (error) {
          if (input.expectedJobId || !isRpcMethodMissingError(error)) {
            if (input.expectedJobId && isRpcMethodMissingError(error)) {
              throw new Error(
                `目标主机「${targetServerId}」未提供权威恢复切模接口（smart-router.execute-switch），拒绝绕过目标主机的计费、路由与预算校验执行交办切模。`,
              );
            }
            throw error;
          }
          // Non-delegated switch against an older peer without `smart-router.execute-switch`:
          // fall through to the legacy non-delegated path below (which still refuses active
          // quota delegations).
        }
      }

      // Legacy fallback strictly for non-delegated cross-host switches (or unit tests mocking
      // `fetchRemoteHostHealth` + `switchProvider` without remote RPC).
      if (deps?.ensureSettingsReady) {
        const ready = await deps.ensureSettingsReady();
        if (!ready) {
          throw new Error("本机智能路由配置尚未就绪，暂不允许执行跨引擎切换。");
        }
      }
      if (deps?.isSettingsUsable && !deps.isSettingsUsable()) {
        throw new Error("本机智能路由配置当前不可用或已损坏，暂不允许执行跨引擎切换。");
      }

      const remoteHealth = await fetchRemoteHealth(targetServerId!);
      if (!remoteHealth) {
        throw new Error(
          `无法确认目标主机「${targetServerId}」的权威策略与能力状态，已拒绝切换至「${input.provider}」。`,
        );
      }
      if (remoteHealth.disabledFamilies.length > 0) {
        const remoteFamily =
          remoteHealth.providerFamilies[input.provider] ?? inferBaseFamilyFromId(input.provider);
        if (
          isFamilyDisabled(remoteFamily, remoteHealth.disabledFamilies) ||
          (remoteFamily === "other" && !remoteHealth.availableProviders.includes(input.provider))
        ) {
          throw new Error(
            `目标主机「${remoteHealth.label}」策略已禁用 ${remoteFamily} 引擎族，拒绝切换至「${input.provider}」。`,
          );
        }
      }

      const remote = await paseo.hosts.client(targetServerId!).catch(() => null);
      try {
        const handle = remote?.agents?.ref?.(input.agentId);
        const nowMs = nowFn();
        const source = handle ? await refreshForRecovery(handle) : null;
        if (!source) {
          throw new Error(
            `无法读取目标主机「${targetServerId}」上的源会话「${input.agentId}」状态，拒绝绕过目标主机权威校验执行切模。`,
          );
        }
        const liveSource = source;
        if (
          liveSource &&
          hasNoCreditsBurnOptOut(
            (liveSource.metadata as Record<string, unknown> | null | undefined) ?? null,
            liveSource.labels ?? null,
          )
        ) {
          throw new Error(
            `[SR:STRICT_BILLING_GUARD] 目标主机「${targetServerId}」上的严格会话「${input.agentId}」标记了 smart-router.noCreditsBurn，必须经目标主机权威接口（smart-router.execute-switch）校验后方可切模。`,
          );
        }
        if (liveSource && isActiveDelegatedJob(liveSource, null, nowMs)) {
          throw new Error(
            `目标主机「${targetServerId}」上的会话「${input.agentId}」处于配额交办状态，必须经目标主机权威接口校验后方可切模。`,
          );
        }

        const providerMeta: ProviderFamilyLookup = Object.entries(
          remoteHealth.providerFamilies ?? {},
        ).map(([id, baseFamily]) => ({ id, baseFamily }));

        let targetProviderModes: readonly ProviderModeEntryLike[] | undefined;
        if (remote?.providers?.snapshot) {
          const snap = (await remote.providers.snapshot().catch(() => null)) as {
            entries?: Array<{ provider?: string; id?: string; modes?: readonly ProviderModeEntryLike[] }>;
            providers?: Array<{ provider?: string; id?: string; modes?: readonly ProviderModeEntryLike[] }>;
          } | null;
          const entries = snap?.entries ?? snap?.providers ?? [];
          targetProviderModes = entries.find((e) => (e.provider ?? e.id) === input.provider)?.modes;
        }

        if (!liveSource && !input.modeId?.trim()) {
          throw new Error(
            `无法读取源会话「${input.agentId}」的当前权限模式，为避免误升权，请显式指定 modeId。`,
          );
        }
        const mode = resolveProviderSwitchMode({
          source: liveSource,
          guardEnabled: remoteHealth.nativeUnattendedModeGuard === true,
          explicitModeId: input.modeId,
          targetProvider: input.provider,
          targetProviderOptions: input.providerOptions,
          targetProviderModes,
          providerMeta,
          nowMs,
        });
        if (!mode) {
          throw new Error(
            `无法在目标引擎「${input.provider}」安全保留当前会话权限模式「${liveSource?.currentModeId ?? "unknown"}」，请显式指定 modeId。`,
          );
        }
        const effectiveModeId = mode.modeId ?? null;
        const mergedProviderOptions = { ...input.providerOptions, ...mode.extraProviderOptions };
        const messageId = `${BOT_SWITCH_MESSAGE_PREFIX}${nowFn().toString(36)}-${randomBytes(3).toString("hex")}`;

        await (deps?.switchProvider ?? switchAgentProviderInPlace)({
          agentId: input.agentId,
          provider: input.provider,
          model: input.model,
          modeId: effectiveModeId,
          thinkingOptionId: input.thinkingOptionId ?? null,
          providerOptions: Object.keys(mergedProviderOptions).length ? mergedProviderOptions : null,
          text: input.prompt,
          messageId,
          serverId: targetServerId,
        });

        if (handle && mode.guardPatch) {
          await handle.setMetadata(mode.guardPatch).catch(() => {});
        }

        return {
          text: `Switched agent ${input.agentId} on ${targetServerId} in-place to ${input.provider}/${input.model} and queued continuation prompt.`,
          structuredContent: {
            ok: true,
            agentId: input.agentId,
            serverId: targetServerId,
            provider: input.provider,
            model: input.model,
            modeId: effectiveModeId,
            messageId,
          },
        };
      } finally {
        if (remote) await remote.dispose();
      }
    },
  });
}
