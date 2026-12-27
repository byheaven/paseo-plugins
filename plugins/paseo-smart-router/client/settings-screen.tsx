import { useRpc, useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsAction,
  SettingsCard,
  SettingsSection,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  isMajorOutageSeverity,
  isStatusFreshAt,
  providerStatusFamilyLabel,
} from "../shared/provider-status";
import {
  clearCooldownRpc,
  type AccountLoginSessionView,
  type RouterPreviewOutput,
} from "../shared/rpc";
import {
  normalizeSmartRouterConfigForWrite,
  smartRouterSettings,
  type SmartRouteConfig,
  type SmartRouterConfig,
} from "../shared/settings";
import { AccountLoginModal } from "./account-login-modal";
import { AccountsSection } from "./accounts-section";
import { BackupPanel, ImportEditor } from "./backup-section";
import { ClusterPanel, useClusterStatusController } from "./cluster-section";
import { newRouteDraft, removeRoute, routeToDraft, type RouteDraft } from "./config-edit";
import { DecisionRow } from "./decision-list";
import {
  cleanProviderDisplayName,
  formatAgo,
  formatCooldownRemaining,
  providerLabel,
} from "./format";
import { PolicyPanel } from "./policy-section";
import { Badge, Button } from "./primitives";
import { useNow } from "./recovery-store";
import { EmptyRoutes, RouteRow } from "./route-card";
import { RouteEditor } from "./route-editor";
import { AccountStateSyncBridge, invalidateSmartRouterCaches } from "./state-sync";
import { tint, toneColor, typeScale, type Theme } from "./theme";
import { useRouterPreview } from "./use-router-preview";

type ReadySettings = Extract<SettingsState<typeof smartRouterSettings.schema>, { status: "ready" }>;

const PREVIEW_POLL_MS = 60_000;
const DECISIONS_PREVIEW_COUNT = 6;

function MutedLine({ theme, children }: { theme: Theme; children: string }) {
  const type = typeScale(theme);
  return (
    <View style={{ paddingHorizontal: 16, paddingVertical: 14 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: type.sm, lineHeight: 20 }}>
        {children}
      </Text>
    </View>
  );
}

function RefreshControl({
  theme,
  usageFetchedAt,
  refreshing,
  nowMs,
  onRefresh,
}: {
  theme: Theme;
  usageFetchedAt: string | null;
  refreshing: boolean;
  nowMs: number;
  onRefresh(): void;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const ago = formatAgo(usageFetchedAt, nowMs);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={ago ? `刷新实时配额，上次更新于${ago}` : "刷新实时配额"}
      accessibilityState={{ busy: refreshing, disabled: refreshing }}
      disabled={refreshing}
      hitSlop={8}
      onPress={onRefresh}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        opacity: pressed ? 0.6 : 1,
      })}
    >
      {ago && !refreshing ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5 }}>
          {ago === "刚刚" ? "刚刚更新" : `${ago}更新`}
        </Text>
      ) : null}
      <Icon name="RotateCw" size={13} color={refreshing ? colors.foregroundMuted : colors.accent} />
      <Text
        style={{
          color: refreshing ? colors.foregroundMuted : colors.accent,
          fontSize: type.caption + 0.5,
          fontWeight: "600",
        }}
      >
        {refreshing ? "刷新中…" : "刷新"}
      </Text>
    </Pressable>
  );
}

export type ActiveAnomalyAction =
  | { kind: "retry_preview" }
  | { kind: "login"; providerId: string; displayLabel: string }
  | {
      kind: "clear_cooldown";
      providerId: string;
      scope?: "google-ai-ultra";
      modelPool?: "gemini" | "3p";
      displayLabel: string;
    }
  | { kind: "refresh_usage" };

export interface ActiveAnomalyItem {
  key: string;
  tone: "danger" | "warning";
  text: string;
  action?: ActiveAnomalyAction;
}

export interface ActiveAnomalySummary {
  tone: "danger" | "warning";
  items: ActiveAnomalyItem[];
}

/**
 * Surfaces specific, immediately actionable operational anomalies at the top of Settings ONLY
 * when something actually needs attention — returns null when routes, accounts, and preview are
 * healthy. Always names the exact account/route so a 5-second scan knows what and where to act.
 */
