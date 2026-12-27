import { Icon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  resolveProviderBaseFamily,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import type { CandidatePreview, HostProviderCatalogEntry, RoutePreview } from "../shared/rpc";
import type { SmartRouteConfig } from "../shared/settings";
import {
  STRATEGY_LABEL,
  TIER_LABEL,
  candidateHealth,
  formatRouteFailoverNote,
  modelLabel,
  optionLabel,
  providerLabel,
  serviceTierLabel,
} from "./format";
import { Badge, Button, IconButton, Notice } from "./primitives";
import { tint, toneColor, typeScale, type Theme } from "./theme";

type Winner = NonNullable<RoutePreview["winner"]>;

function isWinner(candidate: CandidatePreview, winner: Winner | null): boolean {
  return (
    winner !== null &&
    candidate.provider === winner.provider &&
    candidate.model === winner.model &&
    candidate.tier === winner.tier
  );
}

export function WinnerBlock({
  theme,
  winner,
  providers,
  fastValue,
}: {
  theme: Theme;
  winner: Winner;
  providers: readonly HostProviderCatalogEntry[];
  fastValue: string;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const catalog = providers.find((entry) => entry.id === winner.provider);
  const thinking = optionLabel(catalog?.thinkingOptions, winner.thinkingOptionId);
  const mode = optionLabel(catalog?.modes, winner.modeId);
  const tierLabel = serviceTierLabel(winner.serviceTier, fastValue);
  const details = [providerLabel(providers, winner.provider), TIER_LABEL[winner.tier], thinking, mode]
    .filter(Boolean)
    .join(" · ");

  return (
    <View
      style={{
        gap: 6,
        paddingVertical: 10,
        paddingHorizontal: 12,
        borderRadius: 8,
        backgroundColor: tint(colors.accent, 0.08, colors.surface2),
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <ProviderIcon provider={winner.provider} size={16} color={colors.foreground} />
        <Text
          numberOfLines={1}
          style={{ color: colors.foreground, fontSize: type.base, fontWeight: "600", flexShrink: 1 }}
        >
          {modelLabel(providers, winner.provider, winner.model)}
        </Text>
        {tierLabel ? (
          <Badge
            theme={theme}
            label={tierLabel}
            tone={tierLabel === "Fast" ? "accent" : "muted"}
            icon={tierLabel === "Fast" ? "Zap" : undefined}
          />
        ) : null}
      </View>
      <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5 }}>
        {details}
      </Text>
      <Text style={{ color: colors.foreground, fontSize: type.caption + 0.5, lineHeight: 18 }}>
        {winner.reasonSummary}
      </Text>
      {winner.codexFastSummary ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="Gauge" size={12} color={colors.foregroundMuted} />
          <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, flex: 1 }}>
            {winner.codexFastSummary}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function CandidateLine({
  theme,
  compact,
  candidate,
  enabled,
  winner,
  providers,
}: {
  theme: Theme;
  compact: boolean;
  candidate: CandidatePreview | { provider: string; model: string; tier: CandidatePreview["tier"] };
  enabled: boolean;
  winner: boolean;
  providers: readonly HostProviderCatalogEntry[];
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const evaluated = "status" in candidate ? candidate : null;
  const health = evaluated ? candidateHealth(evaluated.status) : null;
  const healthy = evaluated?.status === "healthy";
  const lowHeadroom =
    healthy &&
    ((typeof evaluated?.weeklyRemainingPct === "number" && evaluated.weeklyRemainingPct <= 15) ||
      (typeof evaluated?.sessionRemainingPct === "number" && evaluated.sessionRemainingPct <= 15));
  const quota = evaluated?.quotaSummary && evaluated.quotaSummary !== "配额未知" ? evaluated.quotaSummary : null;
  const markerColor = winner
    ? colors.accent
    : lowHeadroom
      ? colors.statusWarning
      : health
        ? toneColor(colors, health.tone)
        : colors.border;

  const status = health ? (
    healthy ? (
      evaluated?.demotedByServiceOutage || quota ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
          {evaluated?.demotedByServiceOutage ? (
            <Badge theme={theme} label="官方故障避让" tone="danger" />
          ) : null}
          {quota ? (
            <Text
              numberOfLines={1}
              style={{ color: colors.foregroundMuted, fontSize: type.caption, fontVariant: ["tabular-nums"] }}
            >
              {quota}
            </Text>
          ) : null}
        </View>
      ) : null
    ) : (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
        <Badge theme={theme} label={health.label} tone={health.tone} />
        {quota && (evaluated?.status === "weekly_exhausted" || evaluated?.status === "session_exhausted") ? (
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption, flexShrink: 1 }}>
            {quota}
          </Text>
        ) : null}
      </View>
    )
  ) : null;

  return (
    <View
      accessible
      accessibilityLabel={`${TIER_LABEL[candidate.tier]} ${providerLabel(providers, candidate.provider)} ${modelLabel(providers, candidate.provider, candidate.model)}${winner ? "，当前选中" : ""}${health && !healthy ? `，${health.label}` : ""}`}
      style={{
        flexDirection: compact ? "column" : "row",
        alignItems: compact ? "stretch" : "center",
        gap: compact ? 4 : 10,
        opacity: enabled ? 1 : 0.6,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: compact ? undefined : 1, minWidth: 0 }}>
        <View style={{ width: 14, alignItems: "center" }}>
          {winner ? (
            <Icon name="Check" size={13} color={colors.accent} />
          ) : (
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: markerColor }} />
          )}
        </View>
        <Text style={{ width: 28, color: colors.foregroundMuted, fontSize: type.caption }}>
          {TIER_LABEL[candidate.tier]}
        </Text>
        <ProviderIcon provider={candidate.provider} size={13} color={colors.foregroundMuted} />
        <Text
          numberOfLines={1}
          style={{
            flexShrink: compact ? 1 : 0,
            color: winner ? colors.foreground : healthy || !health ? colors.foreground : colors.foregroundMuted,
            fontSize: type.caption + 0.5,
            fontWeight: winner ? "600" : "400",
          }}
        >
          {modelLabel(providers, candidate.provider, candidate.model)}
        </Text>
        {!compact ? (
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption, flexShrink: 1 }}>
            {providerLabel(providers, candidate.provider)}
          </Text>
        ) : null}
      </View>
      {compact ? (
        <View style={{ paddingLeft: 56, gap: 3 }}>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
            {providerLabel(providers, candidate.provider)}
          </Text>
          {status ? <View style={{ alignItems: "flex-start" }}>{status}</View> : null}
        </View>
      ) : status ? (
        <View style={{ flexShrink: 1, alignItems: "flex-end" }}>{status}</View>
      ) : null}
    </View>
  );
}

