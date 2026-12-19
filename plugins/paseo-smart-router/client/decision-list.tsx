import { Icon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { CREDITS_BURN_FAST_SUMMARY, type RouteDecisionEntry } from "../shared/route-metadata";
import type { HostProviderCatalogEntry } from "../shared/rpc";
import {
  DECISION_KIND,
  TIER_LABEL,
  formatMoment,
  modelLabel,
  providerLabel,
  reasonLabel,
  serviceTierLabel,
} from "./format";
import { Badge } from "./primitives";
import { typeScale, type Theme } from "./theme";

export function DecisionRow({
  theme,
  compact,
  entry,
  providers,
  fastValue,
  nowMs,
}: {
  theme: Theme;
  compact: boolean;
  entry: RouteDecisionEntry;
  providers: readonly HostProviderCatalogEntry[];
  fastValue: string;
  nowMs: number;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const kind = DECISION_KIND[entry.kind];
  const isDirectReroute = entry.reason === "direct_same_family_reroute";
  const moment = formatMoment(entry.at, nowMs);
  const from =
    entry.fromProvider && (entry.kind !== "create" || isDirectReroute)
      ? `${providerLabel(providers, entry.fromProvider)}${entry.fromModel ? ` ${modelLabel(providers, entry.fromProvider, entry.fromModel)}` : ""}`
      : null;
  const target = [
    providerLabel(providers, entry.provider),
    entry.tier ? TIER_LABEL[entry.tier] : null,
    serviceTierLabel(entry.serviceTier, fastValue),
  ]
    .filter(Boolean)
    .join(" · ");
  const reasonBadge = isDirectReroute ? reasonLabel(entry.reason) : null;
  const detailLine = [
    entry.codexFastReason === "credits_burn_no_fast" ? CREDITS_BURN_FAST_SUMMARY : null,
    entry.agentTitle,
    entry.reasonSummary,
    isDirectReroute && entry.quotaSummary ? entry.quotaSummary : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "flex-start",
        gap: 12,
        paddingHorizontal: compact ? 14 : 16,
        paddingVertical: 12,
      }}
    >
      {compact ? null : (
        <Text
          style={{
            width: 76,
            paddingTop: 1,
            color: colors.foregroundMuted,
            fontSize: type.caption + 0.5,
            fontVariant: ["tabular-nums"],
          }}
        >
          {moment}
        </Text>
      )}
      <View style={{ flex: 1, minWidth: 0, gap: 5 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Badge theme={theme} label={reasonBadge ?? kind.label} tone={isDirectReroute ? "accent" : kind.tone} />
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "600", flexShrink: 1 }}>
            {entry.routeName ?? "未绑定路由"}
          </Text>
          {compact ? (
            <Text style={{ marginLeft: "auto", color: colors.foregroundMuted, fontSize: type.caption, fontVariant: ["tabular-nums"] }}>
              {moment}
            </Text>
          ) : null}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          {from ? (
            <>
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5, flexShrink: 1 }}>
                {from}
              </Text>
              <Icon name="ArrowRight" size={11} color={colors.foregroundMuted} />
            </>
          ) : null}
          <ProviderIcon provider={entry.provider} size={13} color={colors.foreground} />
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: type.caption + 0.5, flexShrink: 1 }}>
            {modelLabel(providers, entry.provider, entry.model)}
          </Text>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
            {target}
          </Text>
        </View>
        <Text numberOfLines={3} style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5, lineHeight: 18 }}>
          {detailLine}
        </Text>
      </View>
    </View>
  );
}
