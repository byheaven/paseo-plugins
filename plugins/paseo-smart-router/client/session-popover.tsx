import {
  useAgent,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { ComposerPill, Icon, ProviderIcon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useMemo, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { formatAutoResumeCountdown, formatWallClock } from "../shared/auto-resume";
import { formatErrorRetryCategoryLabel, formatRetryCountdown } from "../shared/error-retry";
import {
  SMART_ROUTER_ROUTE_METADATA_KEY,
  parseRouteProvenance,
  type RouteProvenance,
} from "../shared/route-metadata";
import type { HostProviderCatalogEntry } from "../shared/rpc";
import {
  TIER_LABEL,
  codexFastReasonLabel,
  formatMoment,
  modelLabel,
  optionLabel,
  providerLabel,
  resolvePillPresentation,
  serviceTierLabel,
  switchTriggerLabel,
} from "./format";
import { Badge, Button, KeyValue } from "./primitives";
import { CancelRecoveryButton, RetryNowButton } from "./recovery-actions";
import {
  recoveryHeadline,
  recoveryKey,
  recoveryTickMs,
  recoveryVisual,
  type TrackedRecoveryEntry,
} from "./recovery-model";
import { useAgentRecovery, useNow, type RecoveryStore } from "./recovery-store";
import { tint, toneColor, typeScale, type Theme } from "./theme";
import { useProviderCatalog } from "./use-provider-catalog";

interface SessionSurfaceDeps {
  store: RecoveryStore;
  openSettings(): void;
}

function useRouteProvenance(agentId: string): RouteProvenance | null {
  const raw = useAgent(agentId, (agent) => agent.metadata[SMART_ROUTER_ROUTE_METADATA_KEY] ?? null);
  return useMemo(() => parseRouteProvenance(raw), [raw]);
}

/**
 * The popover's raw canvas: bounded, scrollable, padded, identical in popovers and sheets.
 * No fixed width: the host surface may size to content or stretch, so the frame fills
 * whatever it is given between a readable minimum and the host's own 420 cap.
 */
export function PopoverFrame({
  theme,
  compact,
  children,
  footer,
}: {
  theme: Theme;
  compact: boolean;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const { colors } = theme;
  return (
    <View
      style={{
        flex: 1,
        minHeight: 0,
        width: compact ? "100%" : undefined,
        minWidth: compact ? undefined : 320,
        maxWidth: compact ? "100%" : 420,
        backgroundColor: colors.surface0,
      }}
    >
      <ScrollView
        style={{ flex: 1, minHeight: 0 }}
        contentContainerStyle={{ padding: 16, gap: 14 }}
      >
        {children}
      </ScrollView>
      {footer ? (
        <View
          style={{
            paddingHorizontal: 16,
            paddingVertical: 12,
            gap: 8,
            borderTopWidth: 1,
            borderTopColor: colors.border,
          }}
        >
          {footer}
        </View>
      ) : null}
    </View>
  );
}

function PopoverHeader({
  theme,
  icon,
  iconColor,
  title,
  subtitle,
  trailing,
}: {
  theme: Theme;
  icon: string;
  iconColor: string;
  title: string;
  subtitle?: string | null;
  trailing?: ReactNode;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
      <View
        style={{
          width: 28,
          height: 28,
          borderRadius: 8,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: tint(iconColor, 0.14, colors.surface2),
        }}
      >
        <Icon name={icon} size={15} color={iconColor} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={{ color: colors.foreground, fontSize: type.sm + 0.5, fontWeight: "600", lineHeight: 20 }}>
          {title}
        </Text>
        {subtitle ? (
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5 }}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {trailing}
    </View>
  );
}

function EngineLine({
  theme,
  provider,
  model,
  catalog,
  thinkingOptionId,
  serviceTier,
  fastValue,
  emphasis = true,
}: {
  theme: Theme;
  provider: string;
  model: string | null;
  catalog: readonly HostProviderCatalogEntry[];
  thinkingOptionId?: string | null;
  serviceTier?: string | null;
  fastValue?: string;
  emphasis?: boolean;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const entry = catalog.find((item) => item.id === provider);
  const modelName = modelLabel(catalog, provider, model);
  const thinking = optionLabel(entry?.thinkingOptions, thinkingOptionId);
  const tier = serviceTierLabel(serviceTier, fastValue);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
      <ProviderIcon provider={provider} size={emphasis ? 15 : 13} color={emphasis ? colors.foreground : colors.foregroundMuted} />
      <Text
        numberOfLines={1}
        style={{
          flexShrink: 1,
          color: emphasis ? colors.foreground : colors.foregroundMuted,
          fontSize: emphasis ? type.sm : type.caption + 0.5,
          fontWeight: emphasis ? "600" : "400",
        }}
      >
        {modelName}
      </Text>
      <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5 }}>
        {[providerLabel(catalog, provider), thinking].filter(Boolean).join(" · ")}
      </Text>
      {tier ? <Badge theme={theme} label={tier} tone={tier === "Fast" ? "accent" : "muted"} icon={tier === "Fast" ? "Zap" : undefined} /> : null}
    </View>
  );
}

function ExpandableText({ theme, text }: { theme: Theme; text: string }) {
  const { colors } = theme;
  const type = typeScale(theme);
  const [open, setOpen] = useState(false);
  const long = text.length > 140;
  return (
    <Pressable
      accessibilityRole={long ? "button" : "text"}
      accessibilityLabel={long ? (open ? "收起错误原文" : "展开错误原文") : undefined}
      disabled={!long}
      onPress={() => setOpen((value) => !value)}
      style={{ padding: 10, borderRadius: 8, backgroundColor: colors.surface1, gap: 4 }}
    >
      <Text
        numberOfLines={open ? undefined : 3}
        selectable
        style={{ color: colors.foregroundMuted, fontSize: type.caption, lineHeight: 17 }}
      >
        {text}
      </Text>
      {long ? (
        <Text style={{ color: colors.accent, fontSize: type.caption, fontWeight: "600" }}>
          {open ? "收起" : "展开原文"}
        </Text>
      ) : null}
    </Pressable>
  );
}

function RouteSummary({
  theme,
  provenance,
  onOpenSettings,
}: {
  theme: Theme;
  provenance: RouteProvenance;
  onOpenSettings(): void;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`路由 ${provenance.routeName}，打开路由设置`}
      onPress={onOpenSettings}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingVertical: 8,
        paddingHorizontal: 10,
        borderRadius: 8,
        backgroundColor: pressed ? colors.surface2 : colors.surface1,
      })}
    >
      <Icon name="GitBranch" size={13} color={colors.foregroundMuted} />
      <Text numberOfLines={1} style={{ flex: 1, color: colors.foregroundMuted, fontSize: type.caption + 0.5 }}>
        {`由路由「${provenance.routeName}」创建 · ${TIER_LABEL[provenance.tier]}`}
      </Text>
      <Icon name="ChevronRight" size={13} color={colors.foregroundMuted} />
    </Pressable>
  );
}

