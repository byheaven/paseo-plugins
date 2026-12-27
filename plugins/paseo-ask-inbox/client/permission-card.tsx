import type { PluginTheme } from "@getpaseo/plugin";
import {
  Icon,
  ScrollView,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { DecisionFeedbackValue } from "../shared/decision-feedback";
import type { PermissionInboxItem } from "../shared/types";
import { DecisionFeedbackButton } from "./decision-feedback-button";
import { useHostDecisionFeedbackSupported } from "./decision-feedback-store";
import { EngineIcon } from "./engine-icon";
import { flushDraft, upsertLocalDraft, useItemDraft } from "./draft-store";
import {
  clearOptimisticAnswered,
  markInboxItemAnswered,
  respondPermissionApproval,
} from "./inbox-data";
import { typeScale } from "./theme";

function formatWaitAge(askedAt: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - askedAt) / 1000));
  if (diffSec < 60) return "刚刚";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

export interface PermissionCardProps {
  item: PermissionInboxItem;
  theme: PluginTheme;
  compact: boolean;
  hasNext: boolean;
  offline?: boolean;
  onOpenAgent: (item: PermissionInboxItem) => void;
  onHandled: (item: PermissionInboxItem) => void;
  onBusyChange: (busy: boolean) => void;
  onSkip: (item: PermissionInboxItem) => void;
}

