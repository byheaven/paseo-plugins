import type { PluginTheme } from "@getpaseo/plugin";
import {
  useComposers,
  usePaseo,
  type PluginTimelineItemProps,
  type PluginTimelineTransformerContribution,
} from "@getpaseo/plugin/client";
import { Icon, Markdown, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Animated,
  Dimensions,
  PanResponder,
  Platform,
  Pressable,
  Text,
  View,
  type GestureResponderEvent,
  type PointerEvent,
  type TextInputProps,
} from "react-native";
import {
  CHAT_ANNOTATION_TRANSFORMER_ID,
  computeDampedSwipeOffset,
  formatBareQuote,
  formatSingleAnnotation,
  parseChatBlocks,
  shouldCaptureHorizontalSwipe,
  shouldTriggerSwipeAnnotate,
  SWIPE_TRIGGER_DX_PX,
  transformAssistantMessageForAnnotations,
  type ChatAnnotationEntry,
  type ChatAnnotationTimelineData,
  type ChatBlock,
} from "../shared/chat-annotations";
import {
  closeAnnotationEditor,
  editExistingAnnotation,
  getEditingAnnotationId,
  insertFormattedTextIntoComposer,
  listBlockAnnotations,
  openBlockAnnotationEditor,
  removeAnnotation,
  sendFormattedTextToAgent,
  switchAnnotationToFullBlock,
  updateAnnotationNote,
  useChatAnnotationStoreVersion,
  useInlineChatAnnotationsEnabled,
} from "./chat-annotation-store";
import { typeScale } from "./theme";
import {
  attachPreserveSelectionMouseDown,
  clearWebSelection,
  isTouchPointerWeb,
  isWebPointerDragging,
  markAnnotationChromeElement,
  measureHorizontalGutters,
  readWebSelectionForBlock,
  subscribeWebPointerDrag,
} from "./web";

export function createChatMessageTransformer(): PluginTimelineTransformerContribution<"assistant_message"> {
  return {
    id: CHAT_ANNOTATION_TRANSFORMER_ID,
    query: { itemType: "assistant_message" },
    transform: transformAssistantMessageForAnnotations,
  };
}

