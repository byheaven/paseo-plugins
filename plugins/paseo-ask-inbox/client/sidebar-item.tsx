import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View, type GestureResponderEvent } from "react-native";
import { resolveSidebarTargetView } from "../shared/inbox-navigation";
import { summarizeQuestionTitle } from "../shared/question-parser";
import { stripQuestionNumberPrefix } from "../shared/question-prefix";
import { ASK_INBOX_SCREEN_ID, type InboxItem } from "../shared/types";
import { useCrossHostInbox } from "./inbox-data";
import { useUnsentWork } from "./unsent-work";
import { NativeDeviceDraftBridge } from "./native-draft-bridge";
import { QuickInboxPopover } from "./quick-popover";
import { useInboxPreview } from "./hover-preview";
import { focusAgentOnHost } from "./rpc-bridge";
import { useIsInboxSidebarViewActive } from "./sidebar-view-state";
import { typeScale } from "./theme";

const MAX_INLINE_ITEMS = 6;

function inlineSubtitle(item: InboxItem): string {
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
  const preview = useInboxPreview(!layout.compact && layout.platform === "web", items);
  const count = items.length;
  const colors = theme.colors;
  const type = typeScale(theme, layout.compact);
  const [expanded, setExpanded] = useState(() => items.length > 0);
  const seenFingerprintsRef = useRef<Set<string>>(new Set(items.map((item) => item.fingerprint)));
  const trailingGuardAtRef = useRef(0);

  useEffect(() => {
    if (items.length === 0) {
      seenFingerprintsRef.current.clear();
      setExpanded(false);
      return;
    }
    let hasNewItem = false;
    const nextSeen = new Set<string>();
    for (const item of items) {
      nextSeen.add(item.fingerprint);
      if (!seenFingerprintsRef.current.has(item.fingerprint)) {
        hasNewItem = true;
      }
    }
    seenFingerprintsRef.current = nextSeen;
    if (hasNewItem) {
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
        onPointerEnter={(event) => preview.enterRow(event, items[0]?.fingerprint)}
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

                <View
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
                    }}
                  >
                    {count > 99 ? "99+" : String(count)}
                  </Text>
                </View>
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
            const itemIsCached = itemHostState?.isCachedDisplay === true;
            return (
              <View
                key={item.fingerprint}
                onPointerEnter={(event) => preview.enterRow(event, item.fingerprint)}
                onPointerLeave={preview.leave}
              >
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    preview.close();
                    if (item.kind === "report" || (itemHostState && itemHostState.status !== "online")) {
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
                          item.kind === "permission"
                            ? colors.statusWarning
                            : item.kind === "error"
                              ? colors.statusDanger
                              : item.kind === "report"
                                ? colors.foregroundMuted
                                : colors.accent,
                      }}
                    />
                    <Text
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        color: colors.foreground,
                        fontSize: type.sm,
                        lineHeight: type.lineHeight(type.sm, 1.35),
                        fontWeight: isPreviewed ? "600" : "500",
                      }}
                    >
                      {item.agentTitle}
                    </Text>
                    {itemIsCached ? (
                      <View
                        testID={`inbox-sidebar-cache-badge-${item.agentId}`}
                        style={{
                          paddingHorizontal: 5,
                          paddingVertical: 1,
                          borderRadius: 4,
                          borderWidth: 1,
                          borderColor: colors.border,
                          backgroundColor: colors.surface0,
                        }}
                      >
                        <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "600" }}>
                          缓存
                        </Text>
                      </View>
                    ) : null}
                    {itemHasDraft ? (
                      <View
                        testID={`inbox-sidebar-draft-badge-${item.agentId}`}
                        style={{
                          paddingHorizontal: 5,
                          paddingVertical: 1,
                          borderRadius: 4,
                          borderWidth: 1,
                          borderColor: colors.accent,
                          backgroundColor: colors.surface0,
                        }}
                      >
                        <Text style={{ color: colors.accent, fontSize: type.badge, fontWeight: "700" }}>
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
      <QuickInboxPopover inbox={inbox} preview={preview} theme={theme} openScreen={openScreen} />
    </View>
  );
}
