import type { PluginTheme } from "@getpaseo/plugin";
import {
  Icon,
  ProviderIcon,
  ScrollView,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  ERROR_RETRY_WARN_DISK_BYTES,
  formatDiskBytes,
  formatErrorRetryCategoryLabel,
  formatWallClock,
  type ErrorRetrySummary,
} from "../shared/recovery-contract";
import type { ErrorInboxItem } from "../shared/types";
import { flushDraft, upsertLocalDraft, useItemDraft } from "./draft-store";
import {
  acknowledgeErrorItem,
  clearOptimisticAnswered,
  handoffErroredAgentToBotAction,
  markInboxItemAnswered,
  retryErroredAgent,
} from "./inbox-data";
import { typeScale } from "./theme";

function formatAge(ts: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

function summaryBadgeText(summary: ErrorRetrySummary | undefined): string | null {
  if (!summary) return null;
  if (summary.disposition === "exhausted") {
    return `已重试 ${summary.attempts}/${summary.maxAttempts}`;
  }
  if (summary.disposition === "low_disk") {
    return typeof summary.diskFreeBytes === "number"
      ? `磁盘仅剩 ${formatDiskBytes(summary.diskFreeBytes)}`
      : "磁盘空间不足";
  }
  if (summary.disposition === "side_effect_blocked") {
    return "含未落盘高风险操作";
  }
  if (summary.disposition === "non_retryable") {
    return "未自动重试";
  }
  return null;
}

function diagnosticHeadline(summary: ErrorRetrySummary): {
  title: string;
  detail?: string;
  tone: "danger" | "warning";
} {
  if (summary.disposition === "exhausted") {
    return {
      title: `已自动重试 ${summary.attempts}/${summary.maxAttempts} 次仍失败`,
      detail: `错误分类：${formatErrorRetryCategoryLabel(summary.category)}`,
      tone: "danger",
    };
  }
  if (summary.disposition === "low_disk") {
    const free =
      typeof summary.diskFreeBytes === "number"
        ? `当前剩余 ${formatDiskBytes(summary.diskFreeBytes)}`
        : "磁盘剩余空间极低";
    return {
      title: "宿主机磁盘空间不足，已跳过自动重试",
      detail: `${free}，疑似触发 ENOSPC 导致 CLI 退出，建议先清理磁盘后再重试`,
      tone: "warning",
    };
  }
  if (summary.disposition === "side_effect_blocked") {
    return {
      title: "崩溃时存在未落盘高风险操作，已暂停自动重试",
      detail: summary.blockedTool
        ? `涉及工具：${summary.blockedTool}（请先确认外部状态再决定是否继续）`
        : "请先确认外部操作是否已生效再决定是否继续",
      tone: "warning",
    };
  }
  return {
    title: "属于不可自动重试错误，已直接提醒",
    detail: `错误分类：${formatErrorRetryCategoryLabel(summary.category)}`,
    tone: "warning",
  };
}

export interface ErrorCardProps {
  item: ErrorInboxItem;
  theme: PluginTheme;
  compact: boolean;
  hasNext: boolean;
  onOpenAgent: (item: ErrorInboxItem) => void;
  onHandled: (item: ErrorInboxItem) => void;
  onBusyChange: (busy: boolean) => void;
  onSkip: (item: ErrorInboxItem) => void;
}

export function ErrorCard({
  item,
  theme,
  compact,
  hasNext,
  onOpenAgent,
  onHandled,
  onBusyChange,
  onSkip,
}: ErrorCardProps) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const toast = useToast();
  const stored = useItemDraft(item.fingerprint, "error");
  const followUp = stored?.followUp ?? "";
  const [busy, setBusy] = useState<"retry" | "ack" | "handoff" | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const busyRef = useRef(false);

  const setFollowUp = (text: string) => {
    setErrorText(null);
    upsertLocalDraft({
      fingerprint: item.fingerprint,
      serverId: item.serverId,
      agentId: item.agentId,
      workspaceId: item.workspaceId,
      payload: { kind: "error", followUp: text },
      immediate: false,
    });
  };

  useEffect(() => {
    setBusy(null);
    setHistoryOpen(false);
    setErrorText(null);
    busyRef.current = false;
    const fp = item.fingerprint;
    return () => {
      flushDraft(fp);
    };
  }, [item.fingerprint]);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const handleRetry = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    onBusyChange(true);
    setBusy("retry");
    setErrorText(null);
    try {
      const result = await retryErroredAgent(item, followUp);
      markInboxItemAnswered(item.fingerprint);
      toast.show(
        result.status === "stale"
          ? result.message ?? "这条错误已处理"
          : `已让 ${item.agentTitle} 继续执行`,
        { variant: result.status === "stale" ? "info" : "success" },
      );
      onHandled(item);
    } catch (error) {
      clearOptimisticAnswered(item.fingerprint);
      const message = error instanceof Error ? error.message : "发送重试失败";
      setErrorText(message);
      toast.error(message);
    } finally {
      busyRef.current = false;
      setBusy(null);
      onBusyChange(false);
    }
  };

  const handleHandoff = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    onBusyChange(true);
    setBusy("handoff");
    setErrorText(null);
    try {
      const result = await handoffErroredAgentToBotAction(item, followUp);
      markInboxItemAnswered(item.fingerprint);
      if (result.status === "stale") {
        toast.show(result.message, { variant: "info" });
      } else {
        toast.show(`已交由 ${result.botName} 评估切模接管`, { variant: "success" });
      }
      onHandled(item);
    } catch (error) {
      clearOptimisticAnswered(item.fingerprint);
      const message = error instanceof Error ? error.message : "交办 Bot 切模失败";
      setErrorText(message);
      toast.error(message);
    } finally {
      busyRef.current = false;
      setBusy(null);
      onBusyChange(false);
    }
  };

  const handleAck = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    onBusyChange(true);
    setBusy("ack");
    setErrorText(null);
    try {
      const result = await acknowledgeErrorItem(item);
      markInboxItemAnswered(item.fingerprint);
      toast.show(
        result.status === "stale"
          ? result.message ?? "这条错误已处理"
          : `已标记处理：${item.agentTitle}`,
        { variant: result.status === "stale" ? "info" : "default" },
      );
      onHandled(item);
    } catch (error) {
      clearOptimisticAnswered(item.fingerprint);
      const message = error instanceof Error ? error.message : "操作失败";
      setErrorText(message);
      toast.error(message);
    } finally {
      busyRef.current = false;
      setBusy(null);
      onBusyChange(false);
    }
  };

  const padH = compact ? 14 : 24;
  const summary = item.retrySummary;
  const chipText = summaryBadgeText(summary);
  const diag = summary ? diagnosticHeadline(summary) : null;
  const hasDiskWarn =
    summary &&
    summary.disposition !== "low_disk" &&
    typeof summary.diskFreeBytes === "number" &&
    summary.diskFreeBytes < ERROR_RETRY_WARN_DISK_BYTES;

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      <View
        style={{
          paddingHorizontal: padH,
          paddingVertical: compact ? 12 : 16,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
          gap: 8,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
          }}
        >
          <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
            <ProviderIcon provider={item.provider} size={17} />
            <Text
              numberOfLines={1}
              style={{
                flexShrink: 1,
                color: colors.foreground,
                fontSize: compact ? type.lg : type.lg + 1,
                fontWeight: "600",
              }}
            >
              {item.agentTitle}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            onPress={() => onOpenAgent(item)}
            style={({ pressed }) => ({
              minHeight: 34,
              paddingHorizontal: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: pressed ? colors.surface2 : colors.surface1,
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
            })}
          >
            <Icon name="ExternalLink" size={13} color={colors.foregroundMuted} />
            <Text style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "500" }}>
              打开对话
            </Text>
          </Pressable>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
          <View
            style={{
              paddingHorizontal: 7,
              paddingVertical: 2,
              borderRadius: 5,
              backgroundColor: colors.surface2,
              borderWidth: 1,
              borderColor: colors.statusDanger,
            }}
          >
            <Text style={{ color: colors.statusDanger, fontSize: type.badge, fontWeight: "700" }}>
              执行出错
            </Text>
          </View>
          {chipText ? (
            <View
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 5,
                backgroundColor: colors.surface2,
                borderWidth: 1,
                borderColor:
                  summary?.disposition === "exhausted"
                    ? colors.statusDanger
                    : colors.statusWarning,
              }}
            >
              <Text
                style={{
                  color:
                    summary?.disposition === "exhausted"
                      ? colors.statusDanger
                      : colors.statusWarning,
                  fontSize: type.badge,
                  fontWeight: "600",
                }}
              >
                {chipText}
              </Text>
            </View>
          ) : null}
          <View
            style={{
              paddingHorizontal: 7,
              paddingVertical: 2,
              borderRadius: 5,
              backgroundColor: colors.surface2,
            }}
          >
            <Text style={{ color: colors.foreground, fontSize: type.badge, fontWeight: "600" }}>
              {item.projectLabel}
            </Text>
          </View>
          <Text style={{ color: colors.foregroundMuted, fontSize: type.caption}}>
            {item.hostLabel}
            {item.askedAt > 0 ? ` · ${formatAge(item.askedAt, nowMs)}` : ""}
          </Text>
        </View>
      </View>

      <ScrollView
        style={{ flex: 1, minHeight: 0 }}
        contentContainerStyle={{
          paddingHorizontal: padH,
          paddingVertical: compact ? 14 : 20,
          gap: 14,
          maxWidth: 780,
          width: "100%",
          alignSelf: "center",
        }}
      >
        <View
          style={{
            borderRadius: 12,
            borderWidth: 1,
            borderColor: colors.statusDanger,
            backgroundColor: colors.surface1,
            padding: 16,
            gap: 12,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
            <Icon
              name={diag?.tone === "warning" ? "ShieldAlert" : "AlertTriangle"}
              size={18}
              color={diag?.tone === "warning" ? colors.statusWarning : colors.statusDanger}
            />
            <View style={{ flex: 1, gap: 3 }}>
              <Text
                style={{
                  color: diag?.tone === "warning" ? colors.statusWarning : colors.statusDanger,
                  fontSize: type.content,
                  fontWeight: "600",
                }}
              >
                {diag ? diag.title : "回合执行异常中断"}
              </Text>
              {diag?.detail ? (
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, lineHeight: type.lineHeight(type.caption, 1.45)}}>
                  {diag.detail}
                </Text>
              ) : null}
            </View>
          </View>

          <Text
            selectable
            style={{
              color: colors.foreground,
              fontSize: type.content,
              lineHeight: type.lineHeight(type.content, 1.45),
            }}
          >
            {item.errorMessage}
          </Text>

          {hasDiskWarn && typeof summary?.diskFreeBytes === "number" ? (
            <View
              style={{
                paddingHorizontal: 10,
                paddingVertical: 8,
                borderRadius: 8,
                backgroundColor: colors.surface2,
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
              }}
            >
              <Icon name="HardDrive" size={14} color={colors.statusWarning} />
              <Text style={{ color: colors.statusWarning, fontSize: type.caption, flex: 1 }}>
                主机剩余空间偏低（仅剩 {formatDiskBytes(summary.diskFreeBytes)}），可能影响后续稳定运行
              </Text>
            </View>
          ) : null}

          {summary && summary.history.length > 0 ? (
            <View
              style={{
                borderTopWidth: 1,
                borderTopColor: colors.border,
                paddingTop: 10,
                gap: 8,
              }}
            >
              <Pressable
                accessibilityRole="button"
                onPress={() => setHistoryOpen((prev) => !prev)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingVertical: 2,
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, fontWeight: "600" }}>
                  自动重试记录（{summary.history.length} 条）
                </Text>
                <Icon
                  name={historyOpen ? "ChevronUp" : "ChevronDown"}
                  size={14}
                  color={colors.foregroundMuted}
                />
              </Pressable>
              {historyOpen ? (
                <View style={{ gap: 6 }}>
                  {summary.history.map((entry, idx) => {
                    const tsMs = Date.parse(entry.at);
                    const clock = Number.isFinite(tsMs) ? formatWallClock(tsMs) : "";
                    const label = entry.attempt === 0 ? "首次失败" : `第 ${entry.attempt} 次重试`;
                    return (
                      <View
                        key={`${entry.attempt}-${idx}`}
                        style={{
                          paddingHorizontal: 10,
                          paddingVertical: 7,
                          borderRadius: 8,
                          backgroundColor: colors.surface0,
                          borderWidth: 1,
                          borderColor: colors.border,
                          gap: 3,
                        }}
                      >
                        <Text
                          style={{
                            color: colors.foregroundMuted,
                            fontSize: type.caption,
                            fontWeight: "600",
                            fontVariant: ["tabular-nums"],
                          }}
                        >
                          {label}
                          {clock ? ` · ${clock}` : ""}
                        </Text>
                        <Text
                          selectable
                          style={{ color: colors.foreground, fontSize: type.caption, lineHeight: type.lineHeight(type.caption, 1.45)}}
                        >
                          {entry.error}
                        </Text>
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </View>
          ) : null}
        </View>

        <TextInput
          value={followUp}
          onChangeText={setFollowUp}
          placeholder="可选：补充排查指示（点击「重试继续」或「交 Bot 切模」时一并带上）…"
          placeholderTextColor={colors.foregroundMuted}
          multiline
          editable={busy === null}
          style={{
            minHeight: 46,
            maxHeight: 140,
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            color: colors.foreground,
            fontSize: type.content,
            lineHeight: type.lineHeight(type.content, 1.45),
          }}
        />

        {errorText ? (
          <Text style={{ color: colors.statusDanger, fontSize: type.sm}}>{errorText}</Text>
        ) : null}
      </ScrollView>

      <View
        style={{
          paddingHorizontal: padH,
          paddingVertical: 12,
          borderTopWidth: 1,
          borderTopColor: colors.border,
          backgroundColor: colors.surface1,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {hasNext ? (
            <Pressable
              accessibilityRole="button"
              disabled={busy !== null}
              onPress={() => onSkip(item)}
              style={({ pressed }) => ({
                minHeight: 40,
                paddingHorizontal: 12,
                borderRadius: 9,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: pressed ? colors.surface2 : colors.surface0,
                alignItems: "center",
                justifyContent: "center",
              })}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: type.sm, fontWeight: "500" }}>
                跳过
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            disabled={busy !== null}
            onPress={() => void handleAck()}
            style={({ pressed }) => ({
              minHeight: 40,
              paddingHorizontal: 14,
              borderRadius: 9,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: pressed ? colors.surface2 : colors.surface0,
              alignItems: "center",
              justifyContent: "center",
              opacity: busy !== null ? 0.5 : 1,
            })}
          >
            <Text style={{ color: colors.foreground, fontSize: type.base, fontWeight: "500" }}>
              {busy === "ack" ? "处理中…" : "知道了"}
            </Text>
          </Pressable>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {!item.isBot ? (
            <Pressable
              accessibilityRole="button"
              disabled={busy !== null}
              onPress={() => void handleHandoff()}
              style={({ pressed }) => ({
                minHeight: 40,
                paddingHorizontal: compact ? 12 : 14,
                borderRadius: 9,
                borderWidth: 1,
                borderColor: colors.accent,
                backgroundColor: pressed ? colors.surface2 : colors.surface0,
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                opacity: busy !== null ? 0.5 : 1,
              })}
            >
              <Icon name="Shuffle" size={14} color={colors.accent} />
              <Text style={{ color: colors.accent, fontSize: type.sm, fontWeight: "600" }}>
                {busy === "handoff" ? "交办中…" : "交 Bot 切模"}
              </Text>
            </Pressable>
          ) : null}

          <Pressable
            accessibilityRole="button"
            disabled={busy !== null}
            onPress={() => void handleRetry()}
            style={({ pressed }) => ({
              minHeight: 40,
              paddingHorizontal: compact ? 14 : 18,
              borderRadius: 9,
              backgroundColor: colors.accent,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              opacity: busy !== null ? 0.5 : pressed ? 0.85 : 1,
            })}
          >
            <Icon name="RotateCw" size={14} color={colors.accentForeground} />
            <Text style={{ color: colors.accentForeground, fontSize: type.base, fontWeight: "600" }}>
              {busy === "retry" ? "发送中…" : "重试继续"}
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}