interface EditorKeyEvent {
  key?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

function isTouchResponderEvent(event: GestureResponderEvent): boolean {
  if (Platform.OS !== "web") return true;
  const native = event.nativeEvent as unknown as {
    touches?: ArrayLike<unknown>;
    changedTouches?: ArrayLike<unknown>;
    pointerType?: string;
  };
  if (native?.pointerType === "touch") return true;
  return Boolean(
    (native?.touches && native.touches.length > 0) ||
      (native?.changedTouches && native.changedTouches.length > 0),
  );
}

function compactQuotePreview(text: string, maxLen = 76): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1)}…`;
}

function SwipeableProseBlock({
  enabled,
  hasAnnotations,
  theme,
  compact,
  onTrigger,
  children,
}: {
  enabled: boolean;
  hasAnnotations: boolean;
  theme: PluginTheme;
  compact: boolean;
  onTrigger: () => void;
  children: ReactNode;
}) {
  const translateX = useRef(new Animated.Value(0)).current;
  const onTriggerRef = useRef(onTrigger);
  onTriggerRef.current = onTrigger;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const springBack = useCallback(() => {
    Animated.spring(translateX, {
      toValue: 0,
      useNativeDriver: Platform.OS !== "web",
      tension: 260,
      friction: 24,
    }).start();
  }, [translateX]);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (event, gestureState) => {
          if (!enabledRef.current) return false;
          if (!isTouchResponderEvent(event)) return false;
          const viewportWidth = Dimensions.get("window").width;
          return shouldCaptureHorizontalSwipe({
            x0: gestureState.x0,
            dx: gestureState.dx,
            dy: gestureState.dy,
            viewportWidth,
          });
        },
        onPanResponderTerminationRequest: () => true,
        onPanResponderMove: (_event, gestureState) => {
          translateX.setValue(computeDampedSwipeOffset(gestureState.dx));
        },
        onPanResponderRelease: (_event, gestureState) => {
          const triggered = shouldTriggerSwipeAnnotate(gestureState.dx, gestureState.vx);
          springBack();
          if (triggered) {
            onTriggerRef.current();
          }
        },
        onPanResponderTerminate: () => {
          springBack();
        },
      }),
    [springBack, translateX],
  );

  if (!enabled) {
    return <>{children}</>;
  }

  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const revealOpacity = translateX.interpolate({
    inputRange: [-SWIPE_TRIGGER_DX_PX, -18, 0],
    outputRange: [1, 0.25, 0],
    extrapolate: "clamp",
  });
  const revealScale = translateX.interpolate({
    inputRange: [-SWIPE_TRIGGER_DX_PX, -20, 0],
    outputRange: [1, 0.88, 0.82],
    extrapolate: "clamp",
  });

  return (
    <View style={{ position: "relative", overflow: "hidden", borderRadius: 8 }}>
      <Animated.View
        pointerEvents="none"
        style={{
          position: "absolute",
          top: 0,
          bottom: 0,
          right: 6,
          justifyContent: "center",
          alignItems: "flex-end",
          opacity: revealOpacity,
          transform: [{ scale: revealScale }],
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingHorizontal: 10,
            paddingVertical: 5,
            borderRadius: 999,
            backgroundColor: colors.accent,
          }}
        >
          <Icon
            name={hasAnnotations ? "Pencil" : "MessageSquarePlus"}
            size={12}
            color={colors.accentForeground}
          />
          <Text
            selectable={false}
            style={{
              color: colors.accentForeground,
              fontSize: type.badge,
              fontWeight: "600",
            }}
          >
            {hasAnnotations ? "编辑" : "批注"}
          </Text>
        </View>
      </Animated.View>

      <Animated.View
        {...panResponder.panHandlers}
        style={{
          transform: [{ translateX }],
        }}
      >
        {children}
      </Animated.View>
    </View>
  );
}

function InlineAnnotationEditor({
  entry,
  theme,
  compact,
  onInsertSingle,
  onSendSingle,
  onInsertBareQuote,
}: {
  entry: ChatAnnotationEntry;
  theme: PluginTheme;
  compact: boolean;
  onInsertSingle: (entry: ChatAnnotationEntry) => Promise<void>;
  onSendSingle: (entry: ChatAnnotationEntry) => Promise<void>;
  onInsertBareQuote: (entry: ChatAnnotationEntry) => Promise<void>;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const chromeRef = useRef<View>(null);
  const [busy, setBusy] = useState<"insert" | "send" | null>(null);
  const hasNote = entry.note.trim().length > 0;

  useEffect(() => {
    markAnnotationChromeElement(chromeRef.current);
  }, []);

  const handleKeyPress: TextInputProps["onKeyPress"] = (event) => {
    const key = event.nativeEvent as unknown as EditorKeyEvent;
    if (key.isComposing || key.keyCode === 229) return;
    if (key.key === "Escape") {
      event.preventDefault();
      closeAnnotationEditor(entry.serverId, entry.agentId, entry.id);
      return;
    }
    if (key.key === "Enter" && (key.metaKey || key.ctrlKey)) {
      event.preventDefault();
      closeAnnotationEditor(entry.serverId, entry.agentId, entry.id);
    }
  };

  const runAction = async (kind: "insert" | "send", fn: () => Promise<void>) => {
    if (busy !== null) return;
    setBusy(kind);
    try {
      await fn();
    } finally {
      setBusy(null);
    }
  };

  return (
    <View
      ref={chromeRef}
      style={{
        gap: 8,
        paddingTop: 4,
        paddingBottom: 2,
      }}
    >
      {entry.isPartialQuote ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingHorizontal: 10,
            paddingVertical: 5,
            borderRadius: 6,
            backgroundColor: colors.surface0,
            borderWidth: 1,
            borderColor: colors.border,
          }}
        >
          <Text
            numberOfLines={1}
            selectable={false}
            style={{
              flex: 1,
              color: colors.foregroundMuted,
              fontSize: type.caption,
            }}
          >
            引用选区：「{compactQuotePreview(entry.quoteText, 64)}」
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="改为引用整段"
            onPress={() => switchAnnotationToFullBlock(entry.serverId, entry.agentId, entry.id)}
            style={({ pressed }) => ({
              paddingHorizontal: 6,
              paddingVertical: 2,
              borderRadius: 4,
              backgroundColor: pressed ? colors.surface2 : "transparent",
            })}
          >
            <Text
              selectable={false}
              style={{
                color: colors.accent,
                fontSize: type.badge,
                fontWeight: "600",
              }}
            >
              改引整段
            </Text>
          </Pressable>
        </View>
      ) : null}

      <TextInput
        accessibilityLabel="段落批注内容"
        value={entry.note}
        onChangeText={(text) => updateAnnotationNote(entry.serverId, entry.agentId, entry.id, text)}
        onKeyPress={Platform.OS === "web" ? handleKeyPress : undefined}
        placeholder="对这段写下批注、追问或行动要求…"
        placeholderTextColor={colors.foregroundMuted}
        multiline
        autoFocus
        editable={busy === null}
        style={{
          minHeight: 56,
          maxHeight: 160,
          paddingHorizontal: 12,
          paddingVertical: 9,
          borderRadius: 8,
          borderWidth: 1.5,
          borderColor: colors.accent,
          backgroundColor: colors.surface0,
          color: colors.foreground,
          fontSize: type.content,
          lineHeight: type.lineHeight(type.content, 1.45),
        }}
      />

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={hasNote ? "移除此条批注" : "取消批注"}
          disabled={busy !== null}
          onPress={() => removeAnnotation(entry.serverId, entry.agentId, entry.id)}
          style={({ pressed }) => ({
            minHeight: 30,
            paddingHorizontal: 8,
            borderRadius: 6,
            justifyContent: "center",
            backgroundColor: pressed ? colors.surface2 : "transparent",
            opacity: busy !== null ? 0.5 : 1,
          })}
        >
          <Text
            selectable={false}
            style={{ color: colors.foregroundMuted, fontSize: type.caption }}
          >
            {hasNote ? "移除批注" : "取消"}
          </Text>
        </Pressable>

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 6,
          }}
        >
          {hasNote ? (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="完成编辑并保留批注卡片"
                disabled={busy !== null}
                onPress={() => closeAnnotationEditor(entry.serverId, entry.agentId, entry.id)}
                style={({ pressed }) => ({
                  minHeight: 30,
                  paddingHorizontal: 10,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.surface2 : colors.surface0,
                  justifyContent: "center",
                  opacity: busy !== null ? 0.5 : 1,
                })}
              >
                <Text
                  selectable={false}
                  style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "600" }}
                >
                  完成
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="将此条批注填入输入框"
                disabled={busy !== null}
                onPress={() => void runAction("insert", () => onInsertSingle(entry))}
                style={({ pressed }) => ({
                  minHeight: 30,
                  paddingHorizontal: 10,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.surface2 : colors.surface0,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  opacity: busy !== null ? 0.5 : 1,
                })}
              >
                <Icon name="CornerDownLeft" size={12} color={colors.foregroundMuted} />
                <Text
                  selectable={false}
                  style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "500" }}
                >
                  填入输入框
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="直接发送此条批注"
                disabled={busy !== null}
                onPress={() => void runAction("send", () => onSendSingle(entry))}
                style={({ pressed }) => ({
                  minHeight: 30,
                  paddingHorizontal: 11,
                  borderRadius: 6,
                  backgroundColor: colors.accent,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  opacity: busy !== null ? 0.55 : pressed ? 0.85 : 1,
                })}
              >
                <Icon name="Send" size={12} color={colors.accentForeground} />
                <Text
                  selectable={false}
                  style={{
                    color: colors.accentForeground,
                    fontSize: type.caption,
                    fontWeight: "600",
                  }}
                >
                  {busy === "send" ? "发送中…" : "直接发送"}
                </Text>
              </Pressable>
            </>
          ) : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="仅引用该内容到输入框"
              disabled={busy !== null}
              onPress={() => void runAction("insert", () => onInsertBareQuote(entry))}
              style={({ pressed }) => ({
                minHeight: 30,
                paddingHorizontal: 10,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: pressed ? colors.surface2 : colors.surface0,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                opacity: busy !== null ? 0.5 : 1,
              })}
            >
              <Icon name="Quote" size={12} color={colors.foregroundMuted} />
              <Text
                selectable={false}
                style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "500" }}
              >
                仅引用填入
              </Text>
            </Pressable>
          )}
        </View>
      </View>
    </View>
  );
}

function SavedAnnotationCard({
  entry,
  theme,
  compact,
}: {
  entry: ChatAnnotationEntry;
  theme: PluginTheme;
  compact: boolean;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const chromeRef = useRef<View>(null);

  useEffect(() => {
    markAnnotationChromeElement(chromeRef.current);
  }, []);

  return (
    <View
      ref={chromeRef}
      style={{
        borderRadius: 8,
        backgroundColor: colors.surface0,
        borderWidth: 1,
        borderColor: colors.border,
        overflow: "hidden",
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="点击编辑此条批注"
        onPress={() => editExistingAnnotation(entry.serverId, entry.agentId, entry.id)}
        style={({ pressed }) => ({
          paddingHorizontal: 12,
          paddingVertical: 8,
          gap: 4,
          backgroundColor: pressed ? colors.surface2 : "transparent",
        })}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
            <Text
              selectable={false}
              style={{
                color: colors.accent,
                fontSize: type.caption,
                fontWeight: "600",
              }}
            >
              批注
            </Text>
            {entry.isPartialQuote ? (
              <Text
                numberOfLines={1}
                selectable={false}
                style={{
                  flexShrink: 1,
                  color: colors.foregroundMuted,
                  fontSize: type.badge,
                }}
              >
                「{compactQuotePreview(entry.quoteText, 48)}」
              </Text>
            ) : null}
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="编辑批注"
              hitSlop={6}
              onPress={(event) => {
                event.stopPropagation();
                editExistingAnnotation(entry.serverId, entry.agentId, entry.id);
              }}
              style={({ pressed }) => ({
                paddingHorizontal: 6,
                paddingVertical: 2,
                borderRadius: 5,
                backgroundColor: pressed ? colors.surface2 : "transparent",
              })}
            >
              <Text
                selectable={false}
                style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "500" }}
              >
                编辑
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="删除批注"
              hitSlop={6}
              onPress={(event) => {
                event.stopPropagation();
                removeAnnotation(entry.serverId, entry.agentId, entry.id);
              }}
              style={({ pressed }) => ({
                paddingHorizontal: 6,
                paddingVertical: 2,
                borderRadius: 5,
                backgroundColor: pressed ? colors.surface2 : "transparent",
              })}
            >
              <Text
                selectable={false}
                style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "500" }}
              >
                删除
              </Text>
            </Pressable>
          </View>
        </View>

        <Text
          style={{
            color: colors.foreground,
            fontSize: type.content,
            lineHeight: type.lineHeight(type.content, 1.45),
          }}
        >
          {entry.note}
        </Text>
      </Pressable>
    </View>
  );
}

function DesktopHoverTrigger({
  hasAnnotations,
  inRightGutter,
  elevatedTopEdge,
  theme,
  compact,
  onPress,
}: {
  hasAnnotations: boolean;
  inRightGutter: boolean;
  elevatedTopEdge: boolean;
  theme: PluginTheme;
  compact: boolean;
  onPress: () => void;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const triggerRef = useRef<View>(null);

  useEffect(() => attachPreserveSelectionMouseDown(triggerRef.current), []);

  return (
    <View
      ref={triggerRef}
      style={
        inRightGutter
          ? {
              position: "absolute",
              top: 0,
              right: -66,
              paddingLeft: 10,
              zIndex: 4,
            }
          : {
              position: "absolute",
              top: elevatedTopEdge ? -12 : -22,
              right: elevatedTopEdge ? 8 : 2,
              paddingBottom: 4,
              zIndex: 4,
            }
      }
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={hasAnnotations ? "继续批注该段" : "批注该段"}
        testID="chat-block-annotate-trigger"
        onPress={onPress}
        style={({ pressed }) => ({
          minHeight: 24,
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: pressed ? colors.surface2 : colors.surface1,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          shadowColor: "#000000",
          shadowOpacity: 0.2,
          shadowRadius: 6,
          shadowOffset: { width: 0, height: 2 },
        })}
      >
        <Icon name="MessageSquarePlus" size={11} color={colors.foregroundMuted} />
        <Text
          selectable={false}
          style={{
            color: colors.foregroundMuted,
            fontSize: type.badge,
            fontWeight: "600",
            userSelect: "none",
          }}
        >
          批注
        </Text>
      </Pressable>
    </View>
  );
}

function MobileCornerBadge({
  hasAnnotations,
  isCodeBlock,
  theme,
  onPress,
}: {
  hasAnnotations: boolean;
  isCodeBlock: boolean;
  theme: PluginTheme;
  onPress: () => void;
}) {
  const colors = theme.colors;
  const badgeRef = useRef<View>(null);

  useEffect(() => {
    markAnnotationChromeElement(badgeRef.current);
  }, []);

  // Code blocks and wide tables reserve horizontal scroll gestures and fill edge-to-edge on
  // compact screens; place a subtle right-aligned trigger flush above their top-right corner so
  // it never collides with code lines, Paseo's copy button, or table borders.
  return (
    <View
      ref={badgeRef}
      style={{
        alignSelf: "flex-end",
        marginTop: 6,
        marginBottom: 2,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          isCodeBlock
            ? hasAnnotations
              ? "编辑代码块批注"
              : "批注代码块"
            : hasAnnotations
              ? "编辑表格批注"
              : "批注表格"
        }
        testID="chat-block-corner-badge"
        hitSlop={6}
        onPress={onPress}
        style={({ pressed }) => ({
          minWidth: 30,
          height: 26,
          paddingHorizontal: 7,
          borderRadius: 6,
          alignItems: "center",
          justifyContent: "center",
          flexDirection: "row",
          gap: 3,
          backgroundColor: hasAnnotations
            ? colors.accent
            : pressed
              ? colors.surface2
              : colors.surface1,
          borderWidth: 1,
          borderColor: hasAnnotations ? colors.accent : colors.border,
          opacity: hasAnnotations ? 0.94 : pressed ? 0.96 : 0.78,
        })}
      >
        <Icon
          name={hasAnnotations ? "Pencil" : "MessageSquarePlus"}
          size={13}
          color={hasAnnotations ? colors.accentForeground : colors.foregroundMuted}
        />
      </Pressable>
    </View>
  );
}

function AnnotatableBlockRow({
  block,
  prevBlock,
  serverId,
  agentId,
  messageKey,
  messageOrder,
  messageNodeRef,
  theme,
  compact,
  isPointerDragging,
  useTouchInteractions,
  onInsertSingle,
  onSendSingle,
  onInsertBareQuote,
}: {
  block: ChatBlock;
  prevBlock: ChatBlock | undefined;
  serverId: string;
  agentId: string;
  messageKey: string;
  messageOrder: number;
  messageNodeRef: { readonly current: View | null };
  theme: PluginTheme;
  compact: boolean;
  isPointerDragging: boolean;
  useTouchInteractions: boolean;
  onInsertSingle: (entry: ChatAnnotationEntry) => Promise<void>;
  onSendSingle: (entry: ChatAnnotationEntry) => Promise<void>;
  onInsertBareQuote: (entry: ChatAnnotationEntry) => Promise<void>;
}) {
  useChatAnnotationStoreVersion();
  const colors = theme.colors;
  const blockRef = useRef<View>(null);
  const [hovered, setHovered] = useState(false);
  const [gutterSpace, setGutterSpace] = useState<{ left: number; right: number }>({
    left: 0,
    right: 0,
  });

  const editingId = getEditingAnnotationId(serverId, agentId);
  const blockAnnotations = listBlockAnnotations(serverId, agentId, messageKey, block.id);
  const hasSavedNote = blockAnnotations.some((entry) => entry.note.trim().length > 0);
  const isEditingBlock = blockAnnotations.some((entry) => entry.id === editingId);
  const highlighted = hasSavedNote || isEditingBlock;

  const refreshGutters = useCallback(() => {
    if (Platform.OS !== "web") return;
    const measured = measureHorizontalGutters(messageNodeRef.current ?? blockRef.current);
    setGutterSpace((prev) =>
      Math.abs(prev.left - measured.left) < 2 && Math.abs(prev.right - measured.right) < 2
        ? prev
        : measured,
    );
  }, [messageNodeRef]);

  useEffect(() => {
    if (highlighted) {
      refreshGutters();
    }
  }, [highlighted, refreshGutters]);

  const spacingTop = useMemo(() => {
    if (!prevBlock) return 0;
    if (block.kind === "list-item" && prevBlock.kind === "list-item") return 2;
    if (block.kind === "heading") return 12;
    if (prevBlock.kind === "heading") return 6;
    return 8;
  }, [block.kind, prevBlock]);

  const openEditorForBlock = useCallback(() => {
    const selected =
      Platform.OS === "web"
        ? readWebSelectionForBlock(blockRef.current, messageNodeRef.current)
        : null;
    if (selected) {
      clearWebSelection();
    }
    openBlockAnnotationEditor({
      serverId,
      agentId,
      messageKey,
      messageOrder,
      blockId: block.id,
      blockIndex: block.index,
      blockKind: block.kind,
      fullBlockQuoteText: block.quoteText,
      selectedQuote: selected,
    });
  }, [agentId, block.id, block.index, block.kind, block.quoteText, messageKey, messageNodeRef, messageOrder, serverId]);

  const handlePointerEnter = (event: PointerEvent) => {
    if (Platform.OS !== "web") return;
    if (event.nativeEvent.pointerType === "touch") return;
    refreshGutters();
    setHovered(true);
  };

  const handlePointerLeave = (event: PointerEvent) => {
    if (Platform.OS !== "web") return;
    if (event.nativeEvent.pointerType === "touch") return;
    setHovered(false);
  };

  if (!block.annotatable) {
    return (
      <View
        style={{
          height: 1,
          backgroundColor: colors.border,
          marginVertical: 10,
        }}
      />
    );
  }

  const canFloatInRightGutter = Platform.OS === "web" && !compact && gutterSpace.right >= 72;
  const canOutdentHighlight = Platform.OS === "web" && !compact && gutterSpace.left >= 18;
  // Already-annotated blocks expose 编辑/删除 directly on the inline card below; hide the hover
  // trigger once saved so there is no ambiguity about duplicating an existing note.
  const showDesktopHoverButton =
    Platform.OS === "web" &&
    !useTouchInteractions &&
    hovered &&
    !isPointerDragging &&
    !isEditingBlock &&
    !hasSavedNote;
  const showTouchCornerBadge =
    useTouchInteractions && !block.swipeable && !isEditingBlock && !hasSavedNote;

  const blockInner = (
    <View
      ref={blockRef}
      onPointerEnter={Platform.OS === "web" ? handlePointerEnter : undefined}
      onPointerLeave={Platform.OS === "web" ? handlePointerLeave : undefined}
      style={{
        position: "relative",
        borderWidth: highlighted ? 1 : 0,
        borderColor: highlighted ? colors.border : "transparent",
        backgroundColor: highlighted ? colors.surface1 : "transparent",
        borderRadius: highlighted ? 8 : 0,
        overflow: highlighted ? "hidden" : "visible",
        marginLeft: highlighted && canOutdentHighlight ? -14 : 0,
        marginRight: highlighted && canOutdentHighlight ? -9 : 0,
        paddingLeft: highlighted ? 13 : 0,
        paddingRight: highlighted ? 8 : 0,
        paddingVertical: highlighted ? 6 : 0,
        gap: highlighted ? 8 : 0,
      }}
    >
      {highlighted ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            bottom: 0,
            width: 3,
            backgroundColor: colors.accent,
          }}
        />
      ) : null}
      {showTouchCornerBadge ? (
        <MobileCornerBadge
          hasAnnotations={hasSavedNote}
          isCodeBlock={block.kind === "code"}
          theme={theme}
          onPress={openEditorForBlock}
        />
      ) : null}

      <View style={{ width: "100%", minWidth: 0 }}>
        <Markdown>{block.markdown}</Markdown>
      </View>

      {showDesktopHoverButton ? (
        <DesktopHoverTrigger
          hasAnnotations={hasSavedNote}
          inRightGutter={canFloatInRightGutter}
          elevatedTopEdge={block.kind === "code" || block.kind === "table"}
          theme={theme}
          compact={compact}
          onPress={openEditorForBlock}
        />
      ) : null}

      {blockAnnotations.map((entry) =>
        entry.id === editingId ? (
          <InlineAnnotationEditor
            key={entry.id}
            entry={entry}
            theme={theme}
            compact={compact}
            onInsertSingle={onInsertSingle}
            onSendSingle={onSendSingle}
            onInsertBareQuote={onInsertBareQuote}
          />
        ) : (
          <SavedAnnotationCard
            key={entry.id}
            entry={entry}
            theme={theme}
            compact={compact}
          />
        ),
      )}
    </View>
  );

  return (
    <View style={{ marginTop: spacingTop }}>
      {useTouchInteractions && block.swipeable ? (
        <SwipeableProseBlock
          enabled={!isEditingBlock}
          hasAnnotations={hasSavedNote}
          theme={theme}
          compact={compact}
          onTrigger={openEditorForBlock}
        >
          {blockInner}
        </SwipeableProseBlock>
      ) : (
        blockInner
      )}
    </View>
  );
}

export function ChatAnnotatableMessage({
  agentId,
  item,
  timestamp,
  theme,
  host,
  layout,
}: PluginTimelineItemProps<ChatAnnotationTimelineData>) {
  const enabled = useInlineChatAnnotationsEnabled(host.id);
  const composers = useComposers({ agentId });
  const paseo = usePaseo();
  const toast = useToast();
  const messageRef = useRef<View>(null);
  const [isPointerDragging, setIsPointerDragging] = useState(() => isWebPointerDragging());

  useEffect(() => {
    if (Platform.OS !== "web" || !enabled) return;
    return subscribeWebPointerDrag(setIsPointerDragging);
  }, [enabled]);

  const blocks = useMemo(() => parseChatBlocks(item.data.text), [item.data.text]);
  const messageOrder = timestamp.getTime();
  const messageKey = item.data.messageId
    ? `msg:${item.data.messageId}`
    : `msg:${messageOrder}:${item.data.contentHash}`;

  const useTouchInteractions =
    layout.platform !== "web" || (layout.compact && isTouchPointerWeb());

  const handleInsertSingle = useCallback(
    async (entry: ChatAnnotationEntry) => {
      const formatted = formatSingleAnnotation(entry.quoteText, entry.note);
      if (!formatted) return;
      const composer = composers[0];
      if (composer) {
        await insertFormattedTextIntoComposer(composer, formatted);
        removeAnnotation(entry.serverId, entry.agentId, entry.id);
        toast.show("已填入批注到输入框", { variant: "success" });
        return;
      }
      try {
        await copyText(formatted);
        removeAnnotation(entry.serverId, entry.agentId, entry.id);
        toast.show("未找到当前输入框，已复制批注到剪贴板", { variant: "info" });
      } catch {
        toast.error("无法填入输入框，请重试");
      }
    },
    [composers, toast],
  );

  const handleInsertBareQuote = useCallback(
    async (entry: ChatAnnotationEntry) => {
      const formatted = formatBareQuote(entry.quoteText);
      if (!formatted) return;
      const composer = composers[0];
      if (composer) {
        await insertFormattedTextIntoComposer(composer, formatted, { trailingBlankLine: true });
        removeAnnotation(entry.serverId, entry.agentId, entry.id);
        toast.show("已插入引用到输入框", { variant: "success" });
        return;
      }
      try {
        await copyText(formatted);
        removeAnnotation(entry.serverId, entry.agentId, entry.id);
        toast.show("未找到当前输入框，已复制引用到剪贴板", { variant: "info" });
      } catch {
        toast.error("无法插入引用，请重试");
      }
    },
    [composers, toast],
  );

  const handleSendSingle = useCallback(
    async (entry: ChatAnnotationEntry) => {
      const formatted = formatSingleAnnotation(entry.quoteText, entry.note);
      if (!formatted) return;
      try {
        await sendFormattedTextToAgent(paseo, entry.agentId, formatted);
        removeAnnotation(entry.serverId, entry.agentId, entry.id);
        toast.show("已发送批注", { variant: "success" });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "发送批注失败");
      }
    },
    [paseo, toast],
  );

  if (!enabled || blocks.length === 0) {
    return (
      <View style={{ paddingVertical: 10 }}>
        <Markdown>{item.data.text}</Markdown>
      </View>
    );
  }

  return (
    <View
      ref={messageRef}
      testID="ask-inbox-annotatable-message"
      style={{
        paddingVertical: 10,
      }}
    >
      {blocks.map((block, index) => (
        <AnnotatableBlockRow
          key={block.id}
          block={block}
          prevBlock={index > 0 ? blocks[index - 1] : undefined}
          serverId={host.id}
          agentId={agentId}
          messageKey={messageKey}
          messageOrder={messageOrder}
          messageNodeRef={messageRef}
          theme={theme}
          compact={layout.compact}
          isPointerDragging={isPointerDragging}
          useTouchInteractions={useTouchInteractions}
          onInsertSingle={handleInsertSingle}
          onSendSingle={handleSendSingle}
          onInsertBareQuote={handleInsertBareQuote}
        />
      ))}
    </View>
  );
}
