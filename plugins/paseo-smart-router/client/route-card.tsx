import { Icon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import type { CandidatePreview, HostProviderCatalogEntry, RoutePreview } from "../shared/rpc";
import type { SmartRouteConfig } from "../shared/settings";
import {
  STRATEGY_LABEL,
  TIER_LABEL,
  candidateHealth,
  modelLabel,
  optionLabel,
  providerLabel,
  serviceTierLabel,
} from "./format";
import { Badge, Button, Notice } from "./primitives";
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
      quota ? (
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption, fontVariant: ["tabular-nums"] }}>
          {quota}
        </Text>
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
            <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: markerColor }} />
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
        <View style={{ paddingLeft: 58, gap: 3 }}>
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

export function RouteRow({
  theme,
  compact,
  route,
  preview,
  pending,
  isDefault,
  providers,
  fastValue,
  onEdit,
}: {
  theme: Theme;
  compact: boolean;
  route: SmartRouteConfig;
  preview: RoutePreview | null;
  pending: boolean;
  isDefault: boolean;
  providers: readonly HostProviderCatalogEntry[];
  fastValue: string;
  onEdit(): void;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const winner = preview?.winner ?? null;
  const disabledCount = route.candidates.filter((c) => !c.enabled).length;

  return (
    <View style={{ paddingHorizontal: compact ? 14 : 16, paddingVertical: 14, gap: 12 }}>
      <View style={{ gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0, flexWrap: "wrap" }}>
            <Text
              numberOfLines={1}
              style={{ color: colors.foreground, fontSize: type.base + 1, fontWeight: "600", flexShrink: 1 }}
            >
              {route.name}
            </Text>
            {isDefault ? <Badge theme={theme} label="默认" tone="accent" /> : null}
          </View>
          <Button
            theme={theme}
            compact={compact}
            variant="ghost"
            icon="Pencil"
            label="编辑"
            accessibilityLabel={`编辑路由 ${route.name}`}
            onPress={onEdit}
          />
        </View>
        {route.description ? (
          <Text numberOfLines={compact ? 3 : 2} style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5, lineHeight: 18 }}>
            {route.description}
          </Text>
        ) : null}
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption, lineHeight: 16 }}>
          {[
            STRATEGY_LABEL[route.strategy],
            disabledCount > 0
              ? `${route.candidates.length} 个候选，${disabledCount} 个已停用`
              : `${route.candidates.length} 个候选`,
          ].join(" · ")}
        </Text>
      </View>

      {preview && !preview.ok ? (
        <Notice theme={theme} tone="danger" icon="CircleAlert">
          {`${preview.error ?? "这条路由当前选不出可用引擎"}。用它新建会话会失败。`}
        </Notice>
      ) : winner ? (
        <View style={{ gap: 8 }}>
          <WinnerBlock theme={theme} winner={winner} providers={providers} fastValue={fastValue} />
          {preview?.warning && preview.warning !== winner.reasonSummary ? (
            <Notice theme={theme} tone="warning" icon="TriangleAlert">
              {preview.warning}
            </Notice>
          ) : null}
        </View>
      ) : (
        <View
          style={{
            paddingVertical: 10,
            paddingHorizontal: 12,
            borderRadius: 8,
            backgroundColor: colors.surface2,
          }}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5 }}>
            {pending ? "正在按实时配额试算…" : "暂时无法试算，稍后会自动重试"}
          </Text>
        </View>
      )}

      {route.candidates.length > 0 ? (
        <View style={{ gap: compact ? 10 : 7 }}>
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