function RecoveryDetails({
  theme,
  compact,
  entry,
  provenance,
  catalog,
  close,
  onOpenSettings,
}: {
  theme: Theme;
  compact: boolean;
  entry: TrackedRecoveryEntry;
  provenance: RouteProvenance | null;
  catalog: readonly HostProviderCatalogEntry[];
  close(): void;
  onOpenSettings(): void;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const nowMs = useNow(recoveryTickMs(entry));
  const visual = recoveryVisual(entry);
  const accent = toneColor(colors, visual.tone);
  const dueMs = Date.parse(entry.state.dueAt);
  const hasDue = Number.isFinite(dueMs);

  let facts: ReactNode;
  if (entry.kind === "error-retry") {
    const { state } = entry;
    const attempt = Math.min(state.attempts + (state.status === "waiting" ? 1 : 0), state.maxAttempts);
    facts = (
      <>
        <KeyValue theme={theme} label="原因">{formatErrorRetryCategoryLabel(state.category)}</KeyValue>
        {state.status === "waiting" && hasDue ? (
          <KeyValue theme={theme} label="下次重试">
            <Text style={{ color: colors.foreground, fontSize: type.caption + 0.5, lineHeight: 18, fontVariant: ["tabular-nums"] }}>
              {`${formatRetryCountdown(dueMs, nowMs)} 后（${formatWallClock(dueMs)}）`}
            </Text>
          </KeyValue>
        ) : null}
        <KeyValue theme={theme} label="进度">{`第 ${Math.max(1, attempt)} 次，共 ${state.maxAttempts} 次`}</KeyValue>
      </>
    );
  } else {
    const { state } = entry;
    facts =
      state.mode === "delegated" ? (
        <>
          <KeyValue theme={theme} label="处理 Bot">{state.delegatedBot ?? "负责的 Bot"}</KeyValue>
          {state.windowLabel ? <KeyValue theme={theme} label="用尽窗口">{state.windowLabel}</KeyValue> : null}
        </>
      ) : (
        <>
          {hasDue ? (
            <KeyValue theme={theme} label="预计续跑">
              <Text style={{ color: colors.foreground, fontSize: type.caption + 0.5, lineHeight: 18, fontVariant: ["tabular-nums"] }}>
                {`${formatWallClock(dueMs)}（${formatAutoResumeCountdown(dueMs, nowMs)}）`}
              </Text>
            </KeyValue>
          ) : null}
          {state.windowLabel ? <KeyValue theme={theme} label="用尽窗口">{state.windowLabel}</KeyValue> : null}
          <KeyValue theme={theme} label="进度">
            {`第 ${Math.min(state.attempts + 1, state.maxAttempts)} 次，共 ${state.maxAttempts} 次`}
          </KeyValue>
        </>
      );
  }

  const history = entry.kind === "error-retry" ? entry.state.history.slice(-3) : [];

  return (
    <PopoverFrame
      theme={theme}
      compact={compact}
      footer={
        <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
          {entry.kind === "error-retry" && entry.state.status === "waiting" ? (
            <RetryNowButton theme={theme} compact={compact} entry={entry} onDone={close} grow={!compact} />
          ) : null}
          <CancelRecoveryButton theme={theme} compact={compact} entry={entry} onDone={close} grow={!compact} />
        </View>
      }
    >
      <PopoverHeader
        theme={theme}
        icon={visual.icon}
        iconColor={accent}
        title={recoveryHeadline(entry)}
        subtitle={entry.title}
      />
      <View style={{ gap: 8 }}>
        <KeyValue theme={theme} label="引擎">
          <EngineLine theme={theme} provider={entry.state.provider} model={entry.state.model} catalog={catalog} emphasis={false} />
        </KeyValue>
        {facts}
      </View>
      {entry.state.statusNote ? (
        <Text style={{ color: colors.foreground, fontSize: type.caption + 0.5, lineHeight: 18 }}>
          {entry.state.statusNote}
        </Text>
      ) : null}
      <ExpandableText theme={theme} text={entry.state.reasonMessage} />
      {history.length > 0 ? (
        <View style={{ gap: 4 }}>
          {history.map((record) => (
            <Text key={`${record.attempt}:${record.at}`} numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
              {`${formatMoment(record.at, nowMs)} · 第 ${record.attempt} 次 · ${record.error}`}
            </Text>
          ))}
        </View>
      ) : null}
      {provenance ? <RouteSummary theme={theme} provenance={provenance} onOpenSettings={onOpenSettings} /> : null}
    </PopoverFrame>
  );
}

function ProvenanceDetails({
  theme,
  compact,
  agentId,
  provenance,
  catalog,
  onOpenSettings,
}: {
  theme: Theme;
  compact: boolean;
  agentId: string;
  provenance: RouteProvenance;
  catalog: readonly HostProviderCatalogEntry[];
  onOpenSettings(): void;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const nowMs = useNow(60_000);
  const liveProvider = useAgent(agentId, (agent) => agent.provider);
  const liveModel = useAgent(agentId, (agent) => agent.model);
  const liveThinking = useAgent(agentId, (agent) => agent.thinkingOptionId);
  const switched = provenance.switches.length > 0;
  const firstSwitch = provenance.switches[0];
  const lastSwitch = provenance.switches[provenance.switches.length - 1];
  const originProvider =
    switched &&
    firstSwitch &&
    provenance.provider === lastSwitch?.toProvider &&
    provenance.model === lastSwitch?.toModel &&
    firstSwitch.fromProvider !== provenance.provider
      ? firstSwitch.fromProvider
      : provenance.provider;
  const originModel =
    originProvider === firstSwitch?.fromProvider && firstSwitch?.fromModel
      ? firstSwitch.fromModel
      : provenance.model;
  const currentProvider = liveProvider ?? lastSwitch?.toProvider ?? provenance.provider;
  const currentModel = liveModel ?? lastSwitch?.toModel ?? provenance.model;
  const showQuotaLine =
    Boolean(provenance.quotaSummary) &&
    !provenance.reasonSummary.includes(provenance.quotaSummary!);

  return (
    <PopoverFrame
      theme={theme}
      compact={compact}
      footer={
        <View style={{ flexDirection: "row" }}>
          <Button
            theme={theme}
            compact={compact}
            variant="ghost"
            icon="Settings2"
            label="路由设置"
            onPress={onOpenSettings}
          />
        </View>
      }
    >
      <PopoverHeader
        theme={theme}
        icon="GitBranch"
        iconColor={colors.accent}
        title={`路由 · ${provenance.routeName}`}
        subtitle={`${formatMoment(provenance.decidedAt, nowMs)} 新建时选定`}
        trailing={<Badge theme={theme} label={TIER_LABEL[provenance.tier]} />}
      />

      <View
        style={{
          gap: 8,
          padding: 12,
          borderRadius: 10,
          backgroundColor: tint(colors.accent, 0.08, colors.surface1),
        }}
      >
        <EngineLine
          theme={theme}
          provider={switched ? currentProvider : provenance.provider}
          model={switched ? currentModel : provenance.model}
          catalog={catalog}
          thinkingOptionId={switched ? liveThinking : provenance.thinkingOptionId}
          serviceTier={switched ? null : provenance.serviceTier}
        />
        <Text style={{ color: colors.foreground, fontSize: type.caption + 0.5, lineHeight: 18 }}>
          {switched && lastSwitch ? lastSwitch.reason : provenance.reasonSummary}
        </Text>
        {lastSwitch ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Badge theme={theme} label={switchTriggerLabel(lastSwitch.trigger)} tone="warning" />
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, fontVariant: ["tabular-nums"] }}>
              {`${formatMoment(lastSwitch.at, nowMs)} 中途切换`}
            </Text>
          </View>
        ) : null}
      </View>

      <View style={{ gap: 8 }}>
        {switched ? (
          <KeyValue theme={theme} label="新建时">
            <EngineLine
              theme={theme}
              provider={originProvider}
              model={originModel}
              catalog={catalog}
              serviceTier={provenance.serviceTier}
              emphasis={false}
            />
          </KeyValue>
        ) : null}
        {switched ? <KeyValue theme={theme} label="选择原因">{provenance.reasonSummary}</KeyValue> : null}
        {showQuotaLine && provenance.quotaSummary ? (
          <KeyValue theme={theme} label="当时额度">{provenance.quotaSummary}</KeyValue>
        ) : null}
        {provenance.codexFastReason ? (
          <KeyValue theme={theme} label="Fast">{codexFastReasonLabel(provenance.codexFastReason)}</KeyValue>
        ) : null}
      </View>

      {provenance.switches.length > 1 ? (
        <View style={{ gap: 10 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5, fontWeight: "600" }}>
            {`中途切换 ${provenance.switches.length} 次`}
          </Text>
          {provenance.switches.map((event, index) => (
            <View key={`${event.at}:${index}`} style={{ flexDirection: "row", gap: 10 }}>
              <View style={{ alignItems: "center", paddingTop: 5 }}>
                <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: colors.statusWarning }} />
                {index < provenance.switches.length - 1 ? (
                  <View style={{ width: 1, flex: 1, marginTop: 3, backgroundColor: colors.border }} />
                ) : null}
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 3, paddingBottom: 2 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, fontVariant: ["tabular-nums"] }}>
                    {formatMoment(event.at, nowMs)}
                  </Text>
                  <Badge theme={theme} label={switchTriggerLabel(event.trigger)} tone="warning" />
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                  <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5, flexShrink: 1 }}>
                    {event.fromModel
                      ? modelLabel(catalog, event.fromProvider, event.fromModel)
                      : providerLabel(catalog, event.fromProvider)}
                  </Text>
                  <Icon name="ArrowRight" size={11} color={colors.foregroundMuted} />
                  <ProviderIcon provider={event.toProvider} size={12} color={colors.foreground} />
                  <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: type.caption + 0.5, flexShrink: 1 }}>
                    {modelLabel(catalog, event.toProvider, event.toModel)}
                  </Text>
                </View>
                {index < provenance.switches.length - 1 ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, lineHeight: 16 }}>
                    {event.reason}
                  </Text>
                ) : null}
              </View>
            </View>
          ))}
        </View>
      ) : null}
    </PopoverFrame>
  );
}