export function summarizeActiveAnomalies(
  data: RouterPreviewOutput | null | undefined,
  previewError: string | null,
  nowMs: number,
  providerControls?: SmartRouterConfig["providerControls"] | null,
): ActiveAnomalySummary | null {
  const items: ActiveAnomalyItem[] = [];
  let hasDanger = false;

  if (previewError) {
    items.push({
      key: "preview-error",
      tone: "warning",
      text: `实时试算暂不可用：${previewError}`,
      action: { kind: "retry_preview" },
    });
  }

  if (data) {
    const profileMap = new Map(data.providerProfiles.map((p) => [p.id, p]));
    const cleanNameFor = (providerId: string): string => {
      const prof = profileMap.get(providerId);
      if (prof) return cleanProviderDisplayName(prof.label, prof.id);
      return providerLabel(data.providers, providerId);
    };

    for (const fam of ["codex", "claude", "google"] as const) {
      const svc = data.providerStatuses?.[fam];
      if (!svc || svc.severity === "operational" || !isStatusFreshAt(svc, nowMs)) continue;
      const famLabel = providerStatusFamilyLabel(fam);
      const compText =
        svc.affectedComponents.length > 0 ? `（${svc.affectedComponents.join("、")}）` : "";
      if (isMajorOutageSeverity(svc.severity)) {
        hasDanger = true;
        items.push({
          key: `provider-status:${fam}`,
          tone: "danger",
          text: `${famLabel} 官方重大故障${compText}，自动路由已优先避让`,
        });
      } else {
        items.push({
          key: `provider-status:${fam}`,
          tone: "warning",
          text: `${famLabel} 官方轻微降级${compText}（保留原顺位，临期也不提前）`,
        });
      }
    }

    for (const route of data.routes) {
      if (!route.ok) {
        hasDanger = true;
        items.push({
          key: `route-fail:${route.routeId}`,
          tone: "danger",
          text: `路由「${route.routeName}」当前无可用候选`,
        });
      } else if (route.winner?.reason === "fail_open_exhausted") {
        items.push({
          key: `route-exhausted:${route.routeId}`,
          tone: "warning",
          text: `路由「${route.routeName}」主力订阅均达熔断线，当前降级顺位启动`,
          action: { kind: "refresh_usage" },
        });
      } else if (route.winner?.reason === "usage_unavailable") {
        items.push({
          key: `route-usage-unknown:${route.routeId}`,
          tone: "warning",
          text: `路由「${route.routeName}」暂缺实时配额读数`,
          action: { kind: "refresh_usage" },
        });
      } else if (route.warning && !route.warning.includes("官方状态页报告轻微降级")) {
        items.push({
          key: `route-warn:${route.routeId}`,
          tone: "warning",
          text: `路由「${route.routeName}」：${route.warning}`,
        });
      } else {
        // Surface unavailable/disabled primary candidates even when a fallback/secondary candidate
        // succeeds, so hiding unavailable built-in engines from the Accounts list never hides a
        // broken primary route slot (M11).
        const brokenPrimary = route.candidates.find(
          (c) =>
            c.tier === "primary" &&
            (c.status === "unavailable_on_host" || c.status === "disabled_on_host"),
        );
        if (brokenPrimary) {
          const brokenName = cleanNameFor(brokenPrimary.provider);
          const statusWord = brokenPrimary.status === "disabled_on_host" ? "已禁用" : "不可用";
          items.push({
            key: `route-primary-broken:${route.routeId}:${brokenPrimary.provider}`,
            tone: "warning",
            text: `路由「${route.routeName}」主力 ${brokenName} 在本机${statusWord}，当前由其他候选接替`,
          });
        }
      }
    }

    const activeProfiles = data.providerProfiles.filter(
      (p) =>
        p.enabled &&
        !p.familyDisabledOnHost &&
        p.lifecycleState !== "unavailable" &&
        providerControls?.[p.id]?.paused !== true,
    );

    for (const prof of activeProfiles) {
      const needsLogin =
        prof.lifecycleState === "created_unauthenticated" ||
        (prof.lifecycleState === "reattached" && prof.authStatus !== "authenticated");
      if (needsLogin) {
        const name = cleanNameFor(prof.id);
        const canInPluginLogin =
          prof.isCustomProfile &&
          prof.billingMode !== "metered" &&
          !prof.hasApiKeyEnv &&
          Boolean(prof.isolatedHomePath) &&
          (prof.baseFamily === "codex" ||
            prof.baseFamily === "claude" ||
            prof.baseFamily === "better-paseo-antigravity");
        items.push({
          key: `unauth:${prof.id}`,
          tone: "warning",
          text: `${name} 待登录`,
          ...(canInPluginLogin
            ? { action: { kind: "login" as const, providerId: prof.id, displayLabel: name } }
            : {}),
        });
      } else if (prof.lifecycleState === "authenticated_refresh_degraded") {
        const name = cleanNameFor(prof.id);
        items.push({
          key: `degraded:${prof.id}`,
          tone: "warning",
          text: `${name} 配额待刷新`,
          action: { kind: "refresh_usage" },
        });
      }
    }

    const catalogMap = new Map(data.providers.map((p) => [p.id, p]));
    const isHiddenBuiltinCooldown = (providerId: string): boolean => {
      const prof = profileMap.get(providerId);
      if (prof) {
        if (!prof.enabled || prof.familyDisabledOnHost) return true;
        if (!prof.isCustomProfile && prof.lifecycleState === "unavailable") return true;
        const cat = catalogMap.get(providerId);
        if (!prof.isCustomProfile && cat && (cat.disabled || !cat.available) && prof.authStatus !== "authenticated") {
          return true;
        }
        return false;
      }
      const cat = catalogMap.get(providerId);
      if (cat && (cat.disabled || !cat.available)) return true;
      return false;
    };

    for (const cd of data.cooldowns) {
      if (isHiddenBuiltinCooldown(cd.provider)) continue;
      const poolSuffix =
        cd.modelPool === "3p"
          ? " · Claude / GPT"
          : cd.modelPool === "gemini"
            ? " · Gemini"
            : "";
      const name =
        cleanNameFor(cd.provider) + (cd.scope ? " · Google AI Ultra" : poolSuffix);
      const remaining = formatCooldownRemaining(cd.untilIso, nowMs);
      items.push({
        key: `cooldown:${cd.provider}/${cd.scope ?? ""}/${cd.modelPool ?? ""}`,
        tone: "warning",
        text: `${name} 冷却${remaining.startsWith("剩") ? ` ${remaining}` : `中（${remaining}）`}`,
        action: {
          kind: "clear_cooldown",
          providerId: cd.provider,
          ...(cd.scope ? { scope: cd.scope } : {}),
          ...(cd.modelPool ? { modelPool: cd.modelPool } : {}),
          displayLabel: name,
        },
      });
    }
  }

  if (items.length === 0) return null;
  return { tone: hasDanger ? "danger" : "warning", items };
}

