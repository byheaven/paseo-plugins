import type { PluginTheme } from "@getpaseo/plugin";
import {
  useComposers,
  usePaseo,
  type PluginTimelineItemProps,
  type PluginTimelineTransformerContribution,
} from "@getpaseo/plugin/client";
import { Icon, Markdown, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  Text,
  View,
  type PointerEvent,
  type TextInputProps,
} from "react-native";
import {
  ANNOTATION_NOTE_MAX_LENGTH,
  isSentAnnotation,
  placeAnnotationsOnBlocks,
  type ChatAnnotationEntry,
} from "../shared/chat-annotation-record";
import {
  annotationMatchesMessage,
  buildChatMessageKey,
  CHAT_ANNOTATION_TRANSFORMER_ID,
  formatBareQuote,
  parseChatBlocks,
  transformAssistantMessageForAnnotations,
  type ChatAnnotationTimelineData,
  type ChatBlock,
} from "../shared/chat-annotations";
import { formatContextualTimestamp } from "../shared/time-buckets";
import { useSendAnnotations } from "./annotation-bar";
import {
  cancelAnnotationEditor,
  closeAnnotationEditor,
  editExistingAnnotation,
  insertFormattedTextIntoComposer,
  openBlockAnnotationEditor,
  removeAnnotations,
  switchAnnotationToFullBlock,
  updateAnnotationNote,
  useAnnotationSession,
  useInlineChatAnnotationsEnabled,
} from "./chat-annotation-store";
import { SwipeableProseBlock } from "./chat-annotation-swipe";
import { useEmbeddedChatSlot } from "./embedded-chat-slot";
import { resolveLiveComposerOnHost } from "./rpc-bridge";
import { typeScale } from "./theme";
import {
  attachPreserveSelectionMouseDown,
  clearWebSelection,
  isTouchPointerWeb,
  isWebPointerDragging,
  markAnnotationChromeElement,
  measureHorizontalGutters,
  placeWebCaretAtEnd,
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

function compactQuotePreview(text: string, maxLen = 76): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1)}…`;
}

function InlineAnnotationEditor({
  serverId,
  agentId,
  entry,
  theme,
  compact,
  canSend,
  hasComposerText,
  sending,
  onSend,
  onInsertBareQuote,
}: {
  serverId: string;
  agentId: string;
  entry: ChatAnnotationEntry;
  theme: PluginTheme;
  compact: boolean;
  canSend: boolean;
  hasComposerText: boolean;
  sending: boolean;
  onSend: (entries: readonly ChatAnnotationEntry[]) => Promise<boolean>;
  onInsertBareQuote: (entry: ChatAnnotationEntry) => Promise<void>;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const chromeRef = useRef<View>(null);
  const initialNoteLen = useRef(entry.note.length);
  const [quoting, setQuoting] = useState(false);
  const busy = quoting || sending;
  const hasNote = entry.note.trim().length > 0;

  useEffect(() => {
    markAnnotationChromeElement(chromeRef.current);
    if (initialNoteLen.current > 0) {
      const timer = setTimeout(() => placeWebCaretAtEnd(chromeRef.current), 0);
      return () => clearTimeout(timer);
    }
  }, []);

  const handleKeyPress: TextInputProps["onKeyPress"] = (event) => {
    const key = event.nativeEvent as unknown as EditorKeyEvent;
    if (key.isComposing || key.keyCode === 229) return;
    if (key.key === "Escape") {
      event.preventDefault();
      cancelAnnotationEditor(serverId, agentId, entry.id);
      return;
    }
    if (key.key === "Enter" && (key.metaKey || key.ctrlKey)) {
      event.preventDefault();
      closeAnnotationEditor(serverId, agentId, entry.id);
    }
  };

  const insertBareQuote = async () => {
    setQuoting(true);
    try {
      await onInsertBareQuote(entry);
    } finally {
      setQuoting(false);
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
            onPress={() => switchAnnotationToFullBlock(serverId, agentId, entry.id)}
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
        onChangeText={(text) => updateAnnotationNote(serverId, agentId, entry.id, text)}
        onKeyPress={Platform.OS === "web" ? handleKeyPress : undefined}
        placeholder="对这段写下批注、追问或行动要求…"
        placeholderTextColor={colors.foregroundMuted}
        maxLength={ANNOTATION_NOTE_MAX_LENGTH}
        multiline
        autoFocus
        editable={!busy}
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
          disabled={busy}
          onPress={() => removeAnnotations(serverId, agentId, [entry.id])}
          style={({ pressed }) => ({
            minHeight: 30,
            paddingHorizontal: 8,
            borderRadius: 6,
            justifyContent: "center",
            backgroundColor: pressed ? colors.surface2 : "transparent",
            opacity: busy ? 0.5 : 1,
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
                disabled={busy}
                onPress={() => closeAnnotationEditor(serverId, agentId, entry.id)}
                style={({ pressed }) => ({
                  minHeight: 30,
                  paddingHorizontal: 10,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.surface2 : colors.surface0,
                  justifyContent: "center",
                  opacity: busy ? 0.5 : 1,
                })}
              >
                <Text
                  selectable={false}
                  style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "600" }}
                >
                  完成
                </Text>
              </Pressable>

              {canSend ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    hasComposerText ? "直接发送此条批注（将合并输入框文字）" : "直接发送此条批注"
                  }
                  disabled={busy}
                  onPress={() => void onSend([entry])}
                  style={({ pressed }) => ({
                    minHeight: 30,
                    paddingHorizontal: 11,
                    borderRadius: 6,
                    backgroundColor: colors.accent,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    opacity: busy ? 0.55 : pressed ? 0.85 : 1,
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
                    {sending ? "发送中…" : "直接发送"}
                  </Text>
                </Pressable>
              ) : null}
            </>
          ) : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="仅引用该内容到输入框"
              disabled={busy}
              onPress={() => void insertBareQuote()}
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
                opacity: busy ? 0.5 : 1,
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
  serverId,
  agentId,
  entry,
  theme,
  compact,
}: {
  serverId: string;
  agentId: string;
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
        onPress={() => editExistingAnnotation(serverId, agentId, entry.id)}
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
                editExistingAnnotation(serverId, agentId, entry.id);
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
                removeAnnotations(serverId, agentId, [entry.id]);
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

function SentAnnotationRow({
  serverId,
  agentId,
  blockQuoteText,
  entry,
  theme,
  compact,
}: {
  serverId: string;
  agentId: string;
  blockQuoteText: string;
  entry: ChatAnnotationEntry & { readonly sentAt: number };
  theme: PluginTheme;
  compact: boolean;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const chromeRef = useRef<View>(null);
  const [expanded, setExpanded] = useState(false);
  const mutedCaption = { color: colors.foregroundMuted, fontSize: type.caption } as const;
  const showQuoteOnExpand =
    entry.quoteText.trim().length > 0 &&
    (entry.isPartialQuote || entry.quoteText.trim() !== blockQuoteText.trim());

  useEffect(() => {
    markAnnotationChromeElement(chromeRef.current);
  }, []);

  return (
    <View ref={chromeRef} testID="chat-block-sent-annotation" style={{ width: "100%", minWidth: 0 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`已发送批注：${entry.note}`}
        accessibilityState={{ expanded }}
        hitSlop={{ top: 6, bottom: 6 }}
        onPress={() => setExpanded((value) => !value)}
        style={({ pressed }) => ({
          maxWidth: "100%",
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingVertical: 3,
          opacity: pressed ? 0.7 : 1,
        })}
      >
        <Text
          numberOfLines={1}
          selectable={false}
          style={[mutedCaption, { flexShrink: 1, minWidth: 0 }]}
        >
          {expanded
            ? `已发送 · ${formatContextualTimestamp(entry.sentAt, Date.now())}`
            : `已发送 · ${entry.note.replace(/\s+/g, " ").trim()}`}
        </Text>
        <View style={{ flexShrink: 0 }}>
          <Icon
            name={expanded ? "ChevronUp" : "ChevronDown"}
            size={12}
            color={colors.foregroundMuted}
          />
        </View>
      </Pressable>

      {expanded ? (
        <View style={{ gap: 4, paddingBottom: 4 }}>
          {showQuoteOnExpand ? (
            <Text style={mutedCaption}>「{entry.quoteText}」</Text>
          ) : null}
          <Text
            style={{
              color: colors.foreground,
              fontSize: type.sm,
              lineHeight: type.lineHeight(type.sm, 1.45),
            }}
          >
            {entry.note}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="移除这条批注记录"
            hitSlop={8}
            onPress={() => removeAnnotations(serverId, agentId, [entry.id])}
            style={({ pressed }) => ({
              alignSelf: "flex-start",
              paddingVertical: 2,
              opacity: pressed ? 0.6 : 1,
            })}
          >
            <Text selectable={false} style={mutedCaption}>
              移除记录
            </Text>
          </Pressable>
        </View>
      ) : null}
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

const AnnotatableBlockRow = memo(function AnnotatableBlockRow({
  block,
  prevBlock,
  serverId,
  agentId,
  messageKey,
  messageOrder,
  messageNodeRef,
  annotations,
  editingId,
  sending,
  theme,
  compact,
  isPointerDragging,
  useTouchInteractions,
  showTouchAction,
  setTouchBlock,
  canSend,
  hasComposerText,
  onSend,
  onInsertBareQuote,
}: {
  block: ChatBlock;
  prevBlock: ChatBlock | undefined;
  serverId: string;
  agentId: string;
  messageKey: string;
  messageOrder: number;
  messageNodeRef: { readonly current: View | null };
  annotations: readonly ChatAnnotationEntry[];
  editingId: string | null;
  sending: boolean;
  theme: PluginTheme;
  compact: boolean;
  isPointerDragging: boolean;
  useTouchInteractions: boolean;
  showTouchAction: boolean;
  setTouchBlock: (id: string | null) => void;
  canSend: boolean;
  hasComposerText: boolean;
  onSend: (entries: readonly ChatAnnotationEntry[]) => Promise<boolean>;
  onInsertBareQuote: (entry: ChatAnnotationEntry) => Promise<void>;
}) {
  const colors = theme.colors;
  const blockRef = useRef<View>(null);
  const [hovered, setHovered] = useState(false);
  const [gutterSpace, setGutterSpace] = useState<{ left: number; right: number }>({
    left: 0,
    right: 0,
  });

  const drafts = annotations.filter((entry) => !isSentAnnotation(entry));
  const sentAnnotations = annotations.filter(isSentAnnotation);
  const hasDraftNote = drafts.some((entry) => entry.note.trim().length > 0);
  const isEditingBlock = drafts.some((entry) => entry.id === editingId);
  const highlighted = hasDraftNote || isEditingBlock;
  const onlySent = sentAnnotations.length > 0 && !highlighted;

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
    setTouchBlock(null);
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
  }, [agentId, block.id, block.index, block.kind, block.quoteText, messageKey, messageNodeRef, messageOrder, serverId, setTouchBlock]);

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
  // A draft exposes 编辑/删除 on its own card below; hide the hover trigger so there is no
  // ambiguity about duplicating it. A paragraph whose notes are all sent can take a new one.
  const showDesktopHoverButton =
    Platform.OS === "web" &&
    !useTouchInteractions &&
    hovered &&
    !isPointerDragging &&
    !isEditingBlock &&
    !hasDraftNote;
  const showTouchCornerBadge =
    useTouchInteractions && !block.swipeable && !isEditingBlock && !hasDraftNote;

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
        paddingTop: highlighted ? 6 : 0,
        paddingBottom: highlighted || onlySent ? 6 : 0,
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
      {onlySent ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: -10,
            top: 2,
            bottom: 2,
            width: 2,
            borderRadius: 1,
            backgroundColor: colors.foregroundMuted,
            opacity: 0.45,
          }}
        />
      ) : null}
      {showTouchCornerBadge ? (
        <MobileCornerBadge
          hasAnnotations={hasDraftNote}
          isCodeBlock={block.kind === "code"}
          theme={theme}
          onPress={openEditorForBlock}
        />
      ) : null}

      <View style={{ width: "100%", minWidth: 0 }}>
        {useTouchInteractions && block.swipeable && !isEditingBlock ? (
          <SwipeableProseBlock
            hasAnnotations={hasDraftNote}
            theme={theme}
            compact={compact}
            showAction={showTouchAction}
            onTap={() => setTouchBlock(showTouchAction ? null : block.id)}
            onTrigger={openEditorForBlock}
          >
            <Markdown>{block.markdown}</Markdown>
          </SwipeableProseBlock>
        ) : (
          <Markdown>{block.markdown}</Markdown>
        )}
      </View>

      {showDesktopHoverButton ? (
        <DesktopHoverTrigger
          hasAnnotations={hasDraftNote}
          inRightGutter={canFloatInRightGutter}
          elevatedTopEdge={block.kind === "code" || block.kind === "table"}
          theme={theme}
          compact={compact}
          onPress={openEditorForBlock}
        />
      ) : null}

      {sentAnnotations.map((entry) => (
        <SentAnnotationRow
          key={entry.id}
          serverId={serverId}
          agentId={agentId}
          blockQuoteText={block.quoteText}
          entry={entry}
          theme={theme}
          compact={compact}
        />
      ))}
      {drafts.map((entry) =>
        entry.id === editingId ? (
          <InlineAnnotationEditor
            key={entry.id}
            serverId={serverId}
            agentId={agentId}
            entry={entry}
            theme={theme}
            compact={compact}
            canSend={canSend}
            hasComposerText={hasComposerText}
            sending={sending}
            onSend={onSend}
            onInsertBareQuote={onInsertBareQuote}
          />
        ) : (
          <SavedAnnotationCard
            key={entry.id}
            serverId={serverId}
            agentId={agentId}
            entry={entry}
            theme={theme}
            compact={compact}
          />
        ),
      )}
    </View>
  );

  return <View style={{ marginTop: spacingTop }}>{blockInner}</View>;
});

const NO_ANNOTATIONS: readonly ChatAnnotationEntry[] = [];

export function ChatAnnotatableMessage({
  agentId,
  item,
  timestamp,
  theme,
  host,
  layout,
}: PluginTimelineItemProps<ChatAnnotationTimelineData>) {
  const enabled = useInlineChatAnnotationsEnabled(host.id);
  const session = useAnnotationSession(host.id, agentId);
  const composers = useComposers({ agentId });
  const embeddedSlot = useEmbeddedChatSlot();
  const composersRef = useRef(composers);
  composersRef.current = composers;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const getComposer = useCallback(
    () =>
      resolveLiveComposerOnHost(host.id, agentId) ??
      (mountedRef.current ? composersRef.current[0] : undefined),
    [agentId, host.id],
  );
  const canSend = composers.length > 0;
  const hasComposerText = (composers[0]?.prompt.trim().length ?? 0) > 0;
  const send = useSendAnnotations(host.id, agentId, { paseo: usePaseo(), getComposer });
  const toast = useToast();
  const messageRef = useRef<View>(null);
  const [touchBlock, setTouchBlock] = useState<string | null>(null);
  useEffect(() => {
    if (!touchBlock) return;
    const timer = setTimeout(() => setTouchBlock(null), 5000);
    return () => clearTimeout(timer);
  }, [touchBlock]);

  const [isPointerDragging, setIsPointerDragging] = useState(() => isWebPointerDragging());

  useEffect(() => {
    if (Platform.OS !== "web" || !enabled) return;
    return subscribeWebPointerDrag(setIsPointerDragging);
  }, [enabled]);

  const blocks = useMemo(() => parseChatBlocks(item.data.text), [item.data.text]);
  const messageOrder = timestamp.getTime();
  const messageKey = buildChatMessageKey(item.data, messageOrder);
  const editingId = session.editing?.id ?? null;
  const annotationsByBlock = useMemo(() => {
    const { sent, pending, editing } = session;
    const entries = [...sent, ...pending];
    if (editing && !pending.includes(editing)) entries.push(editing);
    return placeAnnotationsOnBlocks(
      blocks,
      entries.filter((entry) =>
        annotationMatchesMessage(entry, messageKey, item.data.contentHash, messageOrder),
      ),
    );
  }, [blocks, item.data.contentHash, messageKey, messageOrder, session]);

  const useTouchInteractions =
    layout.platform !== "web" || (layout.compact && isTouchPointerWeb());

  const handleInsertBareQuote = useCallback(
    async (entry: ChatAnnotationEntry) => {
      const formatted = formatBareQuote(entry.quoteText);
      if (!formatted) return;
      const composer = getComposer();
      if (composer) {
        if (embeddedSlot) {
          // Never call composer.focus() inside an embedded chat: Paseo routes focus() to the
          // standalone workspace tab, kicking the user out of Inbox.
          await insertFormattedTextIntoComposer(composer, formatted, {
            trailingBlankLine: true,
            focus: false,
          });
          embeddedSlot.focusComposer?.();
        } else {
          await insertFormattedTextIntoComposer(composer, formatted, { trailingBlankLine: true });
        }
        removeAnnotations(host.id, agentId, [entry.id]);
        toast.show("已插入引用到输入框", { variant: "success" });
        return;
      }
      try {
        await copyText(formatted);
        removeAnnotations(host.id, agentId, [entry.id]);
        toast.show("未找到当前输入框，已复制引用到剪贴板", { variant: "info" });
      } catch {
        toast.error("无法插入引用，请重试");
      }
    },
    [agentId, embeddedSlot, getComposer, host.id, toast],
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
          annotations={annotationsByBlock.get(block.id) ?? NO_ANNOTATIONS}
          editingId={editingId}
          sending={session.sending}
          theme={theme}
          compact={layout.compact}
          isPointerDragging={isPointerDragging}
          useTouchInteractions={useTouchInteractions}
          showTouchAction={touchBlock === block.id}
          setTouchBlock={setTouchBlock}
          canSend={canSend}
          hasComposerText={hasComposerText}
          onSend={send}
          onInsertBareQuote={handleInsertBareQuote}
        />
      ))}
    </View>
  );
}