function EndedNotice({ theme, compact, provenance, onOpenSettings }: {
  theme: Theme;
  compact: boolean;
  provenance: RouteProvenance | null;
  onOpenSettings(): void;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  return (
    <PopoverFrame theme={theme} compact={compact}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon name="CircleCheck" size={15} color={colors.statusSuccess} />
        <Text style={{ color: colors.foreground, fontSize: type.sm }}>这次恢复已经结束</Text>
      </View>
      {provenance ? <RouteSummary theme={theme} provenance={provenance} onOpenSettings={onOpenSettings} /> : null}
    </PopoverFrame>
  );
}

export function createSessionSurfaces({ store, openSettings }: SessionSurfaceDeps) {
  function SessionPopover({ theme, layout, agentId, close }: PluginComposerPillPopoverProps) {
    const recovery = useAgentRecovery(store, agentId);
    const provenance = useRouteProvenance(agentId);
    const catalog = useProviderCatalog();
    // Pin the popover to the recovery it opened on, so actions never hit a newer job unannounced.
    const [openedKey] = useState(() => (recovery ? recoveryKey(recovery) : null));
    const goToSettings = () => {
      close();
      openSettings();
    };

    if (openedKey !== null) {
      if (!recovery || recoveryKey(recovery) !== openedKey) {
        return <EndedNotice theme={theme} compact={layout.compact} provenance={provenance} onOpenSettings={goToSettings} />;
      }
      return (
        <RecoveryDetails
          theme={theme}
          compact={layout.compact}
          entry={recovery}
          provenance={provenance}
          catalog={catalog}
          close={close}
          onOpenSettings={goToSettings}
        />
      );
    }
    if (provenance) {
      return (
        <ProvenanceDetails
          theme={theme}
          compact={layout.compact}
          agentId={agentId}
          provenance={provenance}
          catalog={catalog}
          onOpenSettings={goToSettings}
        />
      );
    }
    return <EndedNotice theme={theme} compact={layout.compact} provenance={null} onOpenSettings={goToSettings} />;
  }

  function SessionPill({ agentId, openPopover }: PluginComposerPillItemProps) {
    const recovery = useAgentRecovery(store, agentId);
    const provenance = useRouteProvenance(agentId);
    const nowMs = useNow(recoveryTickMs(recovery));
    const pill = resolvePillPresentation({ recovery, provenance, nowMs });
    if (!pill) return null;
    return (
      <ComposerPill
        icon={pill.icon}
        label={pill.label}
        title={pill.title}
        onPress={() => openPopover(SessionPopover)}
      />
    );
  }

  return { SessionPill, SessionPopover };
}