function AnomalyStrip({
  theme,
  compact,
  anomaly,
  busyProviderId,
  refreshing,
  onAction,
}: {
  theme: Theme;
  compact: boolean;
  anomaly: ActiveAnomalySummary;
  busyProviderId: string | null;
  refreshing: boolean;
  onAction(action: ActiveAnomalyAction): void;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const accentColor = toneColor(colors, anomaly.tone);

  return (
    <View
      style={{
        borderRadius: 10,
        borderWidth: 1,
        borderColor: tint(accentColor, 0.28, colors.border),
        backgroundColor: tint(accentColor, 0.09, colors.surface2),
        overflow: "hidden",
      }}
    >
      {anomaly.items.map((item, idx) => {
        const itemColor = toneColor(colors, item.tone);
        const action = item.action;
        const actionLabel =
          action?.kind === "login"
            ? "登录"
            : action?.kind === "clear_cooldown"
              ? "解除冷却"
              : action?.kind === "retry_preview"
                ? "重新试算"
                : action?.kind === "refresh_usage"
                  ? "刷新配额"
                  : null;
        const isBusy =
          (action?.kind === "clear_cooldown" && busyProviderId === action.providerId) ||
          ((action?.kind === "retry_preview" || action?.kind === "refresh_usage") && refreshing);

        return (
          <View
            key={item.key}
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              paddingHorizontal: compact ? 12 : 14,
              paddingVertical: 8,
              borderTopWidth: idx === 0 ? 0 : 1,
              borderTopColor: tint(accentColor, 0.16, colors.border),
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
              <Icon
                name={item.tone === "danger" ? "CircleAlert" : "TriangleAlert"}
                size={14}
                color={itemColor}
              />
              <Text
                numberOfLines={2}
                style={{
                  flex: 1,
                  color: colors.foreground,
                  fontSize: type.caption + 0.5,
                  fontWeight: "500",
                  lineHeight: 18,
                }}
              >
                {item.text}
              </Text>
            </View>
            {action && actionLabel ? (
              <Button
                theme={theme}
                compact={false}
                variant={action.kind === "login" ? "primary" : "secondary"}
                label={actionLabel}
                busy={isBusy}
                onPress={() => onAction(action)}
              />
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

function ReadySmartRouterSettings({
  theme,
  compact,
  hostId,
  settings,
}: {
  theme: Theme;
  compact: boolean;
  hostId: string;
  settings: ReadySettings;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const toast = useToast();
  const queryClient = useQueryClient();
  const clearCooldown = useRpc(clearCooldownRpc);
  const values = settings.values;
  const preview = useRouterPreview(values, { hostId, pollMs: PREVIEW_POLL_MS });
  const cluster = useClusterStatusController(hostId);
  const nowMs = useNow(30_000);

  const [editorDraft, setEditorDraft] = useState<RouteDraft | null>(null);
  const [editorSession, setEditorSession] = useState(0);
  const [importOpen, setImportOpen] = useState(false);
  const [decisionsOpen, setDecisionsOpen] = useState(false);
  const [showAllDecisions, setShowAllDecisions] = useState(false);
  const [quickLoginTarget, setQuickLoginTarget] = useState<{ id: string; label: string } | null>(
    null,
  );
  const [clearingCooldownId, setClearingCooldownId] = useState<string | null>(null);

  const data = preview.data;
  const providers = data?.providers ?? [];
  const effectiveDisabledFamilies = data?.disabledFamilies ?? values.cluster.disabledFamilies;
  const fastValue = values.policy.codexFast.fastValue;

  const commit = useCallback(
    async (next: SmartRouterConfig, success?: string) => {
      const ok = await settings.save(normalizeSmartRouterConfigForWrite(next), settings.revision);
      if (ok) {
        if (success) toast.show(success, { variant: "success" });
      } else {
        toast.error("保存没有成功，请重试");
      }
      return ok;
    },
    [settings, toast],
  );

  const openEditor = (draft: RouteDraft) => {
    setEditorSession((n) => n + 1);
    setEditorDraft(draft);
  };

  const anomaly = useMemo(
    () => summarizeActiveAnomalies(data, preview.error, nowMs, values.providerControls),
    [data, preview.error, nowMs, values.providerControls],
  );
  const decisions = data?.recentDecisions ?? [];
  const visibleDecisions = showAllDecisions
    ? decisions
    : decisions.slice(0, DECISIONS_PREVIEW_COUNT);

  const clusterHosts = cluster.query.data?.hosts ?? [];
  const readyHostCount = clusterHosts.filter((h) => h.online && h.state === "ready").length;

  const handleAnomalyAction = useCallback(
    (action: ActiveAnomalyAction) => {
      if (action.kind === "retry_preview" || action.kind === "refresh_usage") {
        void preview.refresh({ forceUsage: true });
        return;
      }
      if (action.kind === "login") {
        setQuickLoginTarget({ id: action.providerId, label: action.displayLabel });
        return;
      }
      if (action.kind === "clear_cooldown") {
        setClearingCooldownId(action.providerId);
        void clearCooldown({
          provider: action.providerId,
          scope: action.scope ?? null,
          ...(action.modelPool ? { modelPool: action.modelPool } : {}),
        })
          .then((res) => {
            toast.show(
              res.cleared
                ? `已解除「${action.displayLabel}」冷却`
                : `「${action.displayLabel}」冷却此前已恢复`,
              { variant: "success" },
            );
            invalidateSmartRouterCaches(queryClient, hostId, {
              instanceId: res.instanceId,
              stateEpoch: res.stateEpoch,
            });
            void preview.refresh({ forceUsage: false });
          })
          .catch(() => {
            toast.error("解除冷却失败");
          })
          .finally(() => {
            setClearingCooldownId(null);
          });
      }
    },
    [clearCooldown, hostId, preview, queryClient, toast],
  );

  return (
    <>
      <AccountStateSyncBridge hostId={hostId} />

      {/* Section 1: Active Status & Routes */}
      <SettingsSection
        title="现状与路由"
        trailing={
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            {clusterHosts.length > 1 ? (
              <Badge
                theme={theme}
                label={`${readyHostCount}/${clusterHosts.length} 节点可用`}
                tone={readyHostCount === clusterHosts.length ? "success" : "warning"}
              />
            ) : null}
            <RefreshControl
              theme={theme}
              usageFetchedAt={data?.usageFetchedAt ?? null}
              refreshing={preview.refreshing}
              nowMs={nowMs}
              onRefresh={() => void preview.refresh()}
            />
          </View>
        }
      >
        <View style={{ gap: 10 }}>
          {anomaly ? (
            <AnomalyStrip
              theme={theme}
              compact={compact}
              anomaly={anomaly}
              busyProviderId={clearingCooldownId}
              refreshing={preview.refreshing}
              onAction={handleAnomalyAction}
            />
          ) : null}

          {values.routes.length === 0 ? (
            <SettingsCard>
              <EmptyRoutes
                theme={theme}
                compact={compact}
                onAdd={() => openEditor(newRouteDraft(providers, effectiveDisabledFamilies))}
                onImport={() => setImportOpen(true)}
              />
            </SettingsCard>
          ) : (
            <>
              <SettingsCard>
                {values.routes.map((route: SmartRouteConfig, index) => (
                  <RouteRow
                    key={route.id}
                    theme={theme}
                    compact={compact}
                    route={route}
                    preview={data?.routes.find((r) => r.routeId === route.id) ?? null}
                    pending={preview.pending}
                    isDefault={index === 0}
                    first={index === 0}
                    providers={providers}
                    providerProfiles={data?.providerProfiles ?? []}
                    fastValue={fastValue}
                    onEdit={() => openEditor(routeToDraft(route))}
                  />
                ))}
              </SettingsCard>

              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <Button
                  theme={theme}
                  compact={false}
                  icon="Plus"
                  label="添加路由"
                  disabled={values.routes.length >= 32}
                  onPress={() => openEditor(newRouteDraft(providers, effectiveDisabledFamilies))}
                />

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={decisionsOpen ? "收起近期路由决策" : "展开近期路由决策"}
                  accessibilityState={{ expanded: decisionsOpen }}
                  onPress={() => setDecisionsOpen((v) => !v)}
                  hitSlop={6}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    opacity: pressed ? 0.65 : 1,
                  })}
                >
                  <Icon name="History" size={13} color={colors.foregroundMuted} />
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5 }}>
                    {decisions.length > 0 ? `近期决策 (${decisions.length})` : "近期决策"}
                  </Text>
                  <Icon
                    name={decisionsOpen ? "ChevronUp" : "ChevronDown"}
                    size={13}
                    color={colors.foregroundMuted}
                  />
                </Pressable>
              </View>

              {decisionsOpen ? (
                <SettingsCard>
                  {!data && preview.pending ? (
                    <MutedLine theme={theme}>正在读取决策记录…</MutedLine>
                  ) : decisions.length === 0 ? (
                    <MutedLine theme={theme}>
                      还没有路由记录。用 Smart Router 新建会话或中途切模后，选择结果会显示在这里。
                    </MutedLine>
                  ) : (
                    visibleDecisions.map((entry, idx) => (
                      <View
                        key={entry.id}
                        style={{
                          borderTopWidth: idx === 0 ? 0 : 1,
                          borderTopColor: colors.border,
                        }}
                      >
                        <DecisionRow
                          theme={theme}
                          compact={compact}
                          entry={entry}
                          fastValue={fastValue}
                          providers={providers}
                          nowMs={nowMs}
                        />
                      </View>
                    ))
                  )}
                  {decisions.length > DECISIONS_PREVIEW_COUNT ? (
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setShowAllDecisions((value) => !value)}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: 4,
                        minHeight: compact ? 42 : 36,
                        borderTopWidth: 1,
                        borderTopColor: colors.border,
                        opacity: pressed ? 0.6 : 1,
                      })}
                    >
                      <Text
                        style={{
                          color: colors.accent,
                          fontSize: type.caption + 0.5,
                          fontWeight: "600",
                        }}
                      >
                        {showAllDecisions ? "收起" : `查看全部 ${decisions.length} 条`}
                      </Text>
                      <Icon
                        name={showAllDecisions ? "ChevronUp" : "ChevronDown"}
                        size={13}
                        color={colors.accent}
                      />
                    </Pressable>
                  ) : null}
                </SettingsCard>
              ) : null}
            </>
          )}
        </View>
      </SettingsSection>

      {/* Section 2: Unified Accounts & Quota */}
      <AccountsSection
        theme={theme}
        compact={compact}
        hostId={hostId}
        data={data}
        previewPending={preview.pending}
        previewError={preview.error}
        values={values}
        saving={settings.saving}
        nowMs={nowMs}
        commit={commit}
        onRefresh={(options) => void preview.refresh(options)}
      />

      {/* Section 3: Cluster, Policy & Backup */}
      <SettingsSection
        title="多机协同、策略与备份"
        trailing={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="探测集群负载"
            accessibilityState={{ busy: cluster.refreshing, disabled: cluster.refreshing }}
            disabled={cluster.refreshing}
            hitSlop={8}
            onPress={() => void cluster.refresh()}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              opacity: pressed ? 0.6 : 1,
            })}
          >
            <Icon
              name="RotateCw"
              size={13}
              color={cluster.refreshing ? colors.foregroundMuted : colors.accent}
            />
            <Text
              style={{
                color: cluster.refreshing ? colors.foregroundMuted : colors.accent,
                fontSize: type.caption + 0.5,
                fontWeight: "600",
              }}
            >
              {cluster.refreshing ? "探测中…" : "探测节点"}
            </Text>
          </Pressable>
        }
      >
        <View style={{ gap: 10 }}>
          <ClusterPanel
            theme={theme}
            compact={compact}
            hostId={hostId}
            values={values}
            saving={settings.saving}
            commit={commit}
            clusterData={cluster.query.data}
            isPending={cluster.query.isPending}
            isError={cluster.query.isError}
            onRefresh={() => void cluster.refresh()}
          />

          <PolicyPanel
            theme={theme}
            compact={compact}
            values={values}
            saving={settings.saving}
            saveError={settings.saveError}
            commit={commit}
          />

          <BackupPanel
            theme={theme}
            compact={compact}
            values={values}
            saving={settings.saving}
            onOpenImport={() => setImportOpen(true)}
            onReset={async () => {
              const ok = await settings.reset();
              if (ok) toast.show("已恢复默认设置", { variant: "success" });
              else toast.error("恢复默认设置没有成功，请重试");
              return ok;
            }}
          />
        </View>
      </SettingsSection>

      {editorDraft ? (
        <RouteEditor
          key={editorSession}
          theme={theme}
          compact={compact}
          hostId={hostId}
          initialDraft={editorDraft}
          config={values}
          providers={providers}
          providerProfiles={data?.providerProfiles ?? []}
          saving={settings.saving}
          saveError={settings.saveError}
          onClose={() => setEditorDraft(null)}
          onSave={(next, route) =>
            commit(
              next,
              editorDraft.originalId === null
                ? `已添加路由「${route.name}」`
                : `已保存路由「${route.name}」`,
            )
          }
          onDelete={(routeId) =>
            commit(removeRoute(values, routeId), `已删除路由「${editorDraft.name}」`)
          }
        />
      ) : null}

      {importOpen ? (
        <ImportEditor
          theme={theme}
          compact={compact}
          current={values}
          saving={settings.saving}
          onClose={() => setImportOpen(false)}
          onImport={(next) => commit(next, `已导入配置，共 ${next.routes.length} 条路由`)}
        />
      ) : null}

      {quickLoginTarget ? (
        <AccountLoginModal
          theme={theme}
          compact={compact}
          providerId={quickLoginTarget.id}
          displayLabel={quickLoginTarget.label}
          onClose={() => setQuickLoginTarget(null)}
          onLoggedIn={(settled?: AccountLoginSessionView) => {
            invalidateSmartRouterCaches(queryClient, hostId, {
              instanceId: settled?.instanceId,
              stateEpoch: settled?.stateEpoch,
            });
            void preview.refresh({ forceUsage: false });
          }}
          onManualRefresh={() => void preview.refresh({ forceUsage: true })}
          onFallbackClose={() => void preview.refresh({ forceUsage: true })}
        />
      ) : null}
    </>
  );
}

export function SmartRouterSettings({ theme, layout, host }: PluginSurfaceProps) {
  const settings = useSettings(smartRouterSettings);

  if (settings.status === "loading") {
    return (
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: typeScale(theme).sm }}>
        读取中…
      </Text>
    );
  }

  if (settings.status !== "ready") {
    return (
      <SettingsSection title="智能路由">
        <SettingsCard>
          <SettingsAction
            label="设置读取失败"
            hint={settings.error}
            actionLabel="重试"
            onPress={() => void settings.reload()}
          />
          {settings.status === "invalid" ? (
            <SettingsAction
              label="恢复默认设置"
              hint="已保存的配置无法识别，恢复后需要重新添加路由"
              actionLabel="恢复"
              onPress={() => void settings.reset()}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
    );
  }

  // Key the ready subtree by `host.id` so host switches strictly isolate preview state,
  // open modals, credential drafts, and pending delete confirmations (H1).
  return (
    <ReadySmartRouterSettings
      key={host.id}
      theme={theme}
      compact={layout.compact}
      hostId={host.id}
      settings={settings}
    />
  );
}
