import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View, type GestureResponderEvent } from "react-native";
import {
  hasHoverPreview,
  opensInInbox,
  resolveSidebarTargetView,
} from "../shared/inbox-navigation";
import { summarizeQuestionTitle } from "../shared/question-parser";
import { stripQuestionNumberPrefix } from "../shared/question-prefix";
import { summarizeGoalConfirmCard } from "../shared/goal-confirm";
import { summarizeSecretRequest } from "../shared/secret-request";
import {
  ASK_INBOX_SCREEN_ID,
  isBlockingInboxItem,
  partitionInboxAttentionCounts,
  type InboxItem,
} from "../shared/types";
import { useCrossHostInbox } from "./inbox-data";
import { useUnsentWork } from "./unsent-work";
import { NativeDeviceDraftBridge } from "./native-draft-bridge";
import { QuickInboxPopover } from "./quick-popover";
import { EngineIcon } from "./engine-icon";
import { useInboxPreview } from "./hover-preview";
import { focusAgentOnHost } from "./rpc-bridge";
import { useIsInboxSidebarViewActive } from "./sidebar-view-state";
import { typeScale } from "./theme";

const MAX_INLINE_ITEMS = 6;

function inlineSubtitle(item: InboxItem): string {
  if (item.kind === "secret-request") {
    return summarizeSecretRequest(item.request);
  }
  if (item.kind === "goal-confirm") {
    return summarizeGoalConfirmCard(item.card);
  }
  if (item.kind === "report") {
    return item.summary || "定时汇报待阅";
  }
  if (item.kind === "permission") {
    return `待审批 · ${item.requestTitle}`;
  }
  if (item.kind === "error") {
    return `出错 · ${item.errorMessage}`;
  }
  const firstQuestion = item.questions[0];
  return summarizeQuestionTitle(
    firstQuestion
      ? stripQuestionNumberPrefix(firstQuestion.title, firstQuestion.number)
      : "待回复",
  );
}

export function AskInboxSidebarItem(props: PluginSidebarItemProps) {
  const sidebarViewActive = useIsInboxSidebarViewActive();
  if (sidebarViewActive) {
    return null;
  }
  return <AskInboxSidebarHeaderContent {...props} />;
}

