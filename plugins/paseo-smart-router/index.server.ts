import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { defineRpc } from "@getpaseo/plugin";
import type { PluginAccount, PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { isHiddenHelperAgent } from "./shared/bot-identity";
import {
  OPENING_RULE_GUIDANCE_METADATA_KEY,
  READONLY_CAPABILITY_METADATA_KEY,
  RECOVERY_CLAIM_METADATA_KEY,
  TOP_LEVEL_ROLE_PROMPT_METADATA_KEY,
  parseRecoveryClaimMetadata,
  readAgySubagentWaitGuardStamp,
  readTopLevelRolePromptStamp,
} from "./shared/route-metadata";
import {
  accountLoginCancelRpc,
  accountLoginStartRpc,
  accountLoginStatusRpc,
  accountLoginSubmitRpc,
  accountStateEventsSub,
  autoResumeEventsSub,
  cancelAutoResumeRpc,
  cancelErrorRetryRpc,
  clearCooldownRpc,
  clusterStatusRpc,
  errorRetryEventsSub,
  executeSwitchRpc,
  hostHealthRpc,
  manageProviderProfileRpc,
  routerDecisionsRpc,
  routerPreviewRpc,
  triggerErrorRetryNowRpc,
  type AccountStateChangeReason,
} from "./shared/rpc";
import {
  DEFAULT_SMART_ROUTER_CONFIG,
  SMART_ROUTER_PROVIDER_ID,
  clearCreditsAuthorization,
  isAuthorizedExpiringFreeCredits,
  normalizeSmartRouterConfigForWrite,
  parseSmartRouterConfig,
  smartRouterSettings,
  tryParseSmartRouterConfig,
  type SmartRouterConfig,
} from "./shared/settings";
import { isAntigravityFamily, isBuiltinOrPrefixedProviderId, type ProviderBaseFamily } from "./shared/provider-family";
import { hashAnonymousAccountId } from "./server/account-identity";
import { AccountLoginManager, type PostLoginRefreshOutcome } from "./server/account-login";
import { RuleReadGuardManager } from "./server/agy-rule-read-guard";
import { AgyScheduleHookManager } from "./server/agy-schedule-hook";
import { ExitGateBroker } from "./server/exit-gate-broker";
import { FreshContextAdvisoryCoordinator } from "./server/fresh-context-advisory";
import { ManagerBrakeManager } from "./server/manager-brake";
import { InterruptedTasksCoordinator } from "./server/interrupted-tasks";
import { createAntigravitySidebarUsageSource } from "./server/antigravity-usage-source";
import { AutoResumeCoordinator } from "./server/auto-resume";
import { ClusterHealthCollector } from "./server/cluster-health";
import { createDispatchBatchTool } from "./server/dispatch-batch";
import {
  excludedAdapterPatch,
  hasCodexWaitStamp,
  offerDispatchBatch,
  sessionGuidance,
  stampSessionAdapters,
} from "./server/session-adapters";
import { createClusterRoutingTool } from "./server/cluster-tool";
import { CloudGeminiUsageCollector } from "./server/cloud-gemini-usage";
import { createCloudGeminiUsageSource } from "./server/cloud-gemini-usage-source";
import { CodexResetCreditReminderCoordinator } from "./server/codex-reset-credit-reminders";
import { CooldownStore } from "./server/cooldown-store";
import { CyberPolicyFailoverCoordinator } from "./server/cyber-policy-failover";
import { DecisionLogStore } from "./server/decision-log";
import { createDeepSeekUsageSource } from "./server/deepseek-usage-source";
import { ErrorRetryCoordinator } from "./server/error-retry";
import { createFailureReporter } from "./server/failure-reporter";
import { invokePluginRpc } from "./server/host-rpc";
import { antigravitySessionWrap } from "./server/antigravity-launch";
import { PromptGuard, turnMessage } from "./server/prompt-guard";
import { StreamGuardCoordinator } from "./server/stream-guard";
import { NativeModeGuardCoordinator } from "./server/native-mode-guard";
import { ClaudeBypassRemovalCoordinator } from "./server/claude-bypass-removal";
import { PiFallbackCoordinator } from "./server/pi-fallback";
import {
  createProjectlessRemoteHosts,
  hasOwnerGradeAccount,
  type ProjectlessRemoteHosts,
} from "./server/projectless-paseo";
import { ProviderStatusCollector } from "./server/provider-status";
import { QuotaReboundCoordinator } from "./server/quota-rebound";
import { streamRecoverySnapshots } from "./server/recovery-feed";
import {
  discoverRetainedAccountDirs,
  manageNativeProviderProfile,
} from "./server/provider-profile-store";
import {
  buildRouterPreview,
  enforceStrictNoCreditsBurnAtOpen,
  handleAgentCreateBefore,
  reconcileChildBillingOnCreateAfter,
} from "./server/route-hook";
import { createAgentRecoveryLock } from "./server/recovery-switches";
import { reconcileCodexFastOnCreateAfter } from "./server/resume-lifecycle";
import { HostStateEpochTracker } from "./server/state-epoch";
import {
  createSwitchAgentProviderTool,
  executeAuthorizedLocalSwitch,
  type SwitchToolDeps,
} from "./server/switch-tool";
import {
  appendTopLevelRolePromptIfStamped,
  buildTopLevelRolePromptStamp,
  needsProviderMetaRefresh,
  reconcileTopLevelRolePromptOnCreateAfter,
} from "./server/top-level-role-prompt";
import { resolvePluginDataDir } from "./server/paths";
import { registerBlockedStopListener } from "./server/blocked-stop";
import { RsiAlertEmitter } from "./server/rsi-alert-emitter";
import { ProviderAuthHealthTracker } from "./server/provider-auth-health";
import { registerStateHealthListener } from "./server/state-health";
import { SmartRouterUsageCache, hasValidQuotaWindows } from "./server/usage-cache";
import { createSmartRouterUsageSource } from "./server/usage-source";
import {
  buildSmartRouterCatalogInput,
  computeSmartRouterCatalogSignature,
  createSmartRouterProvider,
} from "./server/virtual-provider";

type Paseo = PluginHandlerContext["paseo"];

const antigravityUsageRpc = defineRpc({
  name: "smart-router.antigravity-usage",
  input: z.object({}).strict(),
  output: z.object({
    report: z.object({
      sourceId: z.literal("antigravity"),
      status: z.literal("available"),
      observedAt: z.string(),
      windows: z.array(z.object({
        id: z.string(), remainingPct: z.number().nullable(), resetsAt: z.string().nullable(),
      })),
    }).nullable(),
  }),
});

export interface SmartRouterServerOverrides {
  usageCacheDeps?: ConstructorParameters<typeof SmartRouterUsageCache>[0];
  discoverRetainedDirs?: () => ReturnType<typeof discoverRetainedAccountDirs>;
  agyScheduleHookDeps?: ConstructorParameters<typeof AgyScheduleHookManager>[0];
  managerBrakeDeps?: ConstructorParameters<typeof ManagerBrakeManager>[0];
  freshContextAdvisoryDeps?: Partial<ConstructorParameters<typeof FreshContextAdvisoryCoordinator>[0]>;
  remoteProjectless?: ProjectlessRemoteHosts;
}

export function createSmartRouterServer(
  server: PluginServerContext,
  overrides?: SmartRouterServerOverrides,
) {
  const settings = server.registerSettings(smartRouterSettings);
  let currentConfig: SmartRouterConfig = DEFAULT_SMART_ROUTER_CONFIG;
  const wrapRemoteHosts = (paseo: Paseo): Paseo =>
    overrides?.remoteProjectless?.wrapPaseo(paseo) ?? paseo;
  const wrapCallerRemoteHosts = (
    ctx: Pick<PluginHandlerContext, "paseo"> & {
      readonly account?: PluginAccount;
      readonly origin?: PluginHandlerContext["origin"];
    },
  ): Paseo => overrides?.remoteProjectless?.wrapCallerPaseo(ctx) ?? ctx.paseo;
  // Persistent `plugin:paseo-smart-router` service-account client provided by Paseo >=0.22.5.
  // Never overwritten by caller-scoped handler `context.paseo` (which closes on handler return).
  const hasNativeServerPaseo = Boolean(server.paseo);
  let servicePaseo: Paseo | null = server.paseo ? wrapRemoteHosts(server.paseo) : null;
  let adoptRecoveryPaseo: ((paseo: Paseo) => void) | null = null;
  // Strictly for legacy unit-test mocks that omit `server.paseo`; no-op on live Paseo >=0.22.5.
  const ensureTestFallbackPaseo = (candidate: Paseo | null | undefined): Paseo | null => {
    if (hasNativeServerPaseo) return servicePaseo;
    if (!servicePaseo && candidate) {
      servicePaseo = wrapRemoteHosts(candidate);
      usageCache.rememberPaseo(servicePaseo);
      adoptRecoveryPaseo?.(servicePaseo);
      syncCatalogIfChanged();
      startRecovery(servicePaseo);
    }
    return servicePaseo ?? candidate ?? null;
  };
  const assertOwnerCaller = (
    ctx: Pick<PluginHandlerContext, "account" | "origin"> | { readonly account?: PluginAccount; readonly origin?: PluginHandlerContext["origin"] },
    action: string,
  ): void => {
    if (!hasOwnerGradeAccount(ctx.account, ctx.origin)) {
      throw new Error(`Owner permissions required for ${action}`);
    }
  };
  let settingsReady = false;
  let settingsValid = false;
  let hasLoadedSettingsOnce = false;
  let lastTrustedDisabledFamilies: ProviderBaseFamily[] = [];
  let lastTrustedProviderControls: SmartRouterConfig["providerControls"] = {};
  let warmupStarted = false;
  let publishedCatalogSig = "";
  let catalogRefreshInFlight = false;
  let catalogRefreshQueued = false;
  const recentlyReattachedIds = new Set<string>();
  // Track auto-protected attached children until `agent.create.after` confirms persistence (H1)
  // and track opened agents so provider switches (`reason: "create"`) never receive launch grace (H5).
  const pendingAutoStrictChildren = new Set<string>();
  const openedAgents = new Set<string>();
  // Server-side revocation guard for deleted/recreated slots so a stale `allowCreditsBurn: true`
  // can NEVER authorize credits consumption even if `settings.smart-router.write` conflicts (#12).
  const revokedCreditsBurnProviders = new Set<string>();
  const creditsReauthEpochByProvider = new Map<string, number>();
  const pendingCreditsReauth = new Set<Promise<void>>();
  const waitPendingCreditsReauth = async () => {
    while (pendingCreditsReauth.size > 0) {
      await Promise.allSettled(Array.from(pendingCreditsReauth));
    }
  };

  const hasCreditsAuthorization = (ctrl: SmartRouterConfig["providerControls"][string] | undefined) =>
    ctrl?.allowCreditsBurn === true || ctrl?.creditsKind !== undefined ||
    ctrl?.creditsExpiresAt !== undefined || ctrl?.creditsAccountKey !== undefined;

  const applyRevokedCreditsBurn = (cfg: SmartRouterConfig): SmartRouterConfig => {
    const persistedRevoked = usageCache.peekRevokedCreditsBurnProviders();
    if (revokedCreditsBurnProviders.size === 0 && persistedRevoked.size === 0) return cfg;
    let mutated = false;
    const nextControls = { ...cfg.providerControls };
    const allRevoked = new Set<string>([...revokedCreditsBurnProviders, ...persistedRevoked]);
    for (const providerId of allRevoked) {
      const existing = nextControls[providerId];
      if (existing && hasCreditsAuthorization(existing)) {
        nextControls[providerId] = clearCreditsAuthorization(existing);
        mutated = true;
      }
    }
    return mutated ? { ...cfg, providerControls: nextControls } : cfg;
  };

  const getConfig = () => applyRevokedCreditsBurn(currentConfig);
  const getAuthoritativeDisabledFamilies = (): readonly ProviderBaseFamily[] =>
    currentConfig.cluster.disabledFamilies;
  const stateEpoch = new HostStateEpochTracker();
  const cooldownStore = new CooldownStore();
  let getWaitingProvidersFn: () => string[] = () => [];
  const activeCandidates = () => {
    if (!settingsReady || !settingsValid || disposed) return [];
    const ids = new Set<string>(
      currentConfig.routes.flatMap((route) =>
        route.candidates
          .filter((c) => c.enabled && !currentConfig.providerControls[c.provider]?.paused)
          .map((c) => c.provider),
      ),
    );
    // Include standalone native waiting sessions and active cooldowns so existing timers cover them (H8).
    for (const provider of getWaitingProvidersFn()) ids.add(provider);
    for (const cd of cooldownStore.peekActive(Date.now())) {
      if (!currentConfig.providerControls[cd.provider]?.paused) ids.add(cd.provider);
    }
    return Array.from(ids);
  };
  const usageCache = new SmartRouterUsageCache({
    paseo: servicePaseo,
    getAntigravityProviders: activeCandidates,
    cooldownStore,
    canRecoverSubscription: providerId => {
      const ctrl = currentConfig.providerControls[providerId];
      if (!isSettingsUsable()) return undefined;
      return ctrl?.billingMode !== "metered" && !hasCreditsAuthorization(ctrl);
    },
    onSubscriptionRecovered: providerId => {
      revokedCreditsBurnProviders.delete(providerId);
      clusterHealth.invalidate();
      stateEpoch.bump("settings_changed", providerId);
      syncCatalogIfChanged();
    },
    ...overrides?.usageCacheDeps,
    getDisabledFamilies:
      overrides?.usageCacheDeps?.getDisabledFamilies ?? getAuthoritativeDisabledFamilies,
    getWeeklyCutoffPct:
      overrides?.usageCacheDeps?.getWeeklyCutoffPct ?? (() => getConfig().policy.weeklyCutoffPct),
  });
  const clusterHealth = new ClusterHealthCollector({ stateEpoch });
  let runtimeAlertsInvalid = false;
  const resolvedRouterDataDir =
    typeof server.dataDir === "string" && server.dataDir.trim()
      ? server.dataDir.trim()
      : resolvePluginDataDir();
  const rsiAlerts = new RsiAlertEmitter({
    pluginId: "paseo-smart-router",
    dataDir: resolvedRouterDataDir,
    getConfig: () => currentConfig.runtimeAlerts,
    isConfigInvalid: () => runtimeAlertsInvalid,
    getPaseo: () => servicePaseo,
    getSelfServerId: async () => server.host.id,
  });
  void rsiAlerts.recoverPendingClaims().catch(() => {});
  const providerAuthHealth = new ProviderAuthHealthTracker({
    dataDir: resolvedRouterDataDir,
    rsiAlerts,
    isPaused: (slotKey) => currentConfig.providerControls[slotKey]?.paused === true,
    now: overrides?.usageCacheDeps?.now,
  });

  const expectedStateHealthMarker = resolve(resolvedRouterDataDir, "state-health.json");
  const stopStateHealthAlerts = registerStateHealthListener((ev) => {
    if (disposed || ev.markerPath !== expectedStateHealthMarker) return;
    if (ev.operation === "saved") {
      void rsiAlerts.recordControlPlaneSuccess("state_write_failed", ev.file).catch(() => {});
      return;
    }
    if (ev.operation === "load") {
      void rsiAlerts
        .recordImmediate({
          eventClass: "hard_invariant_breach",
          code: "state_corruption",
          detailCode: ev.file,
          domainKey: ev.file,
          dedupeKey: `load:${ev.file}`,
        })
        .catch(() => {});
      return;
    }
    void rsiAlerts
      .recordControlPlaneFailure({
        code: "state_write_failed",
        attemptId: `${ev.file}:${ev.operation}:${Date.now()}:${randomUUID().slice(0, 6)}`,
        domainKey: ev.file,
        detailCode: ev.operation,
        error: ev.error,
      })
      .catch(() => {});
  });

  const stopBlockedStopAlerts = registerBlockedStopListener((ev) => {
    if (disposed) return;
    void rsiAlerts
      .recordControlPlaneFailure({
        code: "side_effect_blocked_cluster",
        attemptId: ev.agentId,
        domainKey: "side_effect",
        detailCode: ev.cause,
        origin: {
          agentId: ev.agentId,
          title: ev.title,
          labels: ev.labels,
          metadata: ev.metadata,
        },
      })
      .catch(() => {});
  });

  const decisionLog = new DecisionLogStore(undefined, {
    onAppended: (entry) => {
      if (disposed) return;
      if (entry.isMetered === true && entry.reason !== "manual_override") {
        void rsiAlerts
          .recordImmediate({
            eventClass: "unexpected_paid_api",
            code: "metered_fallback_selected",
            detailCode: entry.reason || "metered_fallback",
            domainKey: entry.provider,
            dedupeKey: entry.id,
            origin: { title: entry.agentTitle },
          })
          .catch(() => {});
      }
      if (
        entry.usingCreditsBurn === true &&
        getConfig().providerControls[entry.provider]?.allowCreditsBurn !== true
      ) {
        void rsiAlerts
          .recordImmediate({
            eventClass: "unexpected_paid_api",
            code: "credits_burn_breach",
            detailCode: entry.reason || "unauthorized_credits_burn",
            domainKey: entry.provider,
            dedupeKey: `credits:${entry.id}`,
            origin: { title: entry.agentTitle },
          })
          .catch(() => {});
      }
    },
  });
  const providerStatus = new ProviderStatusCollector({
    getConfig,
    isSettingsUsable: () => isSettingsUsable(),
  });
  const cloudGeminiCollector = new CloudGeminiUsageCollector({
    getConfig,
    isSettingsUsable: () => isSettingsUsable(),
    getPaseo: () => servicePaseo,
    homeOverride: overrides?.agyScheduleHookDeps?.homeOverride,
    onHealthObserved: (obs, batchId) => {
      if (disposed) return;
      void providerAuthHealth.observe([obs], batchId).catch(() => {});
    },
  });
  const codexResetCreditReminders = new CodexResetCreditReminderCoordinator({
    getConfig,
    isSettingsUsable: () => isSettingsUsable(),
    getAccountKey: (providerId) => usageCache.getStableAccountKey(providerId),
    getProviderMeta: () => usageCache.peekProviderMeta(),
  });
  const revokeAndClearProviderCreditsAuth = async (
    providerId: string,
    opts?: { deleteEntry?: boolean; isCurrent?: () => boolean },
  ): Promise<void> => {
    const stillActive = () => (opts?.isCurrent ? opts.isCurrent() : !disposed);
    if (!stillActive()) return;
    const deleteEntry = opts?.deleteEntry === true;
    const ctrl = currentConfig.providerControls[providerId];
    const hadCreditsAuth = hasCreditsAuthorization(ctrl);
    if (!hadCreditsAuth && !(deleteEntry && Object.hasOwn(currentConfig.providerControls, providerId))) {
      // Still persist revocation on account switch so a concurrent/stale reload cannot re-enable it.
      revokedCreditsBurnProviders.add(providerId);
      await usageCache.revokeCreditsAuthorization(providerId).catch(() => {});
      return;
    }
    revokedCreditsBurnProviders.add(providerId);
    await usageCache.revokeCreditsAuthorization(providerId).catch(() => {});
    if (!stillActive()) return;
    let persistedCleared = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!stillActive()) return;
      try {
        const readRes = await invokePluginRpc<{
          status?: string;
          revision?: string;
          values?: Record<string, unknown>;
        }>({
          serverId: null,
          pluginId: "paseo-smart-router",
          method: "settings.smart-router.read",
          input: {},
          timeoutMs: 3_000,
        });
        if (!stillActive()) return;
        if (readRes?.status !== "ready" || !readRes.revision || !readRes.values) {
          break;
        }
        const rawControls = readRes.values.providerControls;
        if (
          !rawControls ||
          typeof rawControls !== "object" ||
          Array.isArray(rawControls) ||
          !Object.hasOwn(rawControls, providerId)
        ) {
          persistedCleared = true;
          break;
        }
        const nextControls = { ...(rawControls as Record<string, unknown>) };
        if (deleteEntry) {
          delete nextControls[providerId];
        } else {
          const existingRaw = nextControls[providerId];
          if (existingRaw && typeof existingRaw === "object" && !Array.isArray(existingRaw)) {
            const cleaned: Record<string, unknown> = {
              ...(existingRaw as Record<string, unknown>),
              allowCreditsBurn: false,
            };
            delete cleaned.creditsKind;
            delete cleaned.creditsExpiresAt;
            delete cleaned.creditsAccountKey;
            nextControls[providerId] = cleaned;
          }
        }
        const parsedValues = tryParseSmartRouterConfig({
          ...readRes.values,
          providerControls: nextControls,
        });
        const nextValues = parsedValues.ok
          ? normalizeSmartRouterConfigForWrite(parsedValues.config)
          : { ...readRes.values, providerControls: nextControls };
        if (!stillActive()) return;
        const writeRes = await invokePluginRpc<{
          status?: string;
          ok?: boolean;
          error?: string;
        }>({
          serverId: null,
          pluginId: "paseo-smart-router",
          method: "settings.smart-router.write",
          input: {
            revision: readRes.revision,
            values: nextValues,
          },
          timeoutMs: 3_000,
        });
        if (!stillActive()) return;
        if (
          writeRes &&
          writeRes.status !== "conflict" &&
          writeRes.ok !== false &&
          !writeRes.error
        ) {
          persistedCleared = true;
          break;
        }
        if (writeRes?.status !== "conflict") {
          break;
        }
      } catch {
        break;
      }
    }
    if (!stillActive()) return;
    const postCtrl = currentConfig.providerControls[providerId];
    if (persistedCleared && !hasCreditsAuthorization(postCtrl)) {
      revokedCreditsBurnProviders.delete(providerId);
      await usageCache.clearCreditsAuthorizationRevocation(providerId).catch(() => {});
    }
  };

  const accountLogin = new AccountLoginManager({
    getDisabledFamilies: getAuthoritativeDisabledFamilies,
    getStateEpoch: () => ({
      instanceId: stateEpoch.instanceId,
      stateEpoch: stateEpoch.currentEpoch(),
    }),
    onLifecycleEvent: (reason, providerId) => {
      if (reason === "login_started") {
        // Fence out any superseded session's in-flight usage/provider probes before they commit.
        usageCache.invalidateHostProviders(providerId);
      }
      clusterHealth.invalidate();
      stateEpoch.bump(reason, providerId);
    },
    onLoginSucceeded: async (providerId, verified, ctx): Promise<PostLoginRefreshOutcome> => {
      const stillCurrent = () => (ctx ? ctx.isCurrent() : !disposed);
      if (!stillCurrent()) {
        return { ok: false, refreshedUsage: false, error: "superseded" };
      }
      // Capture previous account identity BEFORE clearing slot caches so an account switch
      // (or any login that cannot positively prove the exact same account) immediately revokes
      // prior credits authorization before any new session can inherit it (Finding #1).
      const prevAccountKey =
        usageCache.getStableAccountKey(providerId) ??
        (await usageCache.getLastKnownAccountKey(providerId).catch(() => null));
      if (!stillCurrent()) {
        return { ok: false, refreshedUsage: false, error: "superseded" };
      }
      const verifiedAccountKey = verified.accountId
        ? hashAnonymousAccountId("acct", verified.accountId)
        : null;
      const provedSameBeforeRefresh = Boolean(
        prevAccountKey && verifiedAccountKey && prevAccountKey === verifiedAccountKey,
      );
      if (!provedSameBeforeRefresh) {
        await revokeAndClearProviderCreditsAuth(providerId, {
          deleteEntry: false,
          isCurrent: stillCurrent,
        });
        if (!stillCurrent()) {
          return { ok: false, refreshedUsage: false, error: "superseded" };
        }
      }
      recentlyReattachedIds.delete(providerId);
      usageCache.invalidateHostProviders(providerId);
      usageCache.forgetAccountState(providerId);
      clusterHealth.invalidate();
      const api = servicePaseo;
      if (!api) {
        return { ok: false, refreshedUsage: false, error: "host_api_unavailable" };
      }
      const [providersRes, reportsRes] = await Promise.allSettled([
        usageCache.getHostProviders(api, { forceRefresh: true }),
        usageCache.refreshUsage(api, { forceRefresh: true, antigravityProviders: [providerId], forceAntigravity: true }),
      ]);
      if (!stillCurrent()) {
        return { ok: false, refreshedUsage: false, error: "superseded" };
      }
      const postAccountKey = usageCache.getStableAccountKey(providerId);
      if (provedSameBeforeRefresh && (!postAccountKey || postAccountKey !== prevAccountKey)) {
        await revokeAndClearProviderCreditsAuth(providerId, {
          deleteEntry: false,
          isCurrent: stillCurrent,
        });
        if (!stillCurrent()) {
          return { ok: false, refreshedUsage: false, error: "superseded" };
        }
      }
      const meta = await usageCache.getProviderMeta(false).catch(() => []);
      if (!stillCurrent()) {
        return { ok: false, refreshedUsage: false, error: "superseded" };
      }
      syncCatalogIfChanged();
      if (providersRes.status === "rejected" || reportsRes.status === "rejected") {
        return { ok: false, refreshedUsage: false, error: "refresh_failed" };
      }
      const targetReports = reportsRes.value.filter((r) => r.sourceId === providerId);
      const targetMeta = meta.find((m) => m.id === providerId);
      if (targetReports.length > 1) {
        usageCache.invalidateHostProviders(providerId);
        return { ok: false, refreshedUsage: false, error: "conflicting_identity_reports" };
      }
      if (verified.accountId) {
        const resolvedId = usageCache.getSlotResolvedAccountId(providerId);
        if (
          resolvedId &&
          resolvedId.trim().toLowerCase() !== verified.accountId.trim().toLowerCase()
        ) {
          usageCache.invalidateHostProviders(providerId);
          return { ok: false, refreshedUsage: false, error: "identity_mismatch" };
        }
      }
      if (verified.accountLabel) {
        const expectedAcct = verified.accountLabel.trim().toLowerCase();
        const mismatched = targetReports.some(
          (r) =>
            typeof r.accountLabel === "string" &&
            r.accountLabel.trim().length > 0 &&
            r.accountLabel.trim().toLowerCase() !== expectedAcct,
        );
        if (mismatched) {
          usageCache.invalidateHostProviders(providerId);
          return { ok: false, refreshedUsage: false, error: "identity_mismatch" };
        }
      }
      if (targetReports.some((r) => r.status === "error")) {
        return { ok: false, refreshedUsage: false, error: "probe_error" };
      }
      if (targetReports.some(hasValidQuotaWindows)) {
        return { ok: true, refreshedUsage: true };
      }
      if (
        targetReports.some((r) => r.authStatus === "authenticated") ||
        targetMeta?.authStatus === "authenticated"
      ) {
        if (targetReports.length === 0) {
          // Paseo's usage-source discovery caches discovered accounts for 60s; schedule a follow-up refresh.
          usageCache.scheduleBackgroundRefresh(62_000);
        }
        return { ok: true, refreshedUsage: false };
      }
      // On macOS Keychain-backed Claude slots, disk inspection stays "unknown" while post-login
      // CLI auth just proved login; inside Paseo's 60s discovery TTL, accept auth_only and refresh later.
      if (
        targetReports.length === 0 &&
        targetMeta &&
        targetMeta.authStatus !== "unauthenticated" &&
        !targetMeta.hasApiKeyEnv &&
        !targetMeta.usesExternalOAuthToken &&
        !targetMeta.invalidHomeConfig
      ) {
        usageCache.scheduleBackgroundRefresh(62_000);
        return { ok: true, refreshedUsage: false };
      }
      return { ok: false, refreshedUsage: false, error: "target_unconfirmed" };
    },
  });
  const reporter = createFailureReporter(server);
  const agentRecoveryLock = createAgentRecoveryLock();
  let initialSettingsReadPromise: Promise<void> = Promise.resolve();
  const isSettingsUsable = (): boolean =>
    !disposed && settingsReady && settingsValid && hasLoadedSettingsOnce;
  const ensureSettingsReady = async (): Promise<boolean> => {
    if (!hasLoadedSettingsOnce) {
      await initialSettingsReadPromise.catch(() => {});
    }
    return hasLoadedSettingsOnce;
  };
  const ruleReadGuard = new RuleReadGuardManager({
    paseoHome: overrides?.agyScheduleHookDeps?.paseoHome,
    homeOverride: overrides?.agyScheduleHookDeps?.homeOverride,
  });
  const hasReadOnlyMarker = (id: string) => ruleReadGuard.hasReadOnlyMarker(id);
  const switchToolDeps: SwitchToolDeps = {
    hasReadOnlyMarker,
    getConfig,
    ensureSettingsReady,
    isSettingsUsable,
    usageCache,
    cooldownStore,
    recoveryLock: agentRecoveryLock,
    wrapRemoteHosts,
  };
  const switchAgentProviderTool = createSwitchAgentProviderTool(switchToolDeps);
  const dispatchBatchTool = createDispatchBatchTool({
    getConfig, isSettingsUsable, usageCache, cooldownStore, clusterHealth, providerStatus,
  });
  const clusterRoutingTool = createClusterRoutingTool({
    getConfig,
    usageCache,
    cooldownStore,
    clusterHealth,
    stateEpoch,
    wrapRemoteHosts,
  });

  const handlingFailureClaims = new Map<string, Set<string>>();
  const isHandlingFailure = (id: string) => (handlingFailureClaims.get(id)?.size ?? 0) > 0;
  const piFallback = new PiFallbackCoordinator({
    reporter,
    getConfig,
    isSettingsUsable,
    recoveryLock: agentRecoveryLock,
    usageCache,
    cooldownStore,
    decisionLog,
  });
  const streamGuard = new StreamGuardCoordinator({
    getConfig,
    isSettingsUsable,
    notifications: server.notifications,
    dataDir: server.dataDir,
  });
  const isStreamGuardSuppressed = (
    agentId: string,
    turnId: string | null | undefined,
    metadata: Readonly<Record<string, unknown>> | null | undefined,
    referenceMs: number,
    lastUserMessageAt?: string | null,
  ) => streamGuard.isSuppressingRecovery(agentId, turnId, metadata, referenceMs, lastUserMessageAt);
  const cyberPolicyFailover = new CyberPolicyFailoverCoordinator(reporter, {
    handlingFailure: isHandlingFailure,
    isStreamGuardSuppressed,
    isEnabled: () => isSettingsUsable() && currentConfig.recovery.enabled,
    getConfig,
    recoveryLock: agentRecoveryLock,
    usageCache,
    cooldownStore,
    decisionLog,
    providerStatus,
  });
  const claimedPermissions = new Map<string, number>();
  const PERMISSION_CLAIM_TTL_MS = 30_000;
  const tryClaimPermissionRequest = (agentId: string, requestId: string): boolean => {
    const now = Date.now();
    for (const [k, ts] of claimedPermissions) {
      if (now - ts > PERMISSION_CLAIM_TTL_MS) claimedPermissions.delete(k);
    }
    const key = `${agentId}:${requestId}`;
    if (claimedPermissions.has(key)) return false;
    claimedPermissions.set(key, now);
    return true;
  };
  const releaseClaimedPermissionRequest = (agentId: string, requestId: string): void => {
    claimedPermissions.delete(`${agentId}:${requestId}`);
  };
  const prompts = new PromptGuard(undefined, server.dataDir);
  const nativeModeGuard = new NativeModeGuardCoordinator({
    hasReadOnlyMarker,
    getConfig,
    isSettingsUsable,
    usageCache,
    tryClaimRequest: tryClaimPermissionRequest,
    releaseClaimedRequest: releaseClaimedPermissionRequest,
  });
  const claudeBypassRemoval = new ClaudeBypassRemovalCoordinator({
    hasReadOnlyMarker,
    getConfig,
    isSettingsUsable,
    getProviderMeta: async () => usageCache.getProviderMeta(false).catch(() => usageCache.peekProviderMeta()),
    tryClaimRequest: tryClaimPermissionRequest,
    releaseClaimedRequest: releaseClaimedPermissionRequest,
    homeDir: overrides?.agyScheduleHookDeps?.homeOverride,
    paseoHome: overrides?.agyScheduleHookDeps?.paseoHome,
  });
  const isAgySubagentWaitGuardEnabled = (): boolean =>
    isSettingsUsable() && currentConfig.policy.antigravitySubagentWaitGuard === true;
  const agyScheduleHook = new AgyScheduleHookManager(overrides?.agyScheduleHookDeps);
  const managerBrake = new ManagerBrakeManager(overrides?.managerBrakeDeps);
  const exitGateBroker = new ExitGateBroker({
    checker: prompts.checker,
    paseoHome: overrides?.agyScheduleHookDeps?.paseoHome,
    dataDir: server.dataDir,
  });
  const freshContextAdvisory = new FreshContextAdvisoryCoordinator({
    getConfig,
    isSettingsUsable,
    getProviderMeta: () => usageCache.peekProviderMeta(),
    dataDir: resolvedRouterDataDir,
    paseoHome: overrides?.agyScheduleHookDeps?.paseoHome,
    homeDir: overrides?.agyScheduleHookDeps?.homeOverride,
    ...overrides?.freshContextAdvisoryDeps,
  });
  const stopCheckerStateSub = prompts.checker.subscribeStateChange(() => {
    if (disposed) return;
    void exitGateBroker
      .sync(isSettingsUsable() ? currentConfig.policy.exitGates : null)
      .catch((error) => {
        console.warn("[smart-router:exit-gate-broker] sync failed", error);
      });
  });
  let managerBrakeReconciled = false;
  let managerBrakeReconcileInFlight = false;
  const triggerManagerBrakeReconcile = (paseo: Paseo) => {
    if (
      disposed ||
      !isSettingsUsable() ||
      currentConfig.policy.antigravityManagerInlineBrake?.enabled !== true ||
      managerBrakeReconciled ||
      managerBrakeReconcileInFlight
    ) {
      return;
    }
    managerBrakeReconcileInFlight = true;
    void managerBrake
      .reconcileAll(paseo)
      .then((ok) => {
        if (!disposed && ok) managerBrakeReconciled = true;
      })
      .catch((error) => {
        console.warn("[smart-router:manager-brake] startup reconcile failed", error);
      })
      .finally(() => {
        managerBrakeReconcileInFlight = false;
      });
  };
  const autoResume = new AutoResumeCoordinator(reporter, {
    getConfig,
    isSettingsUsable,
    recoveryLock: agentRecoveryLock,
    usageCache,
    cooldownStore,
    decisionLog,
    providerStatus,
    persistentPaseo: servicePaseo,
  });
  getWaitingProvidersFn = () => autoResume.getWaitingProviders();
  let recoveryStarted = false;
  let recoveryCompleted = false;
  let guardRecoveryStarted = false;
  let claudeBypassRecoveryStarted = false;
  let interruptedTasksStarted = false;
  let streamGuardStarted = false;
  const errorRetry = new ErrorRetryCoordinator(reporter, {
    recoveryLock: agentRecoveryLock,
    handlingFailure: isHandlingFailure,
    isStreamGuardSuppressed,
    isEnabled: () =>
      isSettingsUsable() && currentConfig.recovery.enabled && currentConfig.recovery.errorRetryEnabled,
    isSettingsUsable,
    getConfig,
    usageCache,
    cooldownStore,
    persistentPaseo: servicePaseo,
  });
  adoptRecoveryPaseo = (paseo: Paseo) => {
    autoResume.adoptPaseo(paseo);
    errorRetry.adoptPaseo(paseo);
  };
  const interruptedTasks = new InterruptedTasksCoordinator(reporter, {
    recoveryLock: agentRecoveryLock,
    getConfig,
    isSettingsUsable,
    usageCache,
    cooldownStore,
  });
  const quotaRebound = new QuotaReboundCoordinator({
    paseo: servicePaseo,
    getConfig,
    isSettingsUsable,
    isRecoveryReady: () => !currentConfig.recovery.enabled || recoveryCompleted,
    hasPendingRecoveryWork: (matches) => autoResume.hasActiveWork(matches) || errorRetry.hasActiveWork(matches),
    cooldownStore,
    usageCache,
    clusterHealth,
    triggerAutoResumeWake: (paseo, req) => autoResume.triggerReboundWake(paseo, req),
  });

  const triggerCatalogRefresh = () => {
    const api = servicePaseo;
    if (!api) return;
    if (catalogRefreshInFlight) {
      catalogRefreshQueued = true;
      return;
    }
    catalogRefreshInFlight = true;
    void api.providers
      .refresh({ providers: [SMART_ROUTER_PROVIDER_ID as never] })
      .catch(() => {})
      .finally(() => {
        catalogRefreshInFlight = false;
        if (catalogRefreshQueued) {
          catalogRefreshQueued = false;
          triggerCatalogRefresh();
        }
      });
  };

  const syncCatalogIfChanged = () => {
    const nowMs = Date.now();
    const nextSig = computeSmartRouterCatalogSignature(
      buildSmartRouterCatalogInput({
        config: currentConfig,
        usageCache,
        cooldownStore,
        providerStatus,
        nowMs,
      }),
    );
    if (!servicePaseo) return;
    if (nextSig !== publishedCatalogSig) {
      publishedCatalogSig = nextSig;
      triggerCatalogRefresh();
    }
  };

  let disposed = false;
  const PERMISSION_BEFORE_TOTAL_BUDGET_MS = 2_500;
  let stopPermissionBefore: (() => void) | null = null;
  let stopPermissionRequestEvents: (() => void) | null = null;
  const syncPermissionBeforeHook = () => {
    const guardEnabled =
      isSettingsUsable() && currentConfig.policy.nativeUnattendedModeGuard === true;
    const bypassRemovalEnabled =
      isSettingsUsable() && currentConfig.policy.claudeBypassCompoundRemoval === true;
    const shouldRegister = guardEnabled || bypassRemovalEnabled;
    if (!guardEnabled) {
      guardRecoveryStarted = false;
      nativeModeGuard.reset(isSettingsUsable());
      if (stopPermissionRequestEvents) {
        const stop = stopPermissionRequestEvents;
        stopPermissionRequestEvents = null;
        stop();
      }
    } else if (!stopPermissionRequestEvents && servicePaseo && typeof servicePaseo.observeEvents === "function") {
      const api = servicePaseo;
      const obs = api.observeEvents(["agent_permission_request"]);
      const unsub = obs.subscribe({
        snapshot: () => {},
        update: (msg) => {
          if (disposed || !msg || typeof msg !== "object" || msg.type !== "agent_permission_request") return;
          const payload = msg.payload as { agentId?: string; request?: { id?: string } } | undefined;
          if (payload?.agentId && payload.request?.id) {
            nativeModeGuard.onPermissionSurfaced(payload.agentId, payload.request.id, api);
          }
        },
      });
      stopPermissionRequestEvents = () => {
        unsub();
        void obs.release().catch(() => {});
      };
    }
    if (!bypassRemovalEnabled) {
      claudeBypassRecoveryStarted = false;
      claudeBypassRemoval.reset();
    }
    if (shouldRegister && !stopPermissionBefore) {
      stopPermissionBefore = server.addHook("agent.permission.before", async (payload, ctx) => {
        const api = ensureTestFallbackPaseo(ctx.paseo) ?? ctx.paseo;
        // Single shared 2.5 s deadline across both coordinators (never 2.5 s + 2.5 s = 5 s).
        const controller = new AbortController();
        const onParentAbort = () => controller.abort();
        if (ctx.signal?.aborted) {
          controller.abort();
        } else {
          ctx.signal?.addEventListener("abort", onParentAbort, { once: true });
        }
        const timer = setTimeout(() => controller.abort(), PERMISSION_BEFORE_TOTAL_BUDGET_MS);
        timer.unref?.();
        try {
          const bypassDecision = await claudeBypassRemoval.onPermissionBefore(payload, api, controller.signal);
          if (bypassDecision && bypassDecision.type !== "passthrough") {
            return bypassDecision;
          }
          if (controller.signal.aborted) return { type: "passthrough" };
          return await nativeModeGuard.onPermissionBefore(payload, api, controller.signal);
        } finally {
          clearTimeout(timer);
          ctx.signal?.removeEventListener("abort", onParentAbort);
        }
      });
    } else if (!shouldRegister && stopPermissionBefore) {
      const stop = stopPermissionBefore;
      stopPermissionBefore = null;
      stop();
    }
  };
  const startRecovery = (paseo: Paseo) => {
    if (disposed || !settingsReady) return;
    if (!interruptedTasksStarted) {
      interruptedTasksStarted = true;
      void interruptedTasks.start(paseo).catch((error) => {
        interruptedTasksStarted = false;
        console.warn("[smart-router:interrupted-tasks] startup watch/scan failed", error);
      });
    }
    if (isSettingsUsable() && currentConfig.policy.nativeUnattendedModeGuard && !guardRecoveryStarted) {
      guardRecoveryStarted = true;
      void nativeModeGuard.recover(paseo).catch(error => {
        guardRecoveryStarted = false;
        console.warn("[smart-router:native-mode-guard] startup recovery failed", error);
      });
    }
    if (isSettingsUsable() && currentConfig.policy.claudeBypassCompoundRemoval && !claudeBypassRecoveryStarted) {
      claudeBypassRecoveryStarted = true;
      void claudeBypassRemoval.recover(paseo).catch((error) => {
        claudeBypassRecoveryStarted = false;
        console.warn("[smart-router:claude-bypass-removal] startup recovery failed", error);
      });
    }
    if (isSettingsUsable() && currentConfig.policy.streamRunawayGuard && !streamGuardStarted) {
      streamGuardStarted = true;
      void streamGuard.start(paseo).catch((error) => {
        streamGuardStarted = false;
        console.warn("[smart-router:stream-guard] startup scan failed", error);
      });
    }
    triggerManagerBrakeReconcile(paseo);
    if (recoveryStarted || !currentConfig.recovery.enabled) return;
    recoveryStarted = true;
    recoveryCompleted = false;
    void Promise.all([
      cyberPolicyFailover.recover(paseo),
      autoResume.recover(paseo),
      currentConfig.recovery.errorRetryEnabled && errorRetry.recover(paseo),
    ])
      .then(() => {
        if (!disposed) recoveryCompleted = true;
      })
      .catch((error) => {
        recoveryStarted = false;
        recoveryCompleted = false;
        console.warn("[smart-router] startup recovery failed", error);
      });
  };

  const applySettingsState = (state: { status: string; values?: SmartRouterConfig }) => {
    const previous = currentConfig.recovery;
    const prevDisabledFamilies = new Set(currentConfig.cluster.disabledFamilies);
    settingsReady = state.status === "ready";
    if (state.status === "ready" && state.values) {
      const parsed = tryParseSmartRouterConfig(state.values);
      settingsValid = parsed.ok;
      runtimeAlertsInvalid = parsed.runtimeAlertsInvalid;
      void rsiAlerts.syncConfigHealth().catch(() => {});
      if (parsed.ok) {
        const isPostHydrationUpdate = hasLoadedSettingsOnce;
        currentConfig = parsed.config;
        hasLoadedSettingsOnce = true;
        lastTrustedDisabledFamilies = [...currentConfig.cluster.disabledFamilies];
        // Clear revocation on explicit grant removal OR on a post-hydration explicit re-authorization
        // whose expiring_free metadata matches the slot's verified live account identity.
        // Startup hydration alone never clears revocations.
        const touchedProviders = new Set<string>([
          ...Object.keys(lastTrustedProviderControls),
          ...Object.keys(currentConfig.providerControls),
        ]);
        for (const providerId of touchedProviders) {
          const previousCtrl = lastTrustedProviderControls[providerId];
          const nextCtrl = currentConfig.providerControls[providerId];
          if (hasCreditsAuthorization(previousCtrl) && !hasCreditsAuthorization(nextCtrl)) {
            creditsReauthEpochByProvider.set(
              providerId,
              (creditsReauthEpochByProvider.get(providerId) ?? 0) + 1,
            );
            revokedCreditsBurnProviders.delete(providerId);
            void usageCache.clearCreditsAuthorizationRevocation(providerId).catch(() => {});
            continue;
          }
          const explicitAuthChanged =
            isPostHydrationUpdate &&
            (previousCtrl?.allowCreditsBurn !== nextCtrl?.allowCreditsBurn ||
              previousCtrl?.creditsKind !== nextCtrl?.creditsKind ||
              previousCtrl?.creditsExpiresAt !== nextCtrl?.creditsExpiresAt ||
              previousCtrl?.creditsAccountKey !== nextCtrl?.creditsAccountKey);
          if (
            explicitAuthChanged &&
            nextCtrl?.allowCreditsBurn === true &&
            nextCtrl.creditsKind === "expiring_free"
          ) {
            const reauthEpoch = (creditsReauthEpochByProvider.get(providerId) ?? 0) + 1;
            creditsReauthEpochByProvider.set(providerId, reauthEpoch);
            const expectedCtrl = nextCtrl;
            let task!: Promise<void>;
            task = (async () => {
              const verification = await usageCache
                .refreshDefaultHomeApiKeys({ creditsProviders: [providerId] })
                .catch(() => null);
              if (
                !verification?.verified ||
                disposed ||
                !settingsReady ||
                !settingsValid ||
                creditsReauthEpochByProvider.get(providerId) !== reauthEpoch
              ) {
                return;
              }
              const latestCtrl = currentConfig.providerControls[providerId];
              if (
                latestCtrl?.allowCreditsBurn !== true ||
                latestCtrl.creditsKind !== "expiring_free" ||
                latestCtrl.creditsExpiresAt !== expectedCtrl.creditsExpiresAt ||
                latestCtrl.creditsAccountKey !== expectedCtrl.creditsAccountKey
              ) {
                return;
              }
              const verifiedAccountKey = Object.hasOwn(
                verification.accountKeysByProvider,
                providerId,
              )
                ? verification.accountKeysByProvider[providerId]
                : usageCache.getStableAccountKey(providerId);
              if (
                isAuthorizedExpiringFreeCredits(latestCtrl, {
                  nowMs: overrides?.usageCacheDeps?.now?.() ?? Date.now(),
                  accountKey: verifiedAccountKey,
                })
              ) {
                const cleared = await usageCache
                  .clearCreditsAuthorizationRevocation(
                    providerId,
                    verification.revocationSeqByProvider[providerId],
                  )
                  .catch(() => false);
                if (cleared) {
                  revokedCreditsBurnProviders.delete(providerId);
                  if (!disposed) {
                    clusterHealth.invalidate();
                    stateEpoch.bump("settings_changed", providerId);
                    syncCatalogIfChanged();
                  }
                }
              }
            })().finally(() => {
              pendingCreditsReauth.delete(task);
            });
            pendingCreditsReauth.add(task);
          }
        }
        lastTrustedProviderControls = { ...currentConfig.providerControls };
        const nextCutoff = currentConfig.policy.weeklyCutoffPct;
        void cooldownStore.reconcileOmpThresholdCooldown(nextCutoff).catch(() => {});
        const cachedReports = usageCache.peekReports();
        if (cachedReports.length > 0) {
          void cooldownStore.observeOmpQuota(cachedReports, Date.now(), false, nextCutoff).catch(() => {});
        }
      } else {
        // Parse failure: keep last trusted disabledFamilies & pause restrictions, never authorize credits burn (P1 #11).
        const safeControls: SmartRouterConfig["providerControls"] = {};
        for (const [id, ctrl] of Object.entries(lastTrustedProviderControls)) {
          safeControls[id] = clearCreditsAuthorization(ctrl);
        }
        currentConfig = {
          ...DEFAULT_SMART_ROUTER_CONFIG,
          providerControls: safeControls,
          cluster: {
            ...DEFAULT_SMART_ROUTER_CONFIG.cluster,
            disabledFamilies: [...lastTrustedDisabledFamilies],
          },
        };
      }
    } else if (state.status === "ready") {
      currentConfig = DEFAULT_SMART_ROUTER_CONFIG;
      settingsValid = true;
      hasLoadedSettingsOnce = true;
      lastTrustedDisabledFamilies = [];
      lastTrustedProviderControls = {};
      revokedCreditsBurnProviders.clear();
    } else {
      settingsValid = false;
      // Preserve last trusted host disabledFamilies and pause controls during transient loading/reload states (P1 #11).
      const safeControls: SmartRouterConfig["providerControls"] = {};
      for (const [id, ctrl] of Object.entries(lastTrustedProviderControls)) {
        safeControls[id] = clearCreditsAuthorization(ctrl);
      }
      currentConfig = {
        ...DEFAULT_SMART_ROUTER_CONFIG,
        providerControls: safeControls,
        cluster: {
          ...DEFAULT_SMART_ROUTER_CONFIG.cluster,
          disabledFamilies: [...lastTrustedDisabledFamilies],
        },
      };
    }

    const nextDisabledFamilies = new Set(currentConfig.cluster.disabledFamilies);
    let disabledFamiliesChanged = prevDisabledFamilies.size !== nextDisabledFamilies.size;
    for (const family of nextDisabledFamilies) {
      if (!prevDisabledFamilies.has(family)) {
        disabledFamiliesChanged = true;
        accountLogin.cancelByFamily(family);
      }
    }
    if (disabledFamiliesChanged) {
      usageCache.invalidateHostProviders();
    }
    clusterHealth.invalidate();
    stateEpoch.bump("settings_changed");
    syncCatalogIfChanged();
    syncPermissionBeforeHook();
    if (!isSettingsUsable() || !currentConfig.policy.streamRunawayGuard) {
      streamGuardStarted = false;
    }
    streamGuard.onPolicyChanged(servicePaseo);
    void prompts
      .sync(isSettingsUsable() && !disposed ? currentConfig.policy.promptGuard : undefined)
      .then(() => {
        if (!disposed) {
          void exitGateBroker.sync(isSettingsUsable() ? currentConfig.policy.exitGates : null).catch((error) => {
            console.warn("[smart-router:exit-gate-broker] sync failed", error);
          });
        }
      })
      .catch(() => {
        prompts.checker.stop();
        void exitGateBroker.sync(null).catch(() => {});
      });
    if (settingsReady && settingsValid && hasLoadedSettingsOnce && !disposed) {
      const nextBrakePolicy = currentConfig.policy.antigravityManagerInlineBrake;
      if (nextBrakePolicy?.enabled !== true) {
        managerBrakeReconciled = false;
      }
      void agyScheduleHook
        .sync({ enabled: currentConfig.policy.antigravitySubagentWaitGuard === true })
        .catch((error) => {
          console.warn("[smart-router:agy-schedule-hook] sync failed", error);
        });
      void managerBrake.syncPolicy(nextBrakePolicy).catch((error) => {
        console.warn("[smart-router:manager-brake] policy sync failed", error);
      });
      void ruleReadGuard.syncPolicy(currentConfig.policy.exitGates?.ruleReadGuard === true).catch((error) => {
        console.warn("[smart-router:rule-read-guard] policy sync failed", error);
      });
    } else if (hasLoadedSettingsOnce && !disposed) {
      void ruleReadGuard.syncPolicy(false).catch(() => {});
    }
    if (settingsReady && !warmupStarted && !disposed) {
      warmupStarted = true;
      usageCache.startBackgroundWarmup();
      providerStatus.start();
      cloudGeminiCollector.start();
    } else if (settingsReady && !disposed) {
      cloudGeminiCollector.onPolicyChanged();
      if (currentConfig.policy.providerStatus.enabled) {
        providerStatus.scheduleBackgroundRefresh(250);
      }
    }
    if (
      !previous.enabled ||
      (!previous.errorRetryEnabled && currentConfig.recovery.errorRetryEnabled)
    ) {
      recoveryStarted = false;
    }
    if (servicePaseo) {
      void usageCache.scheduleAntigravityRefresh(servicePaseo);
      startRecovery(servicePaseo);
      if (isSettingsUsable() && currentConfig.recovery.enabled) {
        autoResume.onConfigChanged(servicePaseo);
      }
    }
  };

  initialSettingsReadPromise = settings
    .read()
    .then(applySettingsState)
    .catch((error) => console.warn("[smart-router] recovery initialization failed", error));
  const stopSettings = settings.subscribe((state) => {
    applySettingsState(state);
  });
  const stopUsageSub = usageCache.subscribe((event) => {
    syncCatalogIfChanged();
    // Only invalidate cluster & advance stateEpoch when cached data actually changed from a
    // previously observed snapshot—never on cold read-only hydration inside preview/cluster RPCs (H4).
    if (!event.initialHydration) {
      clusterHealth.invalidate();
      stateEpoch.bump(
        event.kind === "host_providers" ? "host_providers_refreshed" : "usage_refreshed",
      );
    }
    if (event.kind === "usage" && servicePaseo) {
      void codexResetCreditReminders
        .observeReports(usageCache.peekReports(), servicePaseo)
        .catch((error) => {
          console.warn("[smart-router:codex-reset-credits] reminder check failed", error);
        });
    }
  });
  const stopProviderStatusSub = providerStatus.subscribe(() => {
    clusterHealth.invalidate();
    stateEpoch.bump("usage_refreshed");
    syncCatalogIfChanged();
  });
  const stopObservationSub = usageCache.subscribeObservations((samples, observedNowMs) => {
    void quotaRebound.observeSamples(samples, servicePaseo, observedNowMs).catch((error) => {
      console.warn("[smart-router:quota-rebound] observation failed", error);
    });
  });
  const stopRefreshCycleSub = usageCache.subscribeRefreshCycle((cycle) => {
    quotaRebound.onRefreshCycle(cycle, servicePaseo);
    if (cycle.authObservations && cycle.authObservations.length > 0 && !disposed) {
      void providerAuthHealth.observe(cycle.authObservations, `${cycle.source}-${cycle.refreshSeq}`).catch(() => {});
    }
    if (!disposed) {
      void rsiAlerts.observeProcessMemory().catch(() => {});
    }
    if (cycle.source === "base" && servicePaseo) {
      void codexResetCreditReminders
        .observeReports(usageCache.peekReports(), servicePaseo)
        .catch((error) => {
          console.warn("[smart-router:codex-reset-credits] cycle reminder check failed", error);
        });
    }
  });
  const stopCreditsRevokedSub = usageCache.subscribeCreditsAuthRevoked((providerId) => {
    revokedCreditsBurnProviders.add(providerId);
    clusterHealth.invalidate();
    stateEpoch.bump("settings_changed", providerId);
    syncCatalogIfChanged();
  });
  const stopForgetSub = usageCache.subscribeProviderForget((providerId) => {
    void quotaRebound.forgetProvider(providerId).catch(() => {});
  });
  const stopCooldownSub = cooldownStore.subscribe(() => {
    clusterHealth.invalidate();
    stateEpoch.bump("cooldown_changed");
    syncCatalogIfChanged();
  });

  void cooldownStore.ensureLoaded().catch(() => {});
  void quotaRebound.ensureLoaded().catch(() => {});
  autoResume.start();

  server.registerProvider(
    createSmartRouterProvider({
      getConfig,
      usageCache,
      cooldownStore,
      providerStatus,
      onCatalogServed: (sig) => {
        publishedCatalogSig = sig;
      },
    }),
  );
  server.registerUsageSource(
    createSmartRouterUsageSource({
      getConfig,
      isSettingsUsable,
      usageCache,
      cooldownStore,
      clusterHealth,
      providerStatus,
      getPaseo: () => servicePaseo,
    }),
  );
  server.registerUsageSource(
    createDeepSeekUsageSource({
      onHealthObserved: (obs, batchId) => {
        if (disposed) return;
        void providerAuthHealth.observe([obs], batchId).catch(() => {});
      },
    }),
  );
  server.registerUsageSource(
    createCloudGeminiUsageSource({
      collector: cloudGeminiCollector,
      ensureSettingsReady,
    }),
  );
  server.registerUsageSource(
    createAntigravitySidebarUsageSource({
      usageCache,
      getDisabledFamilies: getAuthoritativeDisabledFamilies,
      getPaseo: () => servicePaseo,
      ensureSettingsReady,
      isSettingsUsable,
      hasActiveAntigravityDemand: () => activeCandidates().includes("antigravity"),
    }),
  );

  server.handle(routerPreviewRpc, async (input, ctx) => {
    ensureTestFallbackPaseo(ctx.paseo);
    const paseo = ctx.paseo;
    await ensureSettingsReady();
    await waitPendingCreditsReauth();
    const draftConfig = input.draftConfig
      ? applyRevokedCreditsBurn(parseSmartRouterConfig(input.draftConfig))
      : null;
    return buildRouterPreview({
      paseo,
      config: draftConfig ?? getConfig(),
      ...(draftConfig ? {} : { getConfig }),
      usageCache,
      decisionLog,
      cooldownStore,
      providerStatus,
      refreshUsage: input.refreshUsage,
      getAuthoritativeDisabledFamilies,
      accountLogin,
      stateEpoch,
      recentlyReattachedIds,
      revokedCreditsProviders: revokedCreditsBurnProviders,
      discoverRetainedDirs:
        overrides?.discoverRetainedDirs ??
        (() =>
          discoverRetainedAccountDirs({
            disabledFamilies: getAuthoritativeDisabledFamilies(),
          })),
    });
  });

  server.handle(antigravityUsageRpc, async () => {
    const row = usageCache.peekOfficialAntigravityUsage();
    if (!row?.observedAt || row.status !== "available") return { report: null };
    return { report: {
      sourceId: "antigravity" as const,
      status: row.status,
      observedAt: row.observedAt,
      windows: row.windows.map(({ id, remainingPct, resetsAt }) => ({ id, remainingPct, resetsAt })),
    } };
  });

  server.handle(hostHealthRpc, async (input, ctx) => {
    const paseo = wrapCallerRemoteHosts(ctx);
    await ensureSettingsReady();
    const health = await clusterHealth.collectLocalHostHealth({
      paseo,
      config: getConfig(),
      usageCache,
      cooldownStore,
      refresh: input.refresh === true,
      stateEpoch,
    });
    return { ...health, nativeUnattendedModeGuard: isSettingsUsable() && getConfig().policy.nativeUnattendedModeGuard };
  });

  server.handle(clusterStatusRpc, async (input, ctx) => {
    const paseo = wrapCallerRemoteHosts(ctx);
    await ensureSettingsReady();
    return clusterHealth.collectClusterStatus({
      paseo,
      config: getConfig(),
      usageCache,
      cooldownStore,
      refresh: input.refresh === true,
      stateEpoch,
    });
  });

  server.handle(clearCooldownRpc, async (input, ctx) => {
    assertOwnerCaller(ctx, "clearing provider cooldowns");
    const cleared = await cooldownStore.clearCooldown(
      input.provider,
      Date.now(),
      input.scope,
      input.modelPool,
    );
    if (cleared) syncCatalogIfChanged();
    return {
      cleared,
      instanceId: stateEpoch.instanceId,
      stateEpoch: stateEpoch.currentEpoch(),
    };
  });

  server.handle(manageProviderProfileRpc, async (input, ctx) => {
    assertOwnerCaller(ctx, "managing host provider profiles");
    const paseo = ctx.paseo;
    const ready = await ensureSettingsReady();
    const requiresReadySettings =
      input.action === "create" ||
      input.action === "edit" ||
      (input.action === "set_enabled" && input.enabled);
    if ((!ready || !settingsReady) && requiresReadySettings) {
      throw new Error("本机智能路由配置尚未就绪，暂不允许创建、修改或启用引擎槽位。");
    }
    const result = await manageNativeProviderProfile(input, {
      canRegisterAntigravityProfiles: async () => {
        const state = await usageCache.getHostProviders(paseo, { forceRefresh: true });
        return state.catalogSource === "snapshot" &&
          state.availableProviders.has("better-paseo-antigravity") &&
          !state.disabledProviders.has("better-paseo-antigravity");
      },
      getDisabledFamilies: getAuthoritativeDisabledFamilies,
      withProviderMutationLock: (id, work) =>
        accountLogin.runWithProviderMutationLock(id, async () => {
          usageCache.invalidateHostProviders(id);
          return work();
        }),
    });
    if (input.action === "create") {
      accountLogin.clearProviderRefreshState(input.id);
    }
    if (input.action === "delete" || input.action === "create") {
      await usageCache.forgetProviderState(input.id).catch(() => {});
      // Never let a deleted or recreated slot inherit stale `allowCreditsBurn` opt-in (H9, #12).
      await revokeAndClearProviderCreditsAuth(input.id, { deleteEntry: true });
    } else if (
      input.action === "edit" &&
      (input.apiKey !== undefined || input.baseUrl !== undefined)
    ) {
      await revokeAndClearProviderCreditsAuth(input.id, { deleteEntry: false });
    }
    if (result.reattached) {
      recentlyReattachedIds.add(input.id);
    } else {
      recentlyReattachedIds.delete(input.id);
    }
    usageCache.invalidateHostProviders(input.id);
    if (input.action === "delete" || input.action === "edit" || input.action === "create") {
      usageCache.forgetAccountState(input.id);
    }
    clusterHealth.invalidate();
    const changeReason: AccountStateChangeReason =
      input.action === "create"
        ? result.reattached
          ? "profile_reattached"
          : "profile_created"
        : input.action === "edit"
          ? "profile_edited"
          : input.action === "set_enabled"
            ? "profile_toggled"
            : "profile_deleted";
    stateEpoch.bump(changeReason, input.id);
    await usageCache.getHostProviders(paseo, { forceRefresh: true }).catch(() => {});
    // Detached post-return refresh MUST use persistent servicePaseo, never caller-scoped ctx.paseo.
    if (servicePaseo) {
      void usageCache.refreshUsage(servicePaseo, { forceRefresh: true, antigravityProviders: [input.id] }).catch(() => {});
    }
    if (isAgySubagentWaitGuardEnabled()) {
      void agyScheduleHook.sync({ enabled: true }).catch((error) => {
        console.warn("[smart-router:agy-schedule-hook] profile sync failed", error);
      });
    }
    syncCatalogIfChanged();
    return {
      ...result,
      instanceId: stateEpoch.instanceId,
      stateEpoch: stateEpoch.currentEpoch(),
    };
  });

  server.handle(accountLoginStartRpc, async (input, ctx) => {
    assertOwnerCaller(ctx, "starting provider account login");
    const ready = await ensureSettingsReady();
    if (!ready || !settingsReady) {
      throw new Error("本机智能路由配置尚未就绪，暂不允许发起插件内登录。");
    }
    return accountLogin.start(input.providerId);
  });

  server.handle(accountStateEventsSub, async (_input, { push, signal }) => {
    if (signal.aborted) return;
    // Subscribe BEFORE pushing the initial snapshot so events emitted while `push(snapshot)` awaits
    // are buffered and flushed in order rather than dropped (H4).
    let pushingInitial = true;
    const buffered: ReturnType<typeof stateEpoch.snapshot>[] = [];
    const initialSnapshot = stateEpoch.snapshot();
    const unsubscribe = stateEpoch.subscribe((event) => {
      if (signal.aborted) return;
      if (pushingInitial) {
        if (event.stateEpoch > initialSnapshot.stateEpoch) {
          buffered.push(event);
        }
        return;
      }
      void push(event).catch(() => {});
    });
    try {
      await push(initialSnapshot);
      pushingInitial = false;
      for (const queued of buffered.splice(0, buffered.length)) {
        if (signal.aborted) break;
        await push(queued);
      }
      if (signal.aborted) return;
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    } finally {
      unsubscribe();
    }
  });

  server.handle(accountLoginStatusRpc, async (input) => accountLogin.getStatus(input.sessionId));

  server.handle(accountLoginSubmitRpc, async (input, ctx) => {
    assertOwnerCaller(ctx, "submitting provider login code");
    return accountLogin.submit(input.sessionId, input.code);
  });

  server.handle(accountLoginCancelRpc, async (input, ctx) => {
    assertOwnerCaller(ctx, "canceling provider login");
    return accountLogin.cancel(input.sessionId);
  });

  server.handle(routerDecisionsRpc, async (input) => ({
    decisions: await decisionLog.list(input.limit ?? 30),
  }));

  server.handle(cancelAutoResumeRpc, async (input, ctx) => {
    assertOwnerCaller(ctx, "canceling auto-resume");
    return autoResume.cancel(input, ctx.paseo);
  });

  server.handle(executeSwitchRpc, async (input, ctx) => {
    assertOwnerCaller(ctx, "executing provider switch");
    return executeAuthorizedLocalSwitch(input, wrapCallerRemoteHosts(ctx), switchToolDeps);
  });

  server.handle(autoResumeEventsSub, async (_input, ctx) => {
    const paseo = servicePaseo ?? ctx.paseo;
    if (settingsReady && currentConfig.recovery.enabled) {
      await autoResume.recover(paseo).catch((error) => {
        console.warn("[smart-router] auto-resume recovery failed", error);
      });
    }
    await streamRecoverySnapshots(autoResume, ctx);
  });

  server.handle(cancelErrorRetryRpc, async (input, ctx) => {
    assertOwnerCaller(ctx, "canceling error retry");
    return errorRetry.cancel(input, ctx.paseo);
  });

  server.handle(triggerErrorRetryNowRpc, async (input, ctx) => {
    assertOwnerCaller(ctx, "triggering error retry");
    return errorRetry.triggerNow(input, ctx.paseo);
  });

  server.handle(errorRetryEventsSub, async (_input, ctx) => {
    const paseo = servicePaseo ?? ctx.paseo;
    await errorRetry.recover(paseo).catch((error) => {
      console.warn("[smart-router] error-retry recovery failed", error);
    });
    await streamRecoverySnapshots(errorRetry, ctx);
  });

  const settledExcludedRolePromptAgents = new Set<string>();
  const markRolePromptExcludedInMemory = (agentId: string) => {
    if (!agentId) return;
    settledExcludedRolePromptAgents.add(agentId);
    if (settledExcludedRolePromptAgents.size > 1024) {
      const oldest = settledExcludedRolePromptAgents.values().next().value;
      if (oldest) settledExcludedRolePromptAgents.delete(oldest);
    }
  };

  const stopCreateBefore = server.addHook("agent.create.before", async (payload, { paseo, origin }) => {
    const api = ensureTestFallbackPaseo(paseo) ?? paseo;
    const ready = await ensureSettingsReady();
    if (!ready) {
      throw new Error("本机智能路由配置尚未就绪，暂不允许启动新会话。");
    }
    await waitPendingCreditsReauth();
    let result;
    try {
      result = await handleAgentCreateBefore(payload, {
        paseo: api,
        callerAgentId: origin?.agentId,
        routedLaunch: origin?.transport === "hub",
        scheduledLaunch: Boolean(origin?.scheduleId),
        getConfig,
        usageCache,
        decisionLog,
        cooldownStore,
        providerStatus,
        isAgySubagentWaitGuardEnabled,
        isSettingsUsable,
        homeDir: overrides?.agyScheduleHookDeps?.homeOverride,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!msg.includes("[SR:")) {
        void rsiAlerts
          .recordControlPlaneFailure({
            code: "hook_internal_error",
            attemptId: `create:${payload.request.workspaceId ?? "ws"}:${Date.now()}:${randomUUID().slice(0, 6)}`,
            domainKey: "agent.create.before",
            detailCode: "create_before_throw",
            error,
            origin: {
              title: payload.request.config.title,
              metadata: payload.request.metadata as Readonly<Record<string, unknown>> | null | undefined,
            },
          })
          .catch(() => {});
      }
      throw error;
    }
    void rsiAlerts.recordControlPlaneSuccess("hook_internal_error", "agent.create.before").catch(() => {});
    const resolvedProvider = result?.config?.provider ?? payload.request.config.provider;
    if (
      isAgySubagentWaitGuardEnabled() &&
      isAntigravityFamily(resolvedProvider, usageCache.peekProviderMeta())
    ) {
      await agyScheduleHook.ensureSynced({ forceIncludeDefault: true }).catch(() => {});
    }
    const pointers = await ruleReadGuard.openingGuidancePaths(payload.request.config.cwd);
    return stampSessionAdapters({ ...payload.request, ...result }, usageCache.peekProviderMeta(), pointers);
  });

  const stripRetiredDetachEnv = (env: Record<string, string> | undefined) => {
    const current = env ?? {};
    if (!("PASEO_AGY_GUARD_ACTIVE" in current) && !("PASEO_AGY_SHELL_DETACH" in current)) {
      return { changed: false, env: current };
    }
    const next = { ...current };
    delete next.PASEO_AGY_GUARD_ACTIVE;
    delete next.PASEO_AGY_SHELL_DETACH;
    return { changed: true, env: next };
  };

  const stopOpenBefore = server.addHook("agent.open.before", async ({ request }, { paseo, origin }) => {
    const api = ensureTestFallbackPaseo(paseo) ?? paseo;
    const paseoHomeOverride = overrides?.agyScheduleHookDeps?.paseoHome;
    const wrap = await antigravitySessionWrap(request.provider, paseoHomeOverride);
    if (wrap && request.wrap) throw new Error("Conflicting session launch wrappers");
    if (wrap) await agyScheduleHook.ensureSessionGuard();
    if (request.purpose === "history") {
      const cleanedHistoryEnv = stripRetiredDetachEnv(request.env);
      if (!wrap && !cleanedHistoryEnv.changed) return undefined;
      return {
        ...request,
        ...(wrap ? { wrap } : {}),
        ...(cleanedHistoryEnv.changed ? { env: cleanedHistoryEnv.env } : {}),
      };
    }
    await ensureSettingsReady();
    await waitPendingCreditsReauth();
    // Enforce `smart-router.noCreditsBurn` / `smart-router.no-credits-burn=true` at session open
    // (where Paseo supplies BOTH `labels` and `metadata`) and strip account-diverting env overrides
    // before the harness process starts (Findings #2, #4, #7).
    prompts.admission(request);
    const strictOpen = await enforceStrictNoCreditsBurnAtOpen(request, {
      callerAgentId: origin?.agentId,
      paseo: api,
      getConfig,
      usageCache,
      cooldownStore,
      isSettingsUsable,
      paseoHome: paseoHomeOverride,
      pendingAutoStrictChildren,
      openedAgents,
    });
    if (request.agentId && pendingAutoStrictChildren.has(request.agentId) && request.reason !== "create") {
      // Retry persisting strict protection outside the blocking hook if `create.after` previously failed (H1).
      const retryAgentId = request.agentId;
      queueMicrotask(() => {
        if (disposed) return;
        void reconcileChildBillingOnCreateAfter({
          agent: { id: retryAgentId, title: request.title, labels: request.labels, metadata: request.metadata },
          paseo: api,
          config: getConfig(),
          settingsUsable: isSettingsUsable(),
          forceStrictFromOpen: true,
        })
          .then((persisted) => {
            if (persisted) pendingAutoStrictChildren.delete(retryAgentId);
          })
          .catch(() => {});
      });
    }
    const readOnly = await ruleReadGuard.onOpenBefore(request);
    const hidden = isHiddenHelperAgent(request);
    if (readOnly || !hidden || request.labels?.["paseo.parent-agent-id"]) {
      nativeModeGuard.onOpenBefore(readOnly
        ? { ...request, metadata: { ...request.metadata, [READONLY_CAPABILITY_METADATA_KEY]: true } }
        : request);
    }
    claudeBypassRemoval.onOpenBefore(request);
    const batch = offerDispatchBatch(request);
    const tools = readOnly ? request.tools.filter(tool => tool.name !== switchAgentProviderTool.name) : request.tools;
    const extras = hidden ? [] : [
      ...(readOnly ? [] : [switchAgentProviderTool]), clusterRoutingTool,
      ...(batch ? [dispatchBatchTool] : []),
    ].filter(
      (tool) => !tools.some((existing) => existing.name === tool.name),
    );
    let providerMeta = usageCache.peekProviderMeta();
    const rolePromptStamp = readTopLevelRolePromptStamp(request.metadata);
    const needsProfileMeta = (readOnly || Boolean(rolePromptStamp) || hasCodexWaitStamp(request)) &&
      needsProviderMetaRefresh(request.provider, providerMeta);
    const needsAgyWaitMeta =
      providerMeta.length === 0 &&
      !isAntigravityFamily(request.provider) &&
      (readAgySubagentWaitGuardStamp(request.metadata) || isAgySubagentWaitGuardEnabled());
    if (needsProfileMeta || needsAgyWaitMeta) {
      const forceMetaRefresh = needsProfileMeta && providerMeta.length > 0;
      providerMeta = await usageCache.getProviderMeta(forceMetaRefresh).catch(() => providerMeta);
    }
    if (readOnly && !isBuiltinOrPrefixedProviderId(request.provider) &&
        !providerMeta.some(entry => entry.id === request.provider)) {
      throw new Error("[SR:READONLY_CAPABILITY_BLOCK] Cannot verify the custom provider for read-only enforcement.");
    }
    if (isAntigravityFamily(request.provider, providerMeta)) {
      if (readOnly && (overrides?.agyScheduleHookDeps?.platform ?? process.platform) === "win32") {
        throw new Error("[SR:READONLY_CAPABILITY_BLOCK] Read-only Antigravity sessions require hooks.json enforcement, which is unsupported on Windows.");
      }
      const installation = agyScheduleHook.ensureSynced({ forceIncludeDefault: true });
      if (readOnly) {
        const status = await installation;
        if (status.errors.length || !status.syncedPaths.length) {
          throw new Error("[SR:READONLY_CAPABILITY_BLOCK] Antigravity read-only hook unavailable. Check the host hook configuration.");
        }
      } else await installation.catch(() => {});
    }
    await managerBrake.onOpenBefore(request).catch(() => {});
    if (managerBrake.isEnabled() && isAntigravityFamily(request.provider, providerMeta)) {
      await managerBrake.ensureActiveMarker().catch(() => {});
    }
    if (ruleReadGuard.isEnabled() && isAntigravityFamily(request.provider, providerMeta)) {
      await ruleReadGuard.ensureActiveMarker().catch(() => {});
    }
    await exitGateBroker.onOpenBefore(request).catch(() => {});
    const pointers = request.capabilities?.appendSystemPrompt && request.metadata?.[OPENING_RULE_GUIDANCE_METADATA_KEY]
      ? await ruleReadGuard.openingGuidancePaths(request.cwd) : [];
    const guidance = sessionGuidance(request, providerMeta, batch, pointers);
    const afterRolePrompt = await appendTopLevelRolePromptIfStamped(
      {
        ...request,
        ...(guidance ? { appendSystemPrompt: guidance } : {}),
      },
      isSettingsUsable() ? getConfig().policy.topLevelRolePrompt : null,
      providerMeta,
      {
        ...(overrides?.agyScheduleHookDeps?.homeOverride
          ? { homeDir: overrides.agyScheduleHookDeps.homeOverride }
          : {}),
        settledExcluded: settledExcludedRolePromptAgents,
        onSettleEligibility: async (eligibility) => {
          if (eligibility === "excluded") markRolePromptExcludedInMemory(request.agentId);
          const handle = api?.agents?.ref?.(request.agentId) as
            | { setMetadata?: (patch: Record<string, unknown>) => Promise<unknown> }
            | undefined;
          if (typeof handle?.setMetadata === "function") {
            await handle
              .setMetadata({
                [TOP_LEVEL_ROLE_PROMPT_METADATA_KEY]: buildTopLevelRolePromptStamp(eligibility),
              })
              .catch(() => {});
          }
        },
      },
    );
    const nextAppendSystemPrompt = afterRolePrompt ?? guidance;
    const cleanedEnv = stripRetiredDetachEnv(strictOpen.envChanged ? strictOpen.nextEnv : request.env);
    const envChanged = strictOpen.envChanged || cleanedEnv.changed;
    if (
      tools.length === request.tools.length && extras.length === 0 &&
      !nextAppendSystemPrompt &&
      !wrap &&
      !envChanged
    ) {
      return;
    }
    return {
      ...request,
      ...(wrap ? { wrap } : {}),
      ...(envChanged ? { env: cleanedEnv.env } : {}),
      tools: [...tools, ...extras],
      ...(nextAppendSystemPrompt ? { appendSystemPrompt: nextAppendSystemPrompt } : {}),
    };
  });

  const stopCreateAfter = server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    const api = ensureTestFallbackPaseo(paseo) ?? paseo;
    const excluded = excludedAdapterPatch(agent);
    if (excluded) void api.agents.ref(agent.id).setMetadata(excluded).catch(() => {});
    void managerBrake.onAgentHint(agent, api).catch(() => {});
    await ruleReadGuard.onAgentHint(agent, api).catch(error => {
      console.warn("[smart-router:rule-read-guard] could not refresh session restrictions", error);
    });
    void exitGateBroker.onAgentHint(agent, api).catch(() => {});
    await reconcileTopLevelRolePromptOnCreateAfter(agent, api, {
      ...(overrides?.agyScheduleHookDeps?.homeOverride
        ? { homeDir: overrides.agyScheduleHookDeps.homeOverride }
        : {}),
      settledExcluded: settledExcludedRolePromptAgents,
    }).catch(() => {});
    const persistedChildStrict = await reconcileChildBillingOnCreateAfter({
      agent,
      paseo: api,
      config: getConfig(),
      settingsUsable: isSettingsUsable(),
      forceStrictFromOpen: pendingAutoStrictChildren.has(agent.id),
    }).catch(() => false);
    if (persistedChildStrict) {
      pendingAutoStrictChildren.delete(agent.id);
    }
    openedAgents.add(agent.id);
    if (!agent.parentAgentId || nativeModeGuard.needsCreateAction(agent.id)) {
      await nativeModeGuard.onCreateAfter(agent, api);
    }
    if (isSettingsUsable()) {
      await reconcileCodexFastOnCreateAfter({
        agent,
        paseo: api,
        config: getConfig(),
        usageCache,
        nowMs: Date.now(),
        onFastLeak: (detail) => {
          void rsiAlerts
            .recordImmediate({
              eventClass: "hard_invariant_breach",
              code: "bg_codex_fast_leak",
              detailCode: detail,
              domainKey: agent.provider,
              dedupeKey: `codex-fast:${agent.id}`,
              origin: {
                agentId: agent.id,
                title: agent.title,
                labels: (agent as { labels?: Readonly<Record<string, string>> }).labels,
                metadata: agent.metadata as Readonly<Record<string, unknown>> | null | undefined,
              },
            })
            .catch(() => {});
        },
      }).catch((error) => {
        console.warn("[smart-router] Cannot reconcile Codex tier after creation. Check usage and provider availability.", error);
      });
    }
  });

  const stopTurnBefore = server.addHook("agent.turn.before", async ({ agent, turnId }, { paseo }) => {
    openedAgents.add(agent.id);
    const api = ensureTestFallbackPaseo(paseo) ?? paseo;
    streamGuard.onTurnBefore(agent, turnId, api);
    if (!streamGuardStarted && settingsReady && isSettingsUsable() && currentConfig.policy.streamRunawayGuard) {
      startRecovery(api);
    }
    nativeModeGuard.onTurnBefore(agent.id, turnId);
    const pending = nativeModeGuard.needsChildPrompt(agent);
    const message = pending
      ? turnMessage(api.agents.ref(agent.id), turnId, agent.parentAgentId, server.host.id).catch(() => undefined)
      : undefined;
    if (message) {
      void message.then(envelope => {
        const text = envelope?.sender.id === agent.parentAgentId ? envelope?.text : undefined;
        return nativeModeGuard.onChildPrompt(agent, api, text);
      }).catch(() => {});
    }
    if (turnId && !disposed && prompts.isDispatchObserveActive) {
      void prompts.observeTurn(api, server.host.id, agent, turnId, message).catch(() => {});
    }
    void managerBrake.onAgentHint(agent, api, turnId).catch(() => {});
    await ruleReadGuard.onAgentHint(agent, api).catch(error => {
      console.warn("[smart-router:rule-read-guard] could not refresh session restrictions", error);
    });
    void exitGateBroker.onAgentHint(agent, api).catch(() => {});
    const providerMeta = usageCache.peekProviderMeta();
    const isKnownAgy = isAntigravityFamily(agent.provider, providerMeta);
    if (!isHiddenHelperAgent(agent) && (isKnownAgy || providerMeta.length === 0)) {
      void agyScheduleHook.ensureSynced({ forceIncludeDefault: isKnownAgy }).catch(() => {});
    }
    if (managerBrake.isEnabled() && !isHiddenHelperAgent(agent)) {
      void managerBrake.ensureActiveMarker().catch(() => {});
      triggerManagerBrakeReconcile(api);
    }
    if (ruleReadGuard.isEnabled() && !isHiddenHelperAgent(agent)) {
      void ruleReadGuard.ensureActiveMarker().catch(() => {});
    }
    await Promise.all([
      autoResume.onTurnBefore(agent, api),
      errorRetry.onTurnBefore(agent, api),
    ]);
  });

  const stopTurnAfter = server.addHook(
    "agent.turn.after",
    async ({ agent, outcome, turnId }, { paseo }) => {
      const api = ensureTestFallbackPaseo(paseo) ?? paseo;
      streamGuard.onTurnAfter({ agent, outcome, turnId });
      if (outcome.kind === "completed" && !disposed && isSettingsUsable()) {
        void exitGateBroker.observeNonAgyTurnAfter(api, agent, outcome, turnId).catch(() => {});
        void freshContextAdvisory.onTurnAfter(api, agent, outcome, turnId).catch(() => {});
      }
      const suppressedByStreamGuard = await streamGuard.isSuppressingRecoveryAsync(
        agent.id,
        turnId,
        agent.metadata,
      );
      const recoveryActive =
        isSettingsUsable() && currentConfig.recovery.enabled && !suppressedByStreamGuard;
      const claimActive =
        recoveryActive && outcome.kind === "failed" && !isHiddenHelperAgent(agent);
      const claimId = claimActive ? randomUUID() : null;
      if (claimActive && claimId) {
        let claims = handlingFailureClaims.get(agent.id);
        if (!claims) {
          claims = new Set();
          handlingFailureClaims.set(agent.id, claims);
        }
        claims.add(claimId);
        const nowMs = Date.now();
        await api.agents
          .ref(agent.id)
          .setMetadata({
            [RECOVERY_CLAIM_METADATA_KEY]: {
              claimId,
              turnId: turnId ?? null,
              claimedAt: new Date(nowMs).toISOString(),
              expiresAt: new Date(nowMs + 30_000).toISOString(),
            },
          })
          .catch(() => {});
      }

      try {
        await nativeModeGuard.onTurnAfter(agent.id, turnId);
        if (!recoveryActive) return;

        let piFallbackHandled = false;
        if (currentConfig.recovery.piFallbackEnabled) {
          try {
            const res = await piFallback.onTurnAfter({ agent, outcome, turnId }, api);
            piFallbackHandled = res.handled;
          } catch (error) {
            console.warn("[smart-router] pi-fallback hook failed", agent.id, turnId, error);
          }
        }

        let cyberPolicyHandled = false;
        if (!piFallbackHandled) {
          try {
            const res = await cyberPolicyFailover.onTurnAfter({ agent, outcome, turnId }, api);
            cyberPolicyHandled = res.handled;
          } catch (error) {
            console.warn("[smart-router] cyber-policy-failover hook failed", agent.id, turnId, error);
          }
        }

        let autoResumeHandled = false;
        if (!piFallbackHandled && !cyberPolicyHandled) {
          try {
            const res = await autoResume.onTurnAfter({ agent, outcome, turnId }, api);
            autoResumeHandled = res.handled;
          } catch (error) {
            console.warn("[smart-router] auto-resume hook failed", agent.id, turnId, error);
          }
        }

        if (piFallbackHandled || cyberPolicyHandled || autoResumeHandled) {
          try {
            await errorRetry.onQuotaTakeover(agent, api);
          } catch (error) {
            console.warn("[smart-router] error-retry quota takeover failed", agent.id, turnId, error);
          }
        } else if (currentConfig.recovery.errorRetryEnabled) {
          try {
            await errorRetry.onTurnAfter({ agent, outcome, turnId }, api);
          } catch (error) {
            console.warn("[smart-router] error-retry hook failed", agent.id, turnId, error);
          }
        }
      } finally {
        if (claimActive && claimId) {
          const claims = handlingFailureClaims.get(agent.id);
          claims?.delete(claimId);
          if (claims && claims.size === 0) handlingFailureClaims.delete(agent.id);
          await agentRecoveryLock
            .run(agent.id, async () => {
              const handle = api.agents.ref(agent.id);
              const live = (await handle.refresh().catch(() => null))?.agent;
              const liveClaim = parseRecoveryClaimMetadata(
                (live?.metadata as Record<string, unknown> | null | undefined)?.[
                  RECOVERY_CLAIM_METADATA_KEY
                ],
              );
              if (liveClaim?.claimId === claimId) {
                await handle.setMetadata({ [RECOVERY_CLAIM_METADATA_KEY]: null }).catch(() => {});
              }
            })
            .catch(() => {});
        }
      }
    },
  );

  const stopClose = server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
    const api = servicePaseo ?? paseo;
    pendingAutoStrictChildren.delete(agent.id);
    openedAgents.delete(agent.id);
    streamGuard.onAgentEnded(agent.id);
    freshContextAdvisory.onAgentClosed(agent.id);
    nativeModeGuard.onAgentEnded(agent.id);
    claudeBypassRemoval.onAgentEnded(agent.id);
    interruptedTasks.scheduleScan(api);
    await Promise.all([
      autoResume.onAgentEnded(agent, api),
      errorRetry.onAgentEnded(agent, api),
    ]);
  });

  const stopArchive = server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
    const api = servicePaseo ?? paseo;
    pendingAutoStrictChildren.delete(agent.id);
    openedAgents.delete(agent.id);
    streamGuard.onAgentEnded(agent.id);
    freshContextAdvisory.onAgentArchived(agent.id);
    nativeModeGuard.onAgentEnded(agent.id);
    claudeBypassRemoval.onAgentEnded(agent.id);
    void managerBrake.onAgentArchived(agent.id).catch(() => {});
    await ruleReadGuard.onAgentArchived(agent.id).catch(error => {
      console.warn("[smart-router:rule-read-guard] could not clear archived session restrictions", error);
    });
    void exitGateBroker.onAgentArchived(agent.id).catch(() => {});
    await Promise.all([
      autoResume.onAgentEnded(agent, api),
      errorRetry.onAgentEnded(agent, api),
    ]);
  });

  const stopWorkspaceArchive = server.addHook(
    "workspace.archive.after",
    async ({ workspace }, { paseo }) => {
      const api = servicePaseo ?? paseo;
      await Promise.all([
        autoResume.onWorkspaceArchived(workspace.id, api),
        errorRetry.onWorkspaceArchived(workspace.id, api),
      ]);
    },
  );

  const syncClusterProjectsNow = () => {
    const api = servicePaseo;
    if (!api || disposed) return;
    void api.hosts
      .list()
      .then((directory) => {
        if (disposed) return;
        const selfServerId = directory?.self?.serverId ?? server.host.id;
        if (!selfServerId || selfServerId === "local") return;
        const peers = (directory?.hosts ?? [])
          .filter((h) => h.serverId && h.serverId !== selfServerId && h.enabled !== false && h.status === "online")
          .map((h) => ({ serverId: h.serverId! }));
        return clusterHealth.syncClusterProjectsCache({
          selfServerId,
          peers,
          paseoHome: overrides?.agyScheduleHookDeps?.paseoHome,
          expectedEpoch: stateEpoch.currentEpoch(),
          epochSource: stateEpoch,
        });
      })
      .catch(() => {});
  };
  const clusterProjectsBootTimer = setTimeout(syncClusterProjectsNow, 3_000);
  clusterProjectsBootTimer.unref?.();
  const clusterProjectsPeriodicTimer = setInterval(syncClusterProjectsNow, 15 * 60_000);
  clusterProjectsPeriodicTimer.unref?.();

  return () => {
    disposed = true;
    clearTimeout(clusterProjectsBootTimer);
    clearInterval(clusterProjectsPeriodicTimer);
    accountLogin.dispose();
    stopCooldownSub();
    stopForgetSub();
    stopCreditsRevokedSub();
    stopRefreshCycleSub();
    stopObservationSub();
    stopProviderStatusSub();
    stopUsageSub();
    stopSettings();
    stopStateHealthAlerts();
    stopBlockedStopAlerts();
    void providerAuthHealth.dispose().catch(() => {});
    void rsiAlerts.dispose().catch(() => {});
    providerStatus.dispose();
    cloudGeminiCollector.dispose();
    codexResetCreditReminders.dispose();
    cooldownStore.dispose();
    quotaRebound.dispose();
    stateEpoch.dispose();
    usageCache.dispose();
    cyberPolicyFailover.dispose();
    autoResume.dispose();
    errorRetry.dispose();
    interruptedTasks.dispose();
    reporter.dispose?.();
    stopCheckerStateSub();
    exitGateBroker.dispose();
    freshContextAdvisory.dispose();
    ruleReadGuard.dispose();
    prompts.checker.stop();
    streamGuard.dispose();
    nativeModeGuard.dispose();
    claudeBypassRemoval.dispose();
    pendingAutoStrictChildren.clear();
    openedAgents.clear();
    claimedPermissions.clear();
    managerBrake.dispose();
    agyScheduleHook.dispose();
    stopCreateBefore();
    stopOpenBefore();
    stopCreateAfter();
    if (stopPermissionBefore) {
      stopPermissionBefore();
      stopPermissionBefore = null;
    }
    if (stopPermissionRequestEvents) {
      stopPermissionRequestEvents();
      stopPermissionRequestEvents = null;
    }
    stopTurnBefore();
    stopTurnAfter();
    stopClose();
    stopArchive();
    stopWorkspaceArchive();
  };
}

export default function contribute(server: PluginServerContext) {
  const remoteProjectless = createProjectlessRemoteHosts({
    pluginId: "paseo-smart-router",
    hostServerId: server.host?.id,
  });
  const stop = createSmartRouterServer(server, { remoteProjectless });
  return async () => {
    stop();
    await remoteProjectless.dispose();
  };
}
