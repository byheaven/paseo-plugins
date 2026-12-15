import { useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsAction,
  SettingsCard,
  SettingsSection,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { smartRouterSettings, type SmartRouteConfig, type SmartRouterConfig } from "../shared/settings";
import { AccountsSection } from "./accounts-section";
import { BackupSection, ImportEditor } from "./backup-section";
import { ClusterSection } from "./cluster-section";
import { newRouteDraft, removeRoute, routeToDraft, type RouteDraft } from "./config-edit";
import { DecisionRow } from "./decision-list";
import { formatAgo } from "./format";
import { PolicySection } from "./policy-section";
import { Button, Notice } from "./primitives";
import { QuotaRows, relevantReports } from "./quota-overview";
import { useNow } from "./recovery-store";
import { EmptyRoutes, RouteRow } from "./route-card";
import { RouteEditor } from "./route-editor";
import { typeScale, type Theme } from "./theme";
import { useRouterPreview } from "./use-router-preview";

type ReadySettings = Extract<SettingsState<typeof smartRouterSettings.schema>, { status: "ready" }>;

const PREVIEW_POLL_MS = 60_000;
const DECISIONS_PREVIEW_COUNT = 5;

function MutedLine({ theme, children }: { theme: Theme; children: string }) {
  const type = typeScale(theme);
  return (
    <View style={{ paddingHorizontal: 16, paddingVertical: 14 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: type.sm, lineHeight: 20 }}>{children}</Text>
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
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 6, opacity: pressed ? 0.6 : 1 })}
    >
      {ago && !refreshing ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5 }}>{`配额${ago === "刚刚" ? "刚刚" : ` ${ago}`}更新`}</Text>
      ) : null}
      <Icon name="RotateCw" size={13} color={refreshing ? colors.foregroundMuted : colors.accent} />
      <Text style={{ color: refreshing ? colors.foregroundMuted : colors.accent, fontSize: type.caption + 0.5, fontWeight: "600" }}>
        {refreshing ? "正在刷新…" : "刷新"}
      </Text>
    </Pressable>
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
  const values = settings.values;
  const preview = useRouterPreview(values, { pollMs: PREVIEW_POLL_MS });
  const nowMs = useNow(30_000);
  const [editorDraft, setEditorDraft] = useState<RouteDraft | null>(null);
  const [editorSession, setEditorSession] = useState(0);
  const [importOpen, setImportOpen] = useState(false);
  const [showAllDecisions, setShowAllDecisions] = useState(false);

  const data = preview.data;
  const providers = data?.providers ?? [];
  const fastValue = values.policy.codexFast.fastValue;

  const commit = useCallback(
    async (next: SmartRouterConfig, success?: string) => {
      const ok = await settings.save(next, settings.revision);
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

  const decisions = data?.recentDecisions ?? [];
  const visibleDecisions = showAllDecisions ? decisions : decisions.slice(0, DECISIONS_PREVIEW_COUNT);
  const reports = data ? relevantReports(data.usage, values) : [];

  return (
    <>
      <SettingsSection
        title="实时路由与试算"
        trailing={
          values.routes.length > 0 ? (
            <RefreshControl
              theme={theme}
              usageFetchedAt={data?.usageFetchedAt ?? null}
              refreshing={preview.refreshing}
              nowMs={nowMs}
              onRefresh={() => void preview.refresh()}
            />
          ) : undefined
        }
      >
        <View style={{ gap: 10 }}>
          {preview.error ? (
            <Notice
              theme={theme}
              tone="warning"
              icon="TriangleAlert"
              action={
                <View style={{ flexDirection: "row" }}>
                  <Button theme={theme} compact={compact} label="重新试算" onPress={() => void preview.refresh()} />
                </View>
              }
            >
              {`暂时无法试算：${preview.error}`}
            </Notice>
          ) : null}

          {values.routes.length === 0 ? (
            <SettingsCard>
              <EmptyRoutes
                theme={theme}
                compact={compact}
                onAdd={() => openEditor(newRouteDraft(providers))}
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
                    providers={providers}
                    fastValue={fastValue}
                    onEdit={() => openEditor(routeToDraft(route))}
                  />
                ))}
              </SettingsCard>
              <View
                style={{
                  flexDirection: compact ? "column" : "row",
                  alignItems: compact ? "stretch" : "center",
                  gap: compact ? 8 : 12,
                }}
              >
                <Button
                  theme={theme}
                  compact={compact}
                  icon="Plus"
                  label="添加路由"
                  disabled={values.routes.length >= 32}
                  onPress={() => openEditor(newRouteDraft(providers))}
                />
                <Text
                  style={{
                    flex: compact ? undefined : 1,
                    color: colors.foregroundMuted,
                    fontSize: type.caption + 0.5,
                    lineHeight: 18,
                    textAlign: compact ? "left" : "right",
                  }}
                >
                  新建会话时在引擎列表里选 Smart Router，再选一条路由
                </Text>
              </View>
            </>
          )}
        </View>
      </SettingsSection>

      {values.routes.length > 0 && data ? (
        <SettingsSection title="订阅配额">
          <SettingsCard>
            {reports.length > 0 ? (
              <QuotaRows theme={theme} compact={compact} data={data} config={values} nowMs={nowMs} />
            ) : (
              <MutedLine theme={theme}>
                还没读到这些引擎的配额，路由会先按候选顺序启动。
              </MutedLine>
            )}
          </SettingsCard>
        </SettingsSection>
      ) : null}

      <AccountsSection
        theme={theme}
        compact={compact}
        data={data}
        previewPending={preview.pending}
        previewError={preview.error}
        values={values}
        saving={settings.saving}
        nowMs={nowMs}
        commit={commit}
        onRefresh={(options) => void preview.refresh(options)}
      />

      <ClusterSection
        theme={theme}
        compact={compact}
        hostId={hostId}
        values={values}
        saving={settings.saving}
        commit={commit}
      />

      <SettingsSection title="近期决策记录">
        <SettingsCard>
          {!data && preview.pending ? (
            <MutedLine theme={theme}>正在读取…</MutedLine>
          ) : decisions.length === 0 ? (
            <MutedLine theme={theme}>
              还没有记录。用 Smart Router 新建会话或中途切模后，每次选择都会出现在这里。
            </MutedLine>
          ) : (
            visibleDecisions.map((entry) => (
              <DecisionRow
                key={entry.id}
                theme={theme}
                compact={compact}
                entry={entry}
                providers={providers}
                nowMs={nowMs}
              />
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
                minHeight: compact ? 44 : 38,
                opacity: pressed ? 0.6 : 1,
              })}
            >
              <Text style={{ color: colors.accent, fontSize: type.caption + 0.5, fontWeight: "600" }}>
                {showAllDecisions ? "收起" : `查看全部 ${decisions.length} 条`}
              </Text>
              <Icon name={showAllDecisions ? "ChevronUp" : "ChevronDown"} size={13} color={colors.accent} />
            </Pressable>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <PolicySection
        theme={theme}
        compact={compact}
        values={values}
        saving={settings.saving}
        saveError={settings.saveError}
        commit={commit}
      />

      <BackupSection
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

      {editorDraft ? (
        <RouteEditor
          key={editorSession}
          theme={theme}
          compact={compact}
          initialDraft={editorDraft}
          config={values}
          providers={providers}
          saving={settings.saving}
          saveError={settings.saveError}
          onClose={() => setEditorDraft(null)}
          onSave={(next, route) =>
            commit(next, editorDraft.originalId === null ? `已添加路由「${route.name}」` : `已保存路由「${route.name}」`)
          }
          onDelete={(routeId) => commit(removeRoute(values, routeId), `已删除路由「${editorDraft.name}」`)}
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
    </>
  );
}

export function SmartRouterSettings({ theme, layout, host }: PluginSurfaceProps) {
  const settings = useSettings(smartRouterSettings);

  if (settings.status === "loading") {
    return (
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: typeScale(theme).sm }}>读取中…</Text>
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

  return (
    <ReadySmartRouterSettings
      theme={theme}
      compact={layout.compact}
      hostId={host.id}
      settings={settings}
    />
  );
}
