import {
  useAgent,
  useRpc,
  useWorkspaceLayout,
  type PluginButtonContentProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  formatAutoResumeCountdown,
  formatWallClock,
} from "../shared/auto-resume";
import {
  formatErrorRetryCategoryLabel,
  formatRetryCountdown,
} from "../shared/error-retry";
import {
  cancelAutoResumeRpc,
  cancelErrorRetryRpc,
  triggerErrorRetryNowRpc,
} from "../shared/rpc";
import {
  formatRecoveryBadgeLabel,
  useAgentRecovery,
  useWorkspaceRecoveries,
  type TrackedRecoveryEntry,
} from "./resume-store";

type PopoverColors = PluginButtonContentProps["theme"]["colors"];

function useCountdownClock(intervalMs: number): number {
  const [nowMs, setNowMs] = useState(Date.now);
  useEffect(() => {
    if (!intervalMs) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return nowMs;
}

function CancelRecoveryAction({
  entry,
  replacementAgentId,
  colors,
  close,
}: {
  entry: TrackedRecoveryEntry;
  replacementAgentId?: string;
  colors: PopoverColors;
  close: () => void;
}) {
  const cancelQuota = useRpc(cancelAutoResumeRpc);
  const cancelErrorRetry = useRpc(cancelErrorRetryRpc);
  const toast = useToast();
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);

  const isErrorRetry = entry.kind === "error-retry";
  const inProgress = isErrorRetry
    ? entry.state.status === "retrying"
    : entry.state.status === "resuming";
  const label = replacementAgentId
    ? "已在此接续"
    : isErrorRetry
      ? inProgress
        ? "取消后续重试"
        : "取消自动重试"
      : inProgress
        ? "取消后续重试"
        : "取消自动续跑";

  async function handlePress() {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    try {
      const payload = {
        agentId: entry.agentId,
        jobId: entry.state.jobId,
        ...(replacementAgentId ? { replacementAgentId } : {}),
      };
      const result = isErrorRetry
        ? await cancelErrorRetry(payload)
        : await cancelQuota(payload);
      if (result.canceled) {
        toast.show(isErrorRetry ? "已取消这次自动重试" : inProgress ? "已取消后续重试" : "已取消这次自动续跑", {
          variant: "success",
        });
      } else {
        toast.show(isErrorRetry ? "这次自动重试已结束" : "这次续跑任务已结束", { variant: "info" });
      }
      close();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      toast.error(`操作失败，请重试。\n${message}`);
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${label} · ${entry.title}`}
      accessibilityState={{ disabled: pending, busy: pending }}
      disabled={pending}
      onPress={() => void handlePress()}
      style={({ pressed }) => ({
        justifyContent: "center",
        alignItems: "center",
        minHeight: 42,
        paddingHorizontal: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: pressed ? colors.surface2 : colors.surface1,
        opacity: pending ? 0.6 : 1,
      })}
    >
      <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
        {pending ? "正在处理…" : label}
      </Text>
    </Pressable>
  );
}

function TriggerRetryNowAction({
  entry,
  colors,
  close,
}: {
  entry: Extract<TrackedRecoveryEntry, { kind: "error-retry" }>;
  colors: PopoverColors;
  close: () => void;
}) {
  const triggerNow = useRpc(triggerErrorRetryNowRpc);
  const toast = useToast();
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);

  async function handlePress() {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    try {
      const result = await triggerNow({
        agentId: entry.agentId,
        jobId: entry.state.jobId,
      });
      if (result.triggered) {
        toast.show(`已立即发起自动重试：${entry.title}`, { variant: "success" });
      } else {
        toast.show("当前状态已变化，请刷新查看", { variant: "info" });
      }
      close();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      toast.error(`立即重试失败。\n${message}`);
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`立即重试 · ${entry.title}`}
      accessibilityState={{ disabled: pending, busy: pending }}
      disabled={pending}
      onPress={() => void handlePress()}
      style={({ pressed }) => ({
        justifyContent: "center",
        alignItems: "center",
        flexDirection: "row",
        gap: 6,
        minHeight: 42,
        paddingHorizontal: 12,
        borderRadius: 8,
        backgroundColor: colors.accent,
        opacity: pending ? 0.6 : pressed ? 0.85 : 1,
      })}
    >
      <Icon name="RotateCw" size={13} color={colors.accentForeground} />
      <Text style={{ color: colors.accentForeground, fontSize: 13, fontWeight: "600" }}>
        {pending ? "正在触发…" : "立即重试"}
      </Text>
    </Pressable>
  );
}

function EndedTask({ colors }: { colors: PopoverColors }) {
  return (
    <View style={{ padding: 14, backgroundColor: colors.surface0 }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
        这次恢复任务已结束
      </Text>
    </View>
  );
}

export function WorkspaceResumePopover(props: PluginButtonContentProps) {
  const entries = useWorkspaceRecoveries(props.workspaceId);
  if (!entries.length) return <EndedTask colors={props.theme.colors} />;
  return <WorkspaceRecoveryTasks {...props} entries={entries} />;
}

function WorkspaceRecoveryTasks(
  props: PluginButtonContentProps & { entries: TrackedRecoveryEntry[] },
) {
  const { colors } = props.theme;
  const [offered] = useState(
    () => new Map(props.entries.map((entry) => [entry.agentId, `${entry.kind}:${entry.state.jobId}`])),
  );
  const entries = props.entries.filter(
    (entry) => offered.get(entry.agentId) === `${entry.kind}:${entry.state.jobId}`,
  );
  const tickMs = entries.some((e) => e.kind === "error-retry" && e.state.status === "waiting")
    ? 1_000
    : entries.some((e) => e.kind === "quota" && e.state.mode === "wait")
      ? 30_000
      : 0;
  const nowMs = useCountdownClock(tickMs);

  const focusedId = useWorkspaceLayout(props.workspaceId, (layout) => {
    const tab = layout.tabs.find((candidate) => candidate.id === layout.focusedTabId);
    return tab?.panelId === "paseo/agent" && typeof tab.params.agentId === "string"
      ? tab.params.agentId
      : "";
  });
  const agent = useAgent(focusedId);
  const parentWorkspace = useAgent(agent?.parentAgentId ?? "", (parent) => parent.workspaceId);
  const successor =
    agent?.workspaceId === props.workspaceId &&
    !agent.background &&
    agent.status !== "closed" &&
    parentWorkspace !== props.workspaceId
      ? agent
      : null;

  if (!entries.length) return <EndedTask colors={colors} />;

  return (
    <View
      style={{
        flex: 1,
        minHeight: 0,
        width: props.layout.compact ? "100%" : 328,
        maxWidth: "100%",
        backgroundColor: colors.surface0,
      }}
    >
      <ScrollView
        style={{ flex: 1, minHeight: 0 }}
        contentContainerStyle={{ padding: 14, gap: 12 }}
      >
        {successor && entries.some((entry) => entry.agentId !== successor.id) ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
            当前会话 · {successor.title || successor.id}
          </Text>
        ) : null}
        {entries.map((entry) => {
          const duplicateTitle = entries.some(
            (other) => other.title === entry.title && other.agentId !== entry.agentId,
          );
          return (
            <View key={`${entry.kind}:${entry.agentId}`} style={{ gap: 6 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                {entry.title}
              </Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                {formatRecoveryBadgeLabel(entry, nowMs)} · {entry.state.model || entry.state.provider}
                {duplicateTitle ? ` · ${entry.agentId.slice(0, 8)}` : ""}
              </Text>
              <CancelRecoveryAction
                entry={entry}
                replacementAgentId={successor && successor.id !== entry.agentId ? successor.id : undefined}
                colors={colors}
                close={props.close}
              />
            </View>
          );
        })}
      </ScrollView>
    </View>
  );
}

function quotaStatusHeadline(mode: "wait" | "delegated", status: string): string {
  if (mode === "delegated") return "配额重置超过 5 小时 · 已交归属 Bot 处理";
  if (status === "resuming") return "正在自动续跑";
  if (status === "verifying") return "正在核验实时配额余量";
  return "配额受限 · 等待重置后自动续跑";
}

export function SessionResumePillPopover(props: PluginButtonContentProps) {
  const agentId = props.context === "agent" ? props.agentId : "";
  const entry = useAgentRecovery(agentId);
  if (!entry) return <EndedTask colors={props.theme.colors} />;
  return <SessionRecoveryDetails {...props} entry={entry} />;
}

function SessionRecoveryDetails(
  props: PluginButtonContentProps & { entry: TrackedRecoveryEntry },
) {
  const { entry } = props;
  const colors = props.theme.colors;
  const [openedKey] = useState(`${entry.kind}:${entry.state.jobId}`);
  const tickMs =
    entry.kind === "error-retry" && entry.state.status === "waiting"
      ? 1_000
      : entry.kind === "quota" && entry.state.mode === "wait"
        ? 30_000
        : 0;
  const nowMs = useCountdownClock(tickMs);

  if (`${entry.kind}:${entry.state.jobId}` !== openedKey) {
    return <EndedTask colors={colors} />;
  }

  if (entry.kind === "error-retry") {
    const { state } = entry;
    const accentColor = state.attempts >= 1 ? colors.statusWarning : colors.accent;
    const dueMs = Date.parse(state.dueAt);
    const hasDue = Number.isFinite(dueMs);
    const headline =
      state.status === "retrying"
        ? `正在执行第 ${Math.max(1, state.attempts)}/${state.maxAttempts} 次自动重试`
        : "异常中断 · 退避后自动重连续跑";

    return (
      <View
        style={{
          flex: 1,
          minHeight: 0,
          width: props.layout.compact ? "100%" : 336,
          maxWidth: "100%",
          backgroundColor: colors.surface0,
        }}
      >
        <ScrollView
          style={{ flex: 1, minHeight: 0 }}
          contentContainerStyle={{ padding: 14, gap: 10 }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="RotateCw" size={14} color={accentColor} />
            <Text style={{ color: accentColor, fontSize: 13, fontWeight: "700", flex: 1 }}>
              {headline}
            </Text>
          </View>
          <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
            {entry.title}
          </Text>

          <View
            style={{
              padding: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              gap: 6,
            }}
          >
            <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>错误类型</Text>
              <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>
                {formatErrorRetryCategoryLabel(state.category)}
              </Text>
            </View>
            {state.status === "waiting" && hasDue ? (
              <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>下次重试</Text>
                <Text
                  style={{
                    color: colors.foreground,
                    fontSize: 12,
                    fontWeight: "600",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {formatRetryCountdown(dueMs, nowMs)}（{formatWallClock(dueMs)}）
                </Text>
              </View>
            ) : null}
            <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>重试进度</Text>
              <Text style={{ color: colors.foreground, fontSize: 12 }}>
                第 {Math.min(state.attempts + (state.status === "waiting" ? 1 : 0), state.maxAttempts)} / {state.maxAttempts} 次
              </Text>
            </View>
            {state.statusNote ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
                {state.statusNote}
              </Text>
            ) : null}
          </View>

          <Text
            numberOfLines={3}
            style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 16 }}
          >
            {state.reasonMessage}
          </Text>

          <View style={{ gap: 8 }}>
            {state.status === "waiting" ? (
              <TriggerRetryNowAction entry={entry} colors={colors} close={props.close} />
            ) : null}
            <CancelRecoveryAction entry={entry} colors={colors} close={props.close} />
          </View>
        </ScrollView>
      </View>
    );
  }

  const { state } = entry;
  const isDelegated = state.mode === "delegated";
  const accentColor = isDelegated ? colors.accent : colors.statusWarning;
  const dueMs = Date.parse(state.dueAt);
  const hasDue = Number.isFinite(dueMs);

  return (
    <View
      style={{
        flex: 1,
        minHeight: 0,
        width: props.layout.compact ? "100%" : 328,
        maxWidth: "100%",
        backgroundColor: colors.surface0,
      }}
    >
      <ScrollView
        style={{ flex: 1, minHeight: 0 }}
        contentContainerStyle={{ padding: 14, gap: 10 }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name={isDelegated ? "Shuffle" : "Clock"} size={14} color={accentColor} />
          <Text style={{ color: accentColor, fontSize: 13, fontWeight: "700", flex: 1 }}>
            {quotaStatusHeadline(state.mode, state.status)}
          </Text>
        </View>
        <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
          {entry.title}
        </Text>

        <View
          style={{
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            gap: 6,
          }}
        >
          {isDelegated ? (
            <>
              <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>处理 Bot</Text>
                <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>
                  {state.delegatedBot ?? "归属 Bot"}
                </Text>
              </View>
              {state.windowLabel ? (
                <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>限额窗口</Text>
                  <Text
                    numberOfLines={1}
                    style={{ color: colors.foreground, fontSize: 12, flexShrink: 1 }}
                  >
                    {state.windowLabel}
                  </Text>
                </View>
              ) : null}
            </>
          ) : (
            <>
              {hasDue ? (
                <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>预计续跑</Text>
                  <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>
                    {formatWallClock(dueMs)}（{formatAutoResumeCountdown(dueMs, nowMs)}）
                  </Text>
                </View>
              ) : null}
              {state.windowLabel ? (
                <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>限额窗口</Text>
                  <Text
                    numberOfLines={1}
                    style={{ color: colors.foreground, fontSize: 12, flexShrink: 1 }}
                  >
                    {state.windowLabel}
                  </Text>
                </View>
              ) : null}
              <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>续跑进度</Text>
                <Text style={{ color: colors.foreground, fontSize: 12 }}>
                  第 {Math.min(state.attempts + 1, state.maxAttempts)} / {state.maxAttempts} 次
                </Text>
              </View>
            </>
          )}

          {state.statusNote ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
              {state.statusNote}
            </Text>
          ) : null}
        </View>

        <Text
          numberOfLines={3}
          style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 16 }}
        >
          {state.reasonMessage}
        </Text>

        <CancelRecoveryAction entry={entry} colors={colors} close={props.close} />
      </ScrollView>
    </View>
  );
}