/**
 * Calm, scannable route row leading with the live winning model & pool headroom,
 * tucking full candidate breakdown and route editing behind progressive disclosure.
 */
export function RouteRow({
  theme,
  compact,
  route,
  preview,
  pending,
  isDefault,
  first = false,
  providers,
  providerProfiles,
  fastValue,
  onEdit,
}: {
  theme: Theme;
  compact: boolean;
  route: SmartRouteConfig;
  preview: RoutePreview | null;
  pending: boolean;
  isDefault: boolean;
  first?: boolean;
  providers: readonly HostProviderCatalogEntry[];
  providerProfiles?: readonly ProviderRuntimeMeta[];
  fastValue: string;
  onEdit(): void;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const [expanded, setExpanded] = useState(false);

  const winner = preview?.winner ?? null;
  const tierLabel = winner ? serviceTierLabel(winner.serviceTier, fastValue) : null;
  const degraded =
    Boolean(preview && !preview.ok) ||
    winner?.reason === "fail_open_exhausted" ||
    winner?.reason === "fallback_tier";
  const quotaText =
    winner?.quotaSummary && winner.quotaSummary !== "配额未知" ? winner.quotaSummary : null;
  const burningCredits = Boolean(winner?.quotaSummary?.includes("改用 credits"));
  const profiles = providerProfiles ?? [];
  const winnerProfile = winner ? profiles.find((p) => p.id === winner.provider) : undefined;
  const isBuiltinDefaultWinner =
    winner != null &&
    (winnerProfile
      ? !winnerProfile.isCustomProfile
      : winner.provider === "codex" ||
        winner.provider === "claude" ||
        winner.provider === "antigravity" ||
        winner.provider === "better-paseo-antigravity");
  const winnerBaseFamily = winner
    ? resolveProviderBaseFamily(winner.provider, profiles)
    : null;
  const hasMultipleSameFamilySlots =
    isBuiltinDefaultWinner &&
    winnerBaseFamily != null &&
    providers.filter(
      (p) =>
        p.available &&
        !p.disabled &&
        resolveProviderBaseFamily(p.id, profiles) === winnerBaseFamily,
    ).length > 1;
  const rawWinnerProviderText = winner ? providerLabel(providers, winner.provider) : null;
  const winnerProviderText =
    rawWinnerProviderText && hasMultipleSameFamilySlots
      ? `${rawWinnerProviderText} · 默认`
      : rawWinnerProviderText;
  const patienceNote = formatRouteFailoverNote(route.failoverPolicy);

  return (
    <View
      style={{
        borderTopWidth: first ? 0 : 1,
        borderTopColor: colors.border,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: compact ? "flex-start" : "center",
          justifyContent: "space-between",
          gap: compact ? 8 : 12,
          paddingHorizontal: compact ? 14 : 16,
          paddingVertical: compact ? 12 : 11,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${route.name}，${expanded ? "收起候选明细" : "展开候选明细"}`}
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((v) => !v)}
          style={({ pressed }) => ({
            flex: 1,
            minWidth: 0,
            flexDirection: compact ? "column" : "row",
            alignItems: compact ? "stretch" : "center",
            gap: compact ? 6 : 14,
            opacity: pressed ? 0.72 : 1,
          })}
        >
          <View
            style={{
              width: compact ? undefined : 188,
              flexShrink: 0,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              minWidth: 0,
            }}
          >
            <Icon
              name={expanded ? "ChevronDown" : "ChevronRight"}
              size={14}
              color={colors.foregroundMuted}
            />
            <Text
              numberOfLines={1}
              style={{
                color: colors.foreground,
                fontSize: type.sm + 0.5,
                fontWeight: "600",
                flexShrink: 1,
              }}
            >
              {route.name}
            </Text>
            {isDefault ? <Badge theme={theme} label="默认" tone="accent" /> : null}
          </View>

          <View style={{ flex: 1, minWidth: 0, gap: 3, paddingLeft: compact ? 20 : 0 }}>
            {preview && !preview.ok ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Icon name="CircleAlert" size={14} color={colors.statusDanger} />
                <Text
                  numberOfLines={1}
                  style={{ color: colors.statusDanger, fontSize: type.sm, fontWeight: "500", flex: 1 }}
                >
                  {preview.error ?? "当前无可用订阅候选"}
                </Text>
              </View>
            ) : winner ? (
              <>
                <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                  <ProviderIcon provider={winner.provider} size={14} color={colors.foreground} />
                  <Text
                    numberOfLines={1}
                    style={{
                      color: colors.foreground,
                      fontSize: type.sm,
                      fontWeight: "600",
                      flexShrink: 1,
                    }}
                  >
                    {modelLabel(providers, winner.provider, winner.model)}
                  </Text>
                  {winnerProviderText ? (
                    <Text
                      numberOfLines={1}
                      style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5, flexShrink: 1 }}
                    >
                      {winnerProviderText}
                    </Text>
                  ) : null}
                  {tierLabel === "Fast" ? (
                    <Badge theme={theme} label="Fast" tone="accent" icon="Zap" />
                  ) : null}
                  {burningCredits ? (
                    <Badge theme={theme} label="正在消耗 credits" tone="warning" />
                  ) : null}
                  {degraded ? (
                    <Badge
                      theme={theme}
                      label={winner.reason === "fallback_tier" ? "已降级兜底" : "额度紧张"}
                      tone="warning"
                    />
                  ) : null}
                </View>
                {quotaText ? (
                  <Text
                    numberOfLines={1}
                    style={{
                      color: colors.foregroundMuted,
                      fontSize: type.caption,
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {quotaText}
                  </Text>
                ) : null}
              </>
            ) : (
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5 }}>
                {pending ? "正在按实时配额试算…" : "暂未获取到试算结果"}
              </Text>
            )}
          </View>
        </Pressable>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <IconButton
            theme={theme}
            compact={false}
            icon="Pencil"
            label={`编辑路由 ${route.name}`}
            onPress={onEdit}
          />
        </View>
      </View>

      {expanded ? (
        <View
          style={{
            paddingHorizontal: compact ? 14 : 16,
            paddingTop: 2,
            paddingBottom: 14,
            paddingLeft: compact ? 14 : 36,
            gap: 10,
          }}
        >
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
              {[STRATEGY_LABEL[route.strategy], `${route.candidates.length} 个候选`, patienceNote]
                .filter(Boolean)
                .join(" · ")}
            </Text>
            {route.description ? (
              <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: type.caption, flexShrink: 1 }}>
                {`· ${route.description}`}
              </Text>
            ) : null}
          </View>

          {winner?.reasonSummary ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5, lineHeight: 18 }}>
              {`选中原因：${winner.reasonSummary}${winner.codexFastSummary ? ` · ${winner.codexFastSummary}` : ""}`}
            </Text>
          ) : null}

          {preview?.warning && preview.warning !== winner?.reasonSummary ? (
            <Notice theme={theme} tone="warning" icon="TriangleAlert">
              {preview.warning}
            </Notice>
          ) : null}

          {route.candidates.length > 0 ? (
            <View
              style={{
                gap: compact ? 9 : 7,
                paddingVertical: 10,
                paddingHorizontal: 12,
                borderRadius: 8,
                backgroundColor: colors.surface1,
                borderWidth: 1,
                borderColor: colors.border,
              }}
            >
              {route.candidates.map((candidate, index) => {
                const evaluated = preview?.candidates[index];
                const matches =
                  evaluated &&
                  evaluated.provider === candidate.provider &&
                  evaluated.model === candidate.model;
                return (
                  <CandidateLine
                    key={`${index}:${candidate.provider}:${candidate.model}`}
                    theme={theme}
                    compact={compact}
                    candidate={matches ? evaluated : candidate}
                    enabled={candidate.enabled}
                    winner={matches ? isWinner(evaluated, winner) : false}
                    providers={providers}
                  />
                );
              })}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function EmptyRoutes({
  theme,
  compact,
  onAdd,
  onImport,
}: {
  theme: Theme;
  compact: boolean;
  onAdd(): void;
  onImport(): void;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  return (
    <View style={{ alignItems: "center", gap: 14, paddingVertical: 28, paddingHorizontal: 20 }}>
      <View
        style={{
          width: 44,
          height: 44,
          borderRadius: 22,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: tint(colors.accent, 0.12, colors.surface2),
        }}
      >
        <Icon name="GitBranch" size={20} color={colors.accent} />
      </View>
      <View style={{ gap: 6, alignItems: "center", maxWidth: 420 }}>
        <Text style={{ color: colors.foreground, fontSize: type.lg, fontWeight: "600" }}>
          还没有路由
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: type.sm, lineHeight: 21, textAlign: "center" }}>
          一条路由是一组候选引擎。新建会话时选择 Smart Router，它会按本机实时配额挑出此刻最合适的一个。
        </Text>
      </View>
      <View style={{ flexDirection: compact ? "column" : "row", gap: 8, alignSelf: compact ? "stretch" : "center" }}>
        <Button theme={theme} compact={compact} variant="primary" icon="Plus" label="添加第一条路由" onPress={onAdd} />
        <Button theme={theme} compact={compact} icon="FileInput" label="从 JSON 导入" onPress={onImport} />
      </View>
    </View>
  );
}
