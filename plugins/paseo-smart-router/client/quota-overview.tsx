import { Icon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { isCodexFamily } from "../shared/provider-family";
import { evaluateCodexFastDecision } from "../shared/routing-engine";
import type { RouterPreviewOutput } from "../shared/rpc";
import type { SmartRouterConfig } from "../shared/settings";
import { isProtectedPaidCreditsReport, type NormalizedUsageReport } from "../shared/usage-types";
import { formatResetIn, providerLabel, usageTone, windowUsedPct } from "./format";
import { Badge, Meter } from "./primitives";
import { toneColor, typeScale, type Theme } from "./theme";

/** Reports for engines the routes use, in route order; every report when no route names one. */
export function relevantReports(
  reports: readonly NormalizedUsageReport[],
  config: SmartRouterConfig,
): NormalizedUsageReport[] {
  const order: string[] = [];
  for (const route of config.routes) {
    for (const candidate of route.candidates) {
      if (!order.includes(candidate.provider)) order.push(candidate.provider);
    }
  }
  if (order.length === 0) return reports.filter((report) => report.status === "available");
  return order
    .map((provider) => reports.find((report) => report.sourceId === provider))
    .filter((report): report is NormalizedUsageReport => report !== undefined);
}

function ReportBlock({
  theme,
  compact,
  report,
  data,
  config,
  nowMs,
}: {
  theme: Theme;
  compact: boolean;
  report: NormalizedUsageReport;
  data: RouterPreviewOutput;
  config: SmartRouterConfig;
  nowMs: number;
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const label = providerLabel(data.providers, report.sourceId);
  const isolated =
    config.policy.excludeFreePlans &&
    isCodexFamily(report.sourceId, data.providerProfiles) &&
    isProtectedPaidCreditsReport(report);
  const codexFast =
    !isolated &&
    report.status === "available" &&
    isCodexFamily(report.sourceId, data.providerProfiles)
      ? report.sourceId === "codex" && data.codexFast
        ? data.codexFast
        : evaluateCodexFastDecision({
            policy: config.policy.codexFast,
            report,
            nowMs,
          })
      : null;
  const windows = report.windows.filter((quotaWindow) => windowUsedPct(quotaWindow) !== null);

  return (
    <View style={{ paddingHorizontal: compact ? 14 : 16, paddingVertical: 12, gap: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <ProviderIcon provider={report.sourceId} size={16} color={colors.foreground} />
        <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "600", flexShrink: 1 }}>
          {label}
        </Text>
        {report.accountLabel ? (
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption, flexShrink: 2 }}>
            {report.accountLabel}
          </Text>
        ) : null}
        {report.planLabel ? <Badge theme={theme} label={report.planLabel} /> : null}
        {report.status !== "available" ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, marginLeft: "auto" }}>
            {report.authStatus === "unauthenticated" ? "尚未登录" : "暂时读不到配额"}
          </Text>
        ) : null}
      </View>

      {report.status === "available" && windows.length === 0 ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5 }}>
          没有返回可用的额度窗口
        </Text>
      ) : null}

      {windows.map((quotaWindow) => {
        const used = windowUsedPct(quotaWindow);
        const isWeekly = /week|seven_day|周/i.test(`${quotaWindow.id} ${quotaWindow.label}`);
        const cutoff = isWeekly ? config.policy.weeklyCutoffPct : config.policy.sessionCutoffPct;
        const tone = usageTone(used, cutoff);
        const reset = formatResetIn(quotaWindow.resetsAt, nowMs);
        return (
          <View
            key={quotaWindow.id}
            accessible
            accessibilityLabel={`${quotaWindow.label} 已用 ${used === null ? "未知" : `${Math.round(used)}%`}${reset ? `，${reset}` : ""}`}
            style={{ gap: 5 }}
          >
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
              <Text numberOfLines={1} style={{ flex: 1, color: colors.foregroundMuted, fontSize: type.caption + 0.5 }}>
                {quotaWindow.label}
              </Text>
              {reset ? (
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>{reset}</Text>
              ) : null}
              <Text
                style={{
                  minWidth: 40,
                  textAlign: "right",
                  color: tone === "success" || tone === "muted" ? colors.foreground : toneColor(colors, tone),
                  fontSize: type.caption + 0.5,
                  fontWeight: "600",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {used === null ? "—" : `${Math.round(used)}%`}
              </Text>
            </View>
            <Meter theme={theme} pct={used} tone={tone} />
          </View>
        );
      })}

      {codexFast ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="Zap" size={12} color={codexFast.fastOn ? colors.accent : colors.foregroundMuted} />
          <Text style={{ flex: 1, color: colors.foregroundMuted, fontSize: type.caption + 0.5, lineHeight: 18 }}>
            {`Fast ${codexFast.fastOn ? "开启" : "暂停"} · ${codexFast.summary}`}
          </Text>
        </View>
      ) : null}

      {isolated ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="ShieldCheck" size={12} color={colors.statusWarning} />
          <Text style={{ flex: 1, color: colors.foregroundMuted, fontSize: type.caption + 0.5 }}>
            检测到 Free 计划或付费 credits，路由不会使用这个账户
          </Text>
        </View>
      ) : null}
    </View>
  );
}

export function QuotaRows({
  theme,
  compact,
  data,
  config,
  nowMs,
}: {
  theme: Theme;
  compact: boolean;
  data: RouterPreviewOutput;
  config: SmartRouterConfig;
  nowMs: number;
}) {
  return relevantReports(data.usage, config).map((report) => (
    <ReportBlock
      key={report.sourceId}
      theme={theme}
      compact={compact}
      report={report}
      data={data}
      config={config}
      nowMs={nowMs}
    />
  ));
}
