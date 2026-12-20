import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { findInboxItem, type InboxNotice } from "../shared/inbox-navigation";
import { getHostSnapshotPosition, HOST_SYNC_SOFT_TIMEOUT_MS } from "./cross-host-store";
import { noticeSnapshotUpdate, refreshNoticeHost, type CrossHostInboxState } from "./inbox-data";
import { typeScale } from "./theme";

type NoticeState = "checking" | "offline" | "failed" | "missing" | "incomplete";

export function useNotificationFocus(notice: InboxNotice | null, inbox: CrossHostInboxState) {
  const [attempt, setAttempt] = useState(0);
  const host = notice && inbox.hostStates.get(notice.serverId);
  const status = host?.status;
  const [check, setCheck] = useState<{
    attempt: number;
    status: typeof status;
    phase: "checking" | "verified" | "failed";
    start: ReturnType<typeof getHostSnapshotPosition>;
  }>();
  const complete = Boolean(notice?.agentId && notice.serverId && notice.fingerprint);

  useEffect(() => {
    if (!notice || !complete) return;
    if (status === "offline" || status === "error") {
      setCheck(undefined);
      return;
    }
    const { serverId } = notice;
    const read = { attempt, status, start: getHostSnapshotPosition(serverId) };
    let active = true;
    setCheck({ ...read, phase: "checking" });
    const timer = setTimeout(() => setCheck({ ...read, phase: "failed" }), HOST_SYNC_SOFT_TIMEOUT_MS);
    if (host?.status === "online") {
      void refreshNoticeHost({ serverId, label: host.label, status: host.status })
        .catch(() => false)
        .then((verified) => {
          if (!active) return;
          clearTimeout(timer);
          setCheck({ ...read, phase: verified ? "verified" : "failed" });
        });
    }
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [notice, complete, status, attempt]);

  const update = notice && check ? noticeSnapshotUpdate(notice.serverId, check.start) : "none";
  // A reconnect can replay the exact same snapshot. Verify it with a new read once per replay.
  useEffect(() => {
    if (check?.phase === "failed" && check.attempt === attempt && status === "online" && update === "replay") {
      setAttempt(attempt + 1);
    }
  }, [check, attempt, status, update]);

  const retry = () => setAttempt((prev) => prev + 1);
  if (!notice) return null;
  let state: NoticeState;
  if (!complete) state = "incomplete";
  else if (status === "offline" || status === "error") state = "offline";
  else if (!check || status !== check.status || attempt !== check.attempt) state = "checking";
  else {
    const live = host?.status === "online" && host.canMutate && host.snapshotFreshness === "live";
    // A new stream event can beat the forced read. An unchanged replay cannot validate a tap.
    const verified = check.phase === "verified" ||
      update === "subscription" || (update === "rpc" && check.phase === "failed");
    if (live && verified) {
      const item = findInboxItem(inbox.items, notice);
      if (item) return { item, state: null };
    }
    if (check.phase === "checking") state = "checking";
    else state = live && verified ? "missing" : "failed";
  }
  return { item: null, state, retry };
}

export function NotificationStatus({
  state, theme, layout, onRetry, onExit, onOpen,
}: Pick<PluginScreenProps, "theme" | "layout"> & {
  state: NoticeState;
  onRetry: () => void;
  onExit: () => void;
  onOpen?: () => void;
}) {
  const { colors } = theme;
  const type = typeScale(theme, layout.compact);
  const [title, detail] = {
    checking: ["正在打开通知中的事项…"],
    offline: ["主机离线", "重新连接后会自动打开这条事项。"],
    failed: ["暂时无法读取这条事项", "连接恢复后会自动更新，也可以手动重试。"],
    missing: ["这条事项已不在待处理列表", "可能已处理，或对话有了新进展。"],
    incomplete: ["无法定位这条通知对应的事项"],
  }[state];
  const action = (label: string, onPress: () => void, primary = false) => (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: layout.compact ? 44 : 38,
        paddingHorizontal: 16,
        justifyContent: "center",
        borderRadius: 8,
        borderWidth: 1,
        borderColor: primary ? colors.accent : colors.border,
        backgroundColor: primary ? colors.accent : colors.surface1,
        opacity: pressed ? 0.75 : 1,
      })}
    >
      <Text style={{ color: primary ? colors.accentForeground : colors.foreground, fontSize: type.sm, fontWeight: "600" }}>
        {label}
      </Text>
    </Pressable>
  );
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.surface0 }}
      contentContainerStyle={{ flexGrow: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 12 }}
    >
      {state === "checking" ? <Loading /> : <Icon name="Inbox" size={28} color={colors.foregroundMuted} />}
      <Text accessibilityLiveRegion="polite" style={{ color: colors.foreground, fontSize: type.lg, fontWeight: "600", textAlign: "center" }}>
        {title}
      </Text>
      {detail ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: type.base, lineHeight: type.lineHeight(type.base, 1.6), textAlign: "center" }}>
          {detail}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 10, marginTop: 4 }}>
        {state === "failed" ? action("重试", onRetry, true) : null}
        {(state === "missing" || state === "incomplete") && onOpen ? action("打开原对话", onOpen, true) : null}
        {action("返回收件箱", onExit)}
      </View>
    </ScrollView>
  );
}