export function PermissionCard({
  item,
  theme,
  compact,
  hasNext,
  offline = false,
  onOpenAgent,
  onHandled,
  onBusyChange,
  onSkip,
}: PermissionCardProps) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const toast = useToast();
  const stored = useItemDraft(item.fingerprint, "permission");
  const denyReason = stored?.denyReason ?? "";
  const decisionFeedback = stored?.decisionFeedback;
  const feedbackSupported = useHostDecisionFeedbackSupported(item.serverId);
  const [busy, setBusy] = useState<"allow" | "deny" | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const busyRef = useRef(false);

  const setDenyReason = (text: string) => {
    setErrorText(null);
    upsertLocalDraft({
      fingerprint: item.fingerprint,
      serverId: item.serverId,
      agentId: item.agentId,
      workspaceId: item.workspaceId,
      payload: {
        kind: "permission",
        denyReason: text,
        ...(decisionFeedback ? { decisionFeedback } : {}),
      },
      immediate: false,
    });
  };

  const toggleDecisionFeedback = () => {
    if (busyRef.current || offline) return;
    setErrorText(null);
    const nextFeedback: DecisionFeedbackValue | undefined =
      decisionFeedback === "skip_next_time" ? undefined : "skip_next_time";
    upsertLocalDraft({
      fingerprint: item.fingerprint,
      serverId: item.serverId,
      agentId: item.agentId,
      workspaceId: item.workspaceId,
      payload: {
        kind: "permission",
        denyReason,
        ...(nextFeedback ? { decisionFeedback: nextFeedback } : {}),
      },
      immediate: true,
    });
  };

  useEffect(() => {
    setBusy(null);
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

  const handleDecision = async (behavior: "allow" | "deny") => {
    if (busyRef.current) return;
    busyRef.current = true;
    onBusyChange(true);
    setBusy(behavior);
    setErrorText(null);
    try {
      const result = await respondPermissionApproval(
        item,
        behavior,
        denyReason,
        decisionFeedback,
      );
      markInboxItemAnswered(item.fingerprint);
      toast.show(
        result.status === "stale"
          ? result.message ?? "该审批已处理"
          : result.feedbackSaved === false
            ? `${behavior === "allow" ? "已允许" : "已拒绝"} ${item.agentTitle}（标注暂未保存）`
            : behavior === "allow"
              ? `已允许 ${item.agentTitle} 执行`
              : `已拒绝 ${item.agentTitle} 的请求`,
        { variant: result.status === "stale" || result.feedbackSaved === false ? "info" : "success" },
      );
      onHandled(item);
    } catch (error) {
      clearOptimisticAnswered(item.fingerprint);
      const message = error instanceof Error ? error.message : "提交审批失败";
      setErrorText(message);
      toast.error(message);
    } finally {
      busyRef.current = false;
      setBusy(null);
      onBusyChange(false);
    }
  };

  const padH = compact ? 14 : 24;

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
            <EngineIcon
              provider={item.provider}
              hostId={item.serverId}
              size={17}
              color={colors.foregroundMuted}
            />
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
              borderColor: colors.statusWarning,
            }}
          >
            <Text style={{ color: colors.statusWarning, fontSize: type.badge, fontWeight: "700" }}>
              待审批 · {item.requestKind}
            </Text>
          </View>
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
          <Text style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
            {item.hostLabel} · {formatWaitAge(item.askedAt, nowMs)}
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
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            padding: 16,
            gap: 10,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Icon name="ShieldAlert" size={18} color={colors.statusWarning} />
            <Text
              style={{
                flex: 1,
                color: colors.foreground,
                fontSize: type.lg,
                lineHeight: type.lineHeight(type.lg, 1.48),
                fontWeight: "600",
              }}
            >
              {item.requestTitle}
            </Text>
          </View>

          {item.description ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: type.content, lineHeight: type.lineHeight(type.content) }}>
              {item.description}
            </Text>
          ) : null}

          {item.inputPreview ? (
            <View
              style={{
                borderRadius: 9,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface0,
                padding: 12,
              }}
            >
              <Text
                selectable
                style={{
                  color: colors.foreground,
                  fontSize: type.code,
                  lineHeight: type.lineHeight(type.code, 1.5),
                  fontFamily: "monospace",
                }}
              >
                {item.inputPreview}
              </Text>
            </View>
          ) : null}
        </View>

        <TextInput
          value={denyReason}
          onChangeText={setDenyReason}
          placeholder="如拒绝，可填写原因告诉 agent 如何调整（可选）…"
          placeholderTextColor={colors.foregroundMuted}
          multiline
          editable={busy === null}
          style={{
            minHeight: 44,
            maxHeight: 120,
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            color: colors.foreground,
            fontSize: type.content,
            lineHeight: type.lineHeight(type.content),
          }}
        />

        {errorText ? (
          <Text style={{ color: colors.statusDanger, fontSize: type.sm }}>{errorText}</Text>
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
          gap: 10,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {feedbackSupported ? (
            <DecisionFeedbackButton
              active={decisionFeedback === "skip_next_time"}
              disabled={offline || busy !== null}
              compact={compact}
              size="md"
              theme={theme}
              testID="permission-card-decision-feedback-toggle"
              onPress={toggleDecisionFeedback}
            />
          ) : null}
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
            disabled={offline || busy !== null}
            onPress={() => void handleDecision("deny")}
            style={({ pressed }) => ({
              minHeight: 40,
              paddingHorizontal: 14,
              borderRadius: 9,
              borderWidth: 1,
              borderColor: colors.statusDanger,
              backgroundColor: pressed ? colors.surface2 : colors.surface0,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              opacity: offline || busy !== null ? 0.4 : 1,
            })}
          >
            <Icon name="X" size={14} color={colors.statusDanger} />
            <Text style={{ color: colors.statusDanger, fontSize: type.base, fontWeight: "600" }}>
              {busy === "deny" ? "拒绝中…" : "拒绝"}
            </Text>
          </Pressable>
        </View>

        <Pressable
          accessibilityRole="button"
          disabled={offline || busy !== null}
          onPress={() => void handleDecision("allow")}
          style={({ pressed }) => ({
            minHeight: 40,
            paddingHorizontal: 18,
            borderRadius: 9,
            backgroundColor: colors.accent,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            opacity: offline || busy !== null ? 0.4 : pressed ? 0.85 : 1,
          })}
        >
          <Icon name="Check" size={15} color={colors.accentForeground} />
          <Text style={{ color: colors.accentForeground, fontSize: type.base, fontWeight: "600" }}>
            {busy === "allow" ? "允许中…" : "允许执行"}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