function AskInboxSidebarHeaderContent({
  currentScreen,
  openScreen,
  layout,
  theme,
}: PluginSidebarItemProps) {
  const inbox = useCrossHostInbox();
  const { items } = inbox;
  const unsentWork = useUnsentWork(items, inbox.pendingAnnotationAgentKeys);
  const preview = useInboxPreview(hasHoverPreview(layout), inbox);
  const count = items.length;
  const { blockingCount, reportCount } = partitionInboxAttentionCounts(items);
  const colors = theme.colors;
  const type = typeScale(theme, layout.compact);
  const [expanded, setExpanded] = useState(() => blockingCount > 0);
  const seenBlockingRef = useRef<Set<string>>(
    new Set(items.filter(isBlockingInboxItem).map((item) => item.fingerprint)),
  );
  const trailingGuardAtRef = useRef(0);

  useEffect(() => {
    if (items.length === 0) {
      seenBlockingRef.current.clear();
      setExpanded(false);
      return;
    }
    let hasNewBlocking = false;
    const nextSeen = new Set<string>();
    for (const item of items) {
      if (!isBlockingInboxItem(item)) continue;
      nextSeen.add(item.fingerprint);
      if (!seenBlockingRef.current.has(item.fingerprint)) {
        hasNewBlocking = true;
      }
    }
    seenBlockingRef.current = nextSeen;
    if (hasNewBlocking) {
      setExpanded(true);
    }
  }, [items]);

  const markTrailingHandled = () => {
    trailingGuardAtRef.current = Date.now();
  };

  const handleRowPress = () => {
    preview.close();
    if (Date.now() - trailingGuardAtRef.current < 350) return;
    const targetView = resolveSidebarTargetView({
      isLoading: inbox.isLoading,
      pendingCount: count,
    });
    openScreen({
      screenId: ASK_INBOX_SCREEN_ID,
      params: { view: targetView, focusAt: String(Date.now()) },
    });
  };

  const toggleExpand = (event: GestureResponderEvent) => {
    event.stopPropagation();
    markTrailingHandled();
    preview.close();
    setExpanded((prev) => !prev);
  };

  const visibleInline = items.slice(0, MAX_INLINE_ITEMS);

  return (
    <View>
      <NativeDeviceDraftBridge />
      <View
        onPointerEnter={(event) => preview.enterRow(event, preview.items[0]?.fingerprint)}
        onPointerLeave={preview.leave}
      >
        <SidebarRow
          icon="Inbox"
          label="收件箱"
          active={currentScreen?.screenId === ASK_INBOX_SCREEN_ID}
          onPress={handleRowPress}
          trailing={
            count > 0 ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={expanded ? "收起待处理列表" : "展开待处理列表"}
                  accessibilityState={{ expanded }}
                  onPressIn={markTrailingHandled}
                  onPress={toggleExpand}
                  style={({ pressed }) => ({
                    width: 22,
                    height: 22,
                    borderRadius: 6,
                    backgroundColor: pressed ? colors.surface2 : "transparent",
                    alignItems: "center",
                    justifyContent: "center",
                  })}
                >
                  <Icon
                    name={expanded ? "ChevronDown" : "ChevronRight"}
                    size={14}
                    color={colors.foregroundMuted}
                  />
                </Pressable>

                {blockingCount > 0 ? (
                  <View
                    testID="inbox-default-sidebar-count-badge"
                    style={{
                      minWidth: 20,
                      height: 20,
                      paddingHorizontal: 6,
                      borderRadius: 10,
                      backgroundColor: colors.accent,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Text
                      style={{
                        color: colors.accentForeground,
                        fontSize: type.badge,
                        fontWeight: "700",
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {blockingCount > 99 ? "99+" : String(blockingCount)}
                    </Text>
                  </View>
                ) : reportCount > 0 ? (
                  <Text
                    testID="inbox-default-sidebar-report-count"
                    style={{
                      color: colors.foregroundMuted,
                      fontSize: type.caption,
                      fontWeight: "500",
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {reportCount} 汇报
                  </Text>
                ) : null}
              </View>
            ) : null
          }
        />
      </View>

      {expanded && count > 0 ? (
        <View
          style={{
            marginLeft: 18,
            marginRight: 8,
            marginTop: 2,
            marginBottom: 4,
            paddingLeft: 10,
            borderLeftWidth: 1,
            borderLeftColor: colors.border,
            gap: 2,
          }}
        >
          {visibleInline.map((item) => {
            const isPreviewed = preview.target?.fingerprint === item.fingerprint;
            const itemHasDraft = unsentWork.has(item.fingerprint);
            const itemHostState = inbox.hostStates.get(item.serverId);
            return (
              <View
                key={item.fingerprint}
                ref={preview.rowRef(item.fingerprint)}
                onPointerEnter={(event) => preview.enterRow(event, item.fingerprint)}
                onPointerLeave={preview.leave}
              >
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    preview.close();
                    if (opensInInbox(item, layout, itemHostState?.canMutate === true)) {
                      openScreen({
                        screenId: ASK_INBOX_SCREEN_ID,
                        params: {
                          agentId: item.agentId,
                          serverId: item.serverId,
                          fingerprint: item.fingerprint,
                          focusAt: String(Date.now()),
                        },
                      });
                      return;
                    }
                    void focusAgentOnHost(item.serverId, item.agentId).then((focused) => {
                      if (!focused) {
                        openScreen({
                          screenId: ASK_INBOX_SCREEN_ID,
                          params: {
                            jumpAgentId: item.agentId,
                            jumpServerId: item.serverId,
                            focusAt: String(Date.now()),
                          },
                        });
                      }
                    });
                  }}
                  style={({ pressed }) => ({
                    paddingHorizontal: 8,
                    paddingVertical: 6,
                    borderRadius: 7,
                    backgroundColor: pressed || isPreviewed ? colors.surface2 : "transparent",
                    gap: 2,
                  })}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 3,
                        backgroundColor:
                          item.kind === "secret-request" || item.kind === "permission"
                            ? colors.statusWarning
                            : item.kind === "error"
                              ? colors.statusDanger
                              : item.kind === "report"
                                ? colors.foregroundMuted
                                : colors.accent,
                      }}
                    />
                    <EngineIcon
                      provider={item.provider}
                      hostId={item.serverId}
                      size={layout.compact ? 14 : 13}
                      color={colors.foregroundMuted}
                    />
                    <Text
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        color: colors.foreground,
                        opacity: item.kind === "report" && !isPreviewed ? 0.78 : 1,
                        fontSize: type.sm,
                        lineHeight: type.lineHeight(type.sm, 1.35),
                        fontWeight: isPreviewed ? "600" : item.kind === "report" ? "400" : "500",
                      }}
                    >
                      {item.agentTitle}
                    </Text>
                    {itemHasDraft ? (
                      <View
                        testID={`inbox-sidebar-draft-badge-${item.agentId}`}
                        style={{
                          paddingHorizontal: 5,
                          paddingVertical: 1,
                          borderRadius: 4,
                          borderWidth: 1,
                          borderColor: colors.border,
                          backgroundColor: colors.surface0,
                        }}
                      >
                        <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "500" }}>
                          草稿
                        </Text>
                      </View>
                    ) : null}
                    <Text style={{ color: colors.foregroundMuted, fontSize: type.badge }}>
                      {item.projectLabel}
                    </Text>
                  </View>
                  <Text
                    numberOfLines={1}
                    style={{
                      color: colors.foregroundMuted,
                      fontSize: type.caption,
                      lineHeight: type.lineHeight(type.caption, 1.35),
                      paddingLeft: 12,
                    }}
                  >
                    {inlineSubtitle(item)}
                  </Text>
                </Pressable>
              </View>
            );
          })}

          {count > MAX_INLINE_ITEMS ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                preview.close();
                openScreen({
                  screenId: ASK_INBOX_SCREEN_ID,
                  params: { view: "pending", focusAt: String(Date.now()) },
                });
              }}
              style={{ paddingHorizontal: 8, paddingVertical: 5 }}
            >
              <Text style={{ color: colors.accent, fontSize: type.caption, fontWeight: "600" }}>
                查看全部 {count} 条…
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      <QuickInboxPopover preview={preview} theme={theme} openScreen={openScreen} />
    </View>
  );
}
