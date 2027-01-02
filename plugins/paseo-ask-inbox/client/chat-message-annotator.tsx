import type { PluginTheme } from "@getpaseo/plugin";
import {
  useComposers,
  usePaseo,
  type PluginTimelineItemProps,
  type PluginTimelineTransformerContribution,
} from "@getpaseo/plugin/client";
import { Icon, Markdown, Modal, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import { resolveAnnotationEditorKeyAction } from "../shared/annotation-shortcuts";
import {
  annotationMatchesMessage,
  buildChatMessageKey,
  CHAT_ANNOTATION_TRANSFORMER_ID,
  formatBareQuote,
  parseChatBlocks,
  resolveOutgoingAnnotationQuote,
  transformAssistantMessageForAnnotations,
  type ChatAnnotationTimelineData,
  type ChatBlock,
} from "../shared/chat-annotations";
import {
  DESKTOP_TRIGGER_HEIGHT,
  isPointApproachingTarget,
  type Point2D,
  type RectBox,
} from "../shared/desktop-annotation-geometry";
import { formatContextualTimestamp } from "../shared/time-buckets";
import { useSendAnnotations } from "./annotation-bar";
import {
  cancelAnnotationEditor,
  closeAnnotationEditor,
  editExistingAnnotation,
  insertFormattedTextIntoComposer,
  openBlockAnnotationEditor,
  removeAnnotations,
  restoreFailedAnnotationBatch,
  retryFailedAnnotationBatch,
  switchAnnotationToFullBlock,
  updateAnnotationNote,
  useAnnotationSession,
  useInlineChatAnnotationsEnabled,
} from "./chat-annotation-store";
import { SwipeableProseBlock } from "./chat-annotation-swipe";
import { useEmbeddedChatSlot } from "./embedded-chat-slot";
import { blockSpacing, FoldableReply, useFoldableSections } from "./foldable-reply";
import { replyFoldKey } from "./reply-fold-store";
import { resolveLiveComposerOnHost } from "./rpc-bridge";
import { typeScale } from "./theme";
import {
  applyRowFollowTop,
  attachPreserveSelectionMouseDown,
  attachWebCompositionGuard,
  clearWebSelection,
  hasDesktopFinePointer,
  isMacDesktopWeb,
  isWebPointerDragging,
  keepAnnotationInView,
  markAnnotatableBlockElement,
  markAnnotationChromeElement,
  measureHorizontalGutters,
  placeWebCaretAtEnd,
  readElementRect,
  readWebSelectionForBlock,
  subscribeGlobalPointerMove,
  subscribeWebPointerDrag,
  subscribeWebSelectionPill,
  usesTouchLayout,
  isInsideAnnotationChrome,
  type WebSelectionPillState,
} from "./web";
import {
  createLineAnchors,
  focusAnnotationEditor,
  readAnnotationLineAt,
  readSelectionQuoteStart,
  showLinePreview,
  type AnnotationLineTarget,
  type LineAnchors,
  type LocatedLine,
} from "./web/annotation-lines";

export function createChatMessageTransformer(
  keepNoReplyIf?: (contentHash: string) => boolean,
): PluginTimelineTransformerContribution<"assistant_message"> {
  return {
    id: CHAT_ANNOTATION_TRANSFORMER_ID,
    query: { itemType: "assistant_message" },
    transform: (input) =>
      transformAssistantMessageForAnnotations(
        input,
        keepNoReplyIf ? { keepNoReplyIf } : undefined,
      ),
  };
}

interface EditorKeyEvent {
  key?: string;
  shiftKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  repeat?: boolean;
}

interface WebPointerNativeEvent {
  readonly pointerType?: string;
  readonly clientX?: number;
  readonly clientY?: number;
  readonly pageX?: number;
  readonly pageY?: number;
}

function readPointerClientPoint(event: PointerEvent): Point2D | null {
  const native = event.nativeEvent as unknown as WebPointerNativeEvent;
  if (typeof native.clientX === "number" && typeof native.clientY === "number") {
    return { x: native.clientX, y: native.clientY };
  }
  if (typeof native.pageX === "number" && typeof native.pageY === "number") {
    return { x: native.pageX, y: native.pageY };
  }
  return null;
}

function withoutCodeFence(text: string): string {
  return text.replace(/^(`{3,})[^\n]*\n([\s\S]*)\n\1$/, "$2");
}

function compactQuotePreview(text: string, maxLen = 76): string {
  const singleLine = withoutCodeFence(text).replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1)}…`;
}

function InlineAnnotationEditor({
  serverId,
  agentId,
  entry,
  pendingEntries,
  theme,
  compact,
  useTouchInteractions,
  canSend,
  hasComposerText,
  sending,
  lineLevel,
  showQuote,
  canQuoteWholeBlock,
  quotesWholeBlock,
  quoteLines = 1,
  onSend,
  onInsertBareQuote,
}: {
  serverId: string;
  agentId: string;
  entry: ChatAnnotationEntry;
  pendingEntries: readonly ChatAnnotationEntry[];
  theme: PluginTheme;
  compact: boolean;
  useTouchInteractions: boolean;
  canSend: boolean;
  hasComposerText: boolean;
  sending: boolean;
  lineLevel: boolean;
  showQuote: boolean;
  canQuoteWholeBlock: boolean;
  quotesWholeBlock: boolean;
  quoteLines?: number;
  onSend: (entries: readonly ChatAnnotationEntry[]) => Promise<boolean>;
  onInsertBareQuote: (entry: ChatAnnotationEntry) => Promise<void>;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const chromeRef = useRef<View>(null);
  const isComposingRef = useRef<() => boolean>(() => false);
  const initialNoteLen = useRef(entry.note.length);
  const [quoting, setQuoting] = useState(false);
  const busy = quoting || sending;
  const hasNote = entry.note.trim().length > 0;
  const entriesToSend = useMemo(() => {
    if (!hasNote) return [];
    if (pendingEntries.some((item) => item.id === entry.id)) return pendingEntries;
    return [...pendingEntries, entry];
  }, [entry, hasNote, pendingEntries]);
  const sendCount = entriesToSend.length;
  const desktopShortcutsEnabled =
    Platform.OS === "web" && !useTouchInteractions && hasDesktopFinePointer();
  const desktopShortcutPlaceholder = desktopShortcutsEnabled
    ? isMacDesktopWeb()
      ? "写下批注…（Enter 完成，Shift+Enter 换行，⌘Enter 发送）"
      : "写下批注…（Enter 完成，Shift+Enter 换行，Ctrl+Enter 发送）"
    : "对这段写下批注、追问或行动要求…";

  useLayoutEffect(() => keepAnnotationInView(chromeRef.current, "editor"), []);

  useEffect(() => {
    markAnnotationChromeElement(chromeRef.current);
    const guard = attachWebCompositionGuard(chromeRef.current);
    isComposingRef.current = guard.isComposing;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (initialNoteLen.current > 0) {
      timer = setTimeout(() => placeWebCaretAtEnd(chromeRef.current), 0);
    }
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      guard.detach();
      isComposingRef.current = () => false;
    };
  }, []);

  const handleKeyPress: TextInputProps["onKeyPress"] = (event) => {
    const key = event.nativeEvent as unknown as EditorKeyEvent;
    const outcome = resolveAnnotationEditorKeyAction(key, {
      allowEnterToFinish: !useTouchInteractions && hasDesktopFinePointer(),
      imeComposing: isComposingRef.current(),
      canDirectSend: hasNote && canSend && !busy,
    });
    if (outcome.preventDefault) event.preventDefault();
    if (outcome.action === "cancel") {
      cancelAnnotationEditor(serverId, agentId, entry.id);
    } else if (outcome.action === "finish") {
      closeAnnotationEditor(serverId, agentId, entry.id);
    } else if (outcome.action === "send") {
      void onSend(entriesToSend);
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

  const sendLabel = sending
    ? "发送中…"
    : sendCount > 1
      ? `发送全部 (${sendCount})`
      : "直接发送";
  const sendA11yLabel =
    sendCount > 1
      ? hasComposerText
        ? `直接发送本会话全部 ${sendCount} 条批注（将合并输入框文字）`
        : `直接发送本会话全部 ${sendCount} 条批注`
      : hasComposerText
        ? "直接发送此条批注（将合并输入框文字）"
        : "直接发送此条批注";

  const wholeBlockButton = (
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
  );

  return (
    <View
      ref={chromeRef}
      style={{
        gap: 8,
        paddingTop: 4,
        paddingBottom: 2,
      }}
    >
      {showQuote ? (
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
            numberOfLines={quoteLines}
            selectable={false}
            style={{
              flex: 1,
              color: colors.foregroundMuted,
              fontSize: type.caption,
            }}
          >
            {entry.isPartialQuote ? "引用选区：" : null}「{compactQuotePreview(entry.quoteText, 64 * quoteLines)}」
          </Text>
          {lineLevel || !entry.isPartialQuote ? null : wholeBlockButton}
        </View>
      ) : null}

      <TextInput
        accessibilityLabel="段落批注内容"
        value={entry.note}
        onChangeText={(text) => updateAnnotationNote(serverId, agentId, entry.id, text)}
        onKeyPress={Platform.OS === "web" ? handleKeyPress : undefined}
        placeholder={desktopShortcutPlaceholder}
        placeholderTextColor={colors.foregroundMuted}
        maxLength={ANNOTATION_NOTE_MAX_LENGTH}
        multiline
        autoFocus={!lineLevel}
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
        <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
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
          {lineLevel && canQuoteWholeBlock ? wholeBlockButton : null}
          {quotesWholeBlock ? (
            <Text
              selectable={false}
              style={{ paddingHorizontal: 6, color: colors.foregroundMuted, fontSize: type.badge }}
            >
              已引整段
            </Text>
          ) : null}
        </View>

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
              {canSend ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={sendA11yLabel}
                  testID="chat-annotation-editor-send"
                  disabled={busy}
                  onPress={() => void onSend(entriesToSend)}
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
                    opacity: busy ? 0.55 : 1,
                  })}
                >
                  <Icon name="Send" size={12} color={colors.foregroundMuted} />
                  <Text
                    selectable={false}
                    style={{
                      color: colors.foreground,
                      fontSize: type.caption,
                      fontWeight: "500",
                    }}
                  >
                    {sendLabel}
                  </Text>
                  {desktopShortcutsEnabled ? (
                    <Text
                      selectable={false}
                      style={{
                        color: colors.foregroundMuted,
                        fontSize: type.badge,
                        opacity: 0.85,
                      }}
                    >
                      {isMacDesktopWeb() ? "⌘↵" : "Ctrl↵"}
                    </Text>
                  ) : null}
                </Pressable>
              ) : null}

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="完成编辑并保留批注卡片"
                testID="chat-annotation-editor-done"
                disabled={busy}
                onPress={() => closeAnnotationEditor(serverId, agentId, entry.id)}
                style={({ pressed }) => ({
                  minHeight: 30,
                  paddingHorizontal: 12,
                  borderRadius: 6,
                  backgroundColor: colors.accent,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 4,
                  opacity: busy ? 0.55 : pressed ? 0.85 : 1,
                })}
              >
                <Text
                  selectable={false}
                  style={{
                    color: colors.accentForeground,
                    fontSize: type.caption,
                    fontWeight: "600",
                  }}
                >
                  完成
                </Text>
                {desktopShortcutsEnabled ? (
                  <Text
                    selectable={false}
                    style={{
                      color: colors.accentForeground,
                      fontSize: type.badge,
                      opacity: 0.72,
                    }}
                  >
                    ↵
                  </Text>
                ) : null}
              </Pressable>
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
  quoteLabel,
  theme,
  compact,
  onEdit,
}: {
  serverId: string;
  agentId: string;
  entry: ChatAnnotationEntry;
  quoteLabel: string | null;
  theme: PluginTheme;
  compact: boolean;
  onEdit: () => void;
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
        onPress={onEdit}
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
                flexShrink: 0,
                color: colors.accent,
                fontSize: type.caption,
                fontWeight: "600",
              }}
            >
              批注
            </Text>
            {quoteLabel ? (
              <Text
                numberOfLines={1}
                selectable={false}
                style={{
                  flexShrink: 1,
                  color: colors.foregroundMuted,
                  fontSize: type.badge,
                }}
              >
                {quoteLabel}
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
                onEdit();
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
  entry,
  theme,
  compact,
}: {
  serverId: string;
  agentId: string;
  entry: ChatAnnotationEntry & { readonly sentAt: number };
  theme: PluginTheme;
  compact: boolean;
}) {
  const toast = useToast();
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const chromeRef = useRef<View>(null);
  const isFailed = entry.deliveryStatus === "failed";
  const isDelivering = entry.deliveryStatus === "delivering";
  const isUncertain = entry.deliveryStatus === "uncertain";
  const [expanded, setExpanded] = useState(isFailed);
  const [busy, setBusy] = useState(false);
  const mutedCaption = { color: colors.foregroundMuted, fontSize: type.caption } as const;
  const showQuoteOnExpand = entry.isPartialQuote && entry.quoteText.trim().length > 0;

  useEffect(() => {
    markAnnotationChromeElement(chromeRef.current);
  }, []);

  useEffect(() => {
    if (isFailed) setExpanded(true);
  }, [isFailed]);

  const statusColor = isFailed
    ? colors.statusDanger
    : isUncertain
      ? colors.statusWarning
      : colors.foregroundMuted;
  const statusPrefix = isFailed
    ? "未送达"
    : isUncertain
      ? "待确认"
      : isDelivering
        ? "投递中"
        : "已发送";

  const handleRetry = async () => {
    if (!entry.outboxId || busy) return;
    setBusy(true);
    try {
      const res = await retryFailedAnnotationBatch(serverId, agentId, entry.outboxId);
      if (res.ok) toast.show("已重新加入投递队列", { variant: "info" });
      else toast.error(res.error ?? "重试失败");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "重试失败");
    } finally {
      setBusy(false);
    }
  };

  const handleRestore = async () => {
    if (!entry.outboxId || busy) return;
    setBusy(true);
    try {
      const res = await restoreFailedAnnotationBatch({
        serverId,
        agentId,
        outboxId: entry.outboxId,
        getComposer: () => resolveLiveComposerOnHost(serverId, agentId),
      });
      if (res.ok) toast.show("已还原为待发草稿", { variant: "success" });
      else toast.error(res.error ?? "还原草稿失败");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "还原草稿失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <View ref={chromeRef} testID="chat-block-sent-annotation" style={{ width: "100%", minWidth: 0 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${statusPrefix}批注：${entry.note}`}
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
          style={[
            mutedCaption,
            {
              color: statusColor,
              fontWeight: isFailed || isUncertain ? "600" : "400",
              flexShrink: 1,
              minWidth: 0,
            },
          ]}
        >
          {expanded
            ? `${statusPrefix} · ${isDelivering ? "后台发送中…" : formatContextualTimestamp(entry.sentAt, Date.now())}`
            : `${statusPrefix} · ${entry.note.replace(/\s+/g, " ").trim()}`}
        </Text>
        <View style={{ flexShrink: 0 }}>
          <Icon
            name={expanded ? "ChevronUp" : "ChevronDown"}
            size={12}
            color={statusColor}
          />
        </View>
      </Pressable>

      {expanded ? (
        <View style={{ gap: 4, paddingBottom: 4 }}>
          {showQuoteOnExpand ? (
            <Text style={mutedCaption}>「{withoutCodeFence(entry.quoteText).trim()}」</Text>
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
          {(isFailed || isUncertain) && entry.deliveryError ? (
            <Text style={{ color: statusColor, fontSize: type.caption }}>
              {entry.deliveryError}
            </Text>
          ) : null}
          {isFailed && entry.outboxId ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 2 }}>
              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={() => void handleRetry()}
                style={({ pressed }) => ({
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: 5,
                  backgroundColor: colors.accent,
                  opacity: busy ? 0.5 : pressed ? 0.85 : 1,
                })}
              >
                <Text selectable={false} style={{ color: colors.accentForeground, fontSize: type.badge, fontWeight: "600" }}>
                  重试
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={() => void handleRestore()}
                style={({ pressed }) => ({
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: 5,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.surface2 : colors.surface0,
                  opacity: busy ? 0.5 : 1,
                })}
              >
                <Text selectable={false} style={{ color: colors.foreground, fontSize: type.badge }}>
                  还原草稿
                </Text>
              </Pressable>
            </View>
          ) : (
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
          )}
        </View>
      ) : null}
    </View>
  );
}

const TRIGGER_GUTTER_MIN = 72;
const TRIGGER_ICON_WIDTH = 18;
const SCROLLBAR_CLEARANCE = 6;

function DesktopHoverTrigger({
  gutterRight,
  clearsCornerButton,
  initialTop,
  buttonRef,
  theme,
  compact,
  onTriggerEnter,
  onTriggerLeave,
  onPreviewChange,
  onPress,
}: {
  gutterRight: number;
  clearsCornerButton: boolean;
  initialTop: number;
  buttonRef: { current: View | null };
  theme: PluginTheme;
  compact: boolean;
  onTriggerEnter: () => void;
  onTriggerLeave: () => void;
  onPreviewChange: (previewing: boolean) => void;
  onPress: () => void;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const bridgeRef = useRef<View>(null);
  const showLabel = !compact && gutterRight >= TRIGGER_GUTTER_MIN;
  const inGutter = gutterRight >= TRIGGER_ICON_WIDTH;

  useEffect(() => {
    markAnnotationChromeElement(bridgeRef.current);
    return attachPreserveSelectionMouseDown(buttonRef.current);
  }, [buttonRef]);
  // A button removed under the pointer never reports the pointer leaving.
  useEffect(() => () => onPreviewChange(false), [onPreviewChange]);

  const button = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="批注这一行"
      testID="chat-block-annotate-trigger"
      onHoverIn={() => onPreviewChange(true)}
      onHoverOut={() => onPreviewChange(false)}
      onPress={onPress}
      style={({ pressed }) => ({
        height: DESKTOP_TRIGGER_HEIGHT,
        minWidth: TRIGGER_ICON_WIDTH,
        paddingHorizontal: showLabel ? 8 : 0,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: pressed ? colors.surface2 : colors.surface1,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 4,
        shadowColor: "#000000",
        shadowOpacity: 0.2,
        shadowRadius: 6,
        shadowOffset: { width: 0, height: 2 },
      })}
    >
      <Icon name="MessageSquarePlus" size={showLabel ? 11 : 12} color={colors.foregroundMuted} />
      {showLabel ? (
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
      ) : null}
    </Pressable>
  );

  if (!inGutter) {
    return (
      <View
        ref={(node) => {
          bridgeRef.current = node;
          buttonRef.current = node;
        }}
        onPointerEnter={onTriggerEnter}
        onPointerLeave={onTriggerLeave}
        style={{
          position: "absolute",
          top: initialTop,
          right: clearsCornerButton ? 40 : 0,
          zIndex: 4,
        }}
      >
        {button}
      </View>
    );
  }

  // The rail touches the text across the block's full height, so moving sideways from any line
  // never crosses a dead gap on the way to the button.
  return (
    <View
      ref={bridgeRef}
      testID="chat-block-hover-rail"
      onPointerEnter={onTriggerEnter}
      onPointerLeave={onTriggerLeave}
      style={{
        position: "absolute",
        top: 0,
        bottom: 0,
        left: "100%",
        width: showLabel ? Math.min(82, gutterRight - 2) : gutterRight,
        zIndex: 4,
      }}
    >
      <View
        ref={buttonRef}
        style={{
          position: "absolute",
          top: initialTop,
          left: showLabel
            ? 10
            : Math.max(0, Math.min(4, gutterRight - TRIGGER_ICON_WIDTH - SCROLLBAR_CLEARANCE)),
        }}
      >
        {button}
      </View>
    </View>
  );
}

function SelectionAnnotationPill({
  top,
  left,
  theme,
  compact,
  onPress,
}: {
  top: number;
  left: number;
  theme: PluginTheme;
  compact: boolean;
  onPress: () => void;
}) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const pillRef = useRef<View>(null);

  useEffect(() => attachPreserveSelectionMouseDown(pillRef.current), []);

  return (
    <View
      ref={pillRef}
      style={{
        position: "absolute",
        top,
        left,
        zIndex: 8,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="批注所选文本"
        testID="chat-selection-annotate-pill"
        onPress={onPress}
        style={({ pressed }) => ({
          minHeight: 26,
          paddingHorizontal: 10,
          paddingVertical: 3,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: colors.surface0,
          backgroundColor: colors.accent,
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          opacity: pressed ? 0.85 : 1,
          shadowColor: "#000000",
          shadowOpacity: 0.42,
          shadowRadius: 10,
          shadowOffset: { width: 0, height: 3 },
        })}
      >
        <Icon name="MessageSquarePlus" size={12} color={colors.accentForeground} />
        <Text
          selectable={false}
          style={{
            color: colors.accentForeground,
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

interface DesktopHoverCoordinator {
  readonly onBlockEnter: (
    blockId: string,
    point: Point2D | null,
    getTriggerRect: () => RectBox | null,
  ) => void;
  readonly onBlockMove: (
    blockId: string,
    point: Point2D,
    getTriggerRect: () => RectBox | null,
  ) => void;
  readonly onBlockLeave: (blockId: string, point: Point2D | null) => void;
  readonly onTriggerEnter: (blockId: string) => void;
  readonly onTriggerLeave: (blockId: string) => void;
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
  pendingEntries,
  editingId,
  sending,
  theme,
  compact,
  hovered,
  hasActiveSelectionPill,
  isPointerDragging,
  useTouchInteractions,
  hoverCoordinator,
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
  pendingEntries: readonly ChatAnnotationEntry[];
  editingId: string | null;
  sending: boolean;
  theme: PluginTheme;
  compact: boolean;
  hovered: boolean;
  hasActiveSelectionPill: boolean;
  isPointerDragging: boolean;
  useTouchInteractions: boolean;
  hoverCoordinator: DesktopHoverCoordinator;
  canSend: boolean;
  hasComposerText: boolean;
  onSend: (entries: readonly ChatAnnotationEntry[]) => Promise<boolean>;
  onInsertBareQuote: (entry: ChatAnnotationEntry) => Promise<void>;
}) {
  const colors = theme.colors;
  const lineInk = colors.foregroundMuted;
  const lineLevel = Platform.OS === "web" && !useTouchInteractions;
  const blockRef = useRef<View>(null);
  const proseRef = useRef<View>(null);
  const overlayRefs = useRef(new Map<string, View>());
  const lineAnchorsRef = useRef<LineAnchors | null>(null);
  const triggerButtonRef = useRef<View>(null);
  const pointerInTriggerRef = useRef(false);
  const triggerTopRef = useRef(0);
  const aimRef = useRef<Point2D | null>(null);
  const dwellTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [lineTarget, setLineTarget] = useState<AnnotationLineTarget | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [sheetEntryId, setSheetEntryId] = useState<string | null>(null);
  const [locatedLines, setLocatedLines] = useState<ReadonlyMap<string, LocatedLine>>(NO_LINES);
  const [gutterSpace, setGutterSpace] = useState<{ left: number; right: number }>({
    left: 0,
    right: 0,
  });

  // Opening the same note from another copy of this chat must not raise this one's sheet too.
  useEffect(() => {
    if (sheetEntryId && sheetEntryId !== editingId) setSheetEntryId(null);
  }, [editingId, sheetEntryId]);
  useEffect(() => {
    if (!EDITS_IN_SHEET || !sheetEntryId) return;
    return () => closeAnnotationEditor(serverId, agentId, sheetEntryId);
  }, [agentId, serverId, sheetEntryId]);

  const drafts = annotations.filter((entry) => !isSentAnnotation(entry));
  const sentAnnotations = annotations.filter(isSentAnnotation);
  const hasDraftNote = drafts.some((entry) => entry.note.trim().length > 0);
  const isEditingBlock = drafts.some((entry) => entry.id === editingId);
  const highlighted = !lineLevel && (hasDraftNote || isEditingBlock);
  const onlySent =
    sentAnnotations.length > 0 &&
    !highlighted &&
    (!lineLevel || sentAnnotations.some((entry) => !entry.isPartialQuote));

  useEffect(() => {
    markAnnotatableBlockElement(blockRef.current, block.id);
  }, [block.id]);

  const refreshGutters = useCallback(() => {
    if (Platform.OS !== "web") return { left: 0, right: 0 };
    const measured = measureHorizontalGutters(messageNodeRef.current ?? blockRef.current);
    setGutterSpace((prev) =>
      Math.abs(prev.left - measured.left) < 2 && Math.abs(prev.right - measured.right) < 2
        ? prev
        : measured,
    );
    return measured;
  }, [messageNodeRef]);

  useEffect(() => {
    if (highlighted) {
      refreshGutters();
    }
  }, [highlighted, refreshGutters]);

  const canOutdentHighlight = Platform.OS === "web" && !compact && gutterSpace.left >= 18;

  const getTriggerRect = useCallback(() => readElementRect(triggerButtonRef.current), []);

  const cancelDwell = useCallback(() => {
    if (dwellTimerRef.current !== null) clearTimeout(dwellTimerRef.current);
    dwellTimerRef.current = null;
  }, []);
  useEffect(() => cancelDwell, [cancelDwell]);

  const aimAt = useCallback(
    (point: Point2D | null) => {
      cancelDwell();
      aimRef.current = point;
      const target = point && readAnnotationLineAt(proseRef.current, point);
      if (target) {
        const top = Math.round(target.rowCenter - DESKTOP_TRIGGER_HEIGHT / 2);
        if (top !== triggerTopRef.current) {
          triggerTopRef.current = top;
          applyRowFollowTop(triggerButtonRef.current, top, true);
        }
      }
      setLineTarget((prev) => (prev?.key === target?.key ? prev : target));
    },
    [cancelDwell],
  );

  const editingHere = isEditingBlock ? editingId : null;
  const anchorSignature = lineLevel
    ? [...sentAnnotations, ...drafts]
        .map((entry) =>
          [
            entry.id,
            entry.isPartialQuote,
            entry.quoteStart,
            entry.quoteText,
            isSentAnnotation(entry),
          ].join("\u0000"),
        )
        .join("\u0001")
    : "";

  useLayoutEffect(() => {
    if (!lineLevel || !blockRef.current || !proseRef.current) return;
    const anchors = createLineAnchors(blockRef.current, proseRef.current, lineInk);
    lineAnchorsRef.current = anchors;
    return () => {
      anchors.dispose();
      lineAnchorsRef.current = null;
    };
  }, [block.id, lineInk, lineLevel]);

  useLayoutEffect(() => {
    const anchors = lineAnchorsRef.current;
    if (!anchors) return;
    const located = anchors.update(
      [...sentAnnotations, ...drafts].map((entry) => ({
        id: entry.id,
        quoteText: entry.quoteText,
        quoteStart: entry.quoteStart,
        isPartialQuote: entry.isPartialQuote,
        tone: isSentAnnotation(entry) ? null : entry.id === editingHere ? "active" : "draft",
        overlay: overlayRefs.current.get(entry.id) ?? null,
      })),
    );
    setLocatedLines(located.size > 0 ? located : NO_LINES);
    // The signature stands for every annotation field that moves or remarks a line.
  }, [anchorSignature, block.id, editingHere, lineInk, lineLevel]);

  useLayoutEffect(() => {
    if (lineLevel && editingHere) focusAnnotationEditor(overlayRefs.current.get(editingHere));
  }, [editingHere, lineLevel]);

  useLayoutEffect(() => {
    if (!previewing || !lineTarget) return;
    return showLinePreview(proseRef.current, lineTarget.span, lineInk);
  }, [lineInk, lineTarget, previewing]);

  const openEditorForBlock = useCallback(() => {
    const selected =
      Platform.OS === "web"
        ? readWebSelectionForBlock(blockRef.current, messageNodeRef.current)
        : null;
    if (selected) {
      clearWebSelection();
    }
    setPreviewing(false);
    setLineTarget(null);
    const opened = openBlockAnnotationEditor({
      serverId,
      agentId,
      messageKey,
      messageOrder,
      blockId: block.id,
      blockIndex: block.index,
      blockKind: block.kind,
      fullBlockQuoteText: block.quoteText,
      selectedQuote: selected ?? lineTarget?.quote,
      selectedQuoteStart: selected ? undefined : lineTarget?.quoteStart,
    });
    setSheetEntryId(opened.id);
  }, [agentId, block.id, block.index, block.kind, block.quoteText, lineTarget, messageKey, messageNodeRef, messageOrder, serverId]);

  const handlePointerEnter = (event: PointerEvent) => {
    if (!lineLevel || event.nativeEvent.pointerType === "touch") return;
    pointerInTriggerRef.current = false;
    refreshGutters();
    const point = readPointerClientPoint(event);
    aimAt(point);
    hoverCoordinator.onBlockEnter(block.id, point, getTriggerRect);
  };

  const handlePointerMove = (event: PointerEvent) => {
    if (!lineLevel || event.nativeEvent.pointerType === "touch" || pointerInTriggerRef.current) {
      return;
    }
    if (isInsideAnnotationChrome(event.target)) {
      aimAt(null);
      return;
    }
    const point = readPointerClientPoint(event);
    if (!point) return;
    const targetRect = lineTarget && getTriggerRect();
    // Crossing other sentences on the way to the button keeps the one the pointer set out from.
    if (
      targetRect &&
      aimRef.current &&
      isPointApproachingTarget({ origin: aimRef.current, current: point, targetRect })
    ) {
      cancelDwell();
      dwellTimerRef.current = setTimeout(() => aimAt(point), LINE_DWELL_MS);
    } else {
      aimAt(point);
    }
    hoverCoordinator.onBlockMove(block.id, point, getTriggerRect);
  };

  const handlePointerLeave = (event: PointerEvent) => {
    if (!lineLevel || event.nativeEvent.pointerType === "touch") return;
    pointerInTriggerRef.current = false;
    cancelDwell();
    hoverCoordinator.onBlockLeave(block.id, readPointerClientPoint(event));
  };

  const handleTriggerEnter = useCallback(() => {
    pointerInTriggerRef.current = true;
    cancelDwell();
    hoverCoordinator.onTriggerEnter(block.id);
  }, [block.id, cancelDwell, hoverCoordinator]);

  const handleTriggerLeave = useCallback(() => {
    pointerInTriggerRef.current = false;
    hoverCoordinator.onTriggerLeave(block.id);
  }, [block.id, hoverCoordinator]);

  const markdown = useMemo(() => <Markdown>{block.markdown}</Markdown>, [block.markdown]);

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

  // A line that already has a draft is edited from its own card, so it offers no second trigger.
  const targetHasDraft =
    lineTarget !== null &&
    drafts.some(
      (entry) =>
        entry.quoteText === lineTarget.quote &&
        (entry.quoteStart ?? lineTarget.quoteStart) === lineTarget.quoteStart,
    );
  const showDesktopHoverButton =
    lineLevel &&
    hovered &&
    lineTarget !== null &&
    !targetHasDraft &&
    !hasActiveSelectionPill &&
    !isPointerDragging;
  const showTouchCornerBadge =
    useTouchInteractions && !block.swipeable && !isEditingBlock && !hasDraftNote;

  const editEntry = (id: string) => {
    editExistingAnnotation(serverId, agentId, id);
    setSheetEntryId(id);
  };
  const renderAnnotation = (entry: ChatAnnotationEntry) => {
    const line = locatedLines.get(entry.id);
    // The underline right above already shows the quote, unless several notes share the place.
    const quoteIsVisible =
      line !== undefined && (line.coversBlock || !line.sharesPlace || entry.id === editingId);
    const showQuote = entry.isPartialQuote && !(lineLevel && quoteIsVisible);
    const quotesWholeBlock = line !== undefined && !line.marked;
    if (isSentAnnotation(entry)) {
      return (
        <SentAnnotationRow
          key={entry.id}
          serverId={serverId}
          agentId={agentId}
          entry={entry}
          theme={theme}
          compact={compact}
        />
      );
    }
    const editsElsewhere = EDITS_IN_SHEET && entry.id !== sheetEntryId;
    if (entry.id !== editingId || editsElsewhere) {
      if (!entry.note.trim()) return null;
      return (
        <SavedAnnotationCard
          key={entry.id}
          serverId={serverId}
          agentId={agentId}
          entry={entry}
          quoteLabel={
            showQuote
              ? `「${compactQuotePreview(entry.quoteText, 48)}」`
              : quotesWholeBlock
                ? "整段"
                : null
          }
          theme={theme}
          compact={compact}
          onEdit={() => editEntry(entry.id)}
        />
      );
    }
    const editor = (
      <InlineAnnotationEditor
        key={entry.id}
        serverId={serverId}
        agentId={agentId}
        entry={entry}
        pendingEntries={pendingEntries}
        theme={theme}
        compact={compact}
        useTouchInteractions={useTouchInteractions}
        canSend={canSend}
        hasComposerText={hasComposerText}
        sending={sending}
        lineLevel={lineLevel}
        showQuote={showQuote || EDITS_IN_SHEET}
        quoteLines={EDITS_IN_SHEET ? 3 : 1}
        canQuoteWholeBlock={entry.isPartialQuote && !line?.coversBlock}
        quotesWholeBlock={quotesWholeBlock}
        onSend={onSend}
        onInsertBareQuote={onInsertBareQuote}
      />
    );
    if (!EDITS_IN_SHEET) return editor;
    return (
      <Modal
        key={entry.id}
        title="批注"
        open
        onOpenChange={(open) => {
          if (!open) closeAnnotationEditor(serverId, agentId, entry.id);
        }}
      >
        <Modal.Content contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 12, gap: 0 }}>
          {editor}
        </Modal.Content>
      </Modal>
    );
  };

  const blockInner = (
    <View
      ref={blockRef}
      onPointerEnter={Platform.OS === "web" ? handlePointerEnter : undefined}
      onPointerMove={Platform.OS === "web" ? handlePointerMove : undefined}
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
        gap: highlighted ? 8 : lineLevel ? 6 : 0,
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

      <View ref={proseRef} style={{ width: "100%", minWidth: 0 }}>
        {useTouchInteractions && block.swipeable && !isEditingBlock ? (
          <SwipeableProseBlock
            hasAnnotations={hasDraftNote}
            theme={theme}
            compact={compact}
            onTrigger={openEditorForBlock}
          >
            {markdown}
          </SwipeableProseBlock>
        ) : (
          markdown
        )}
      </View>

      {showDesktopHoverButton ? (
        <DesktopHoverTrigger
          gutterRight={gutterSpace.right}
          clearsCornerButton={
            (block.kind === "code" || block.kind === "quote") && triggerTopRef.current < 32
          }
          initialTop={triggerTopRef.current}
          buttonRef={triggerButtonRef}
          theme={theme}
          compact={compact}
          onTriggerEnter={handleTriggerEnter}
          onTriggerLeave={handleTriggerLeave}
          onPreviewChange={setPreviewing}
          onPress={openEditorForBlock}
        />
      ) : null}

      {[...sentAnnotations, ...drafts].map((entry) =>
        lineLevel ? (
          <View
            key={entry.id}
            ref={(node) => {
              if (node) overlayRefs.current.set(entry.id, node);
              else overlayRefs.current.delete(entry.id);
            }}
          >
            {renderAnnotation(entry)}
          </View>
        ) : (
          renderAnnotation(entry)
        ),
      )}
    </View>
  );

  return <View style={{ marginTop: blockSpacing(block, prevBlock) }}>{blockInner}</View>;
});

// Paseo's native chat slides up as a whole for the keyboard, which can push an inline editor out of
// view. The sheet stays above the keyboard wherever the paragraph is.
const EDITS_IN_SHEET = Platform.OS !== "web";
const NO_ANNOTATIONS: readonly ChatAnnotationEntry[] = [];
const NO_LINES: ReadonlyMap<string, LocatedLine> = new Map();
const LINE_DWELL_MS = 140;
const HOVER_LEAVE_GRACE_MS = 180;
const HOVER_APPROACH_GRACE_MS = 320;

interface ActiveHoverTrack {
  blockId: string;
  lastOrigin: Point2D;
  getTriggerRect: () => RectBox | null;
  inTrigger: boolean;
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

  const [hoveredBlockId, setHoveredBlockId] = useState<string | null>(null);
  const [selectionPill, setSelectionPill] = useState<WebSelectionPillState | null>(null);
  const [isPointerDragging, setIsPointerDragging] = useState(() => isWebPointerDragging());

  const activeHoverRef = useRef<ActiveHoverTrack | null>(null);
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const globalMoveUnsubRef = useRef<(() => void) | null>(null);

  const clearHoverGrace = useCallback(() => {
    if (leaveTimerRef.current !== null) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    globalMoveUnsubRef.current?.();
    globalMoveUnsubRef.current = null;
  }, []);

  const clearHoverState = useCallback(() => {
    clearHoverGrace();
    activeHoverRef.current = null;
    setHoveredBlockId(null);
  }, [clearHoverGrace]);

  useEffect(() => clearHoverGrace, [clearHoverGrace]);

  const useTouchInteractions = usesTouchLayout(layout);

  useEffect(() => {
    if (Platform.OS !== "web" || !enabled) return;
    return subscribeWebPointerDrag(setIsPointerDragging);
  }, [enabled]);

  useEffect(() => {
    if (Platform.OS !== "web" || !enabled || useTouchInteractions) {
      setSelectionPill(null);
      return;
    }
    return subscribeWebSelectionPill(messageRef.current, setSelectionPill);
  }, [enabled, useTouchInteractions]);

  useEffect(() => {
    if (isPointerDragging || selectionPill) {
      clearHoverState();
    }
  }, [clearHoverState, isPointerDragging, selectionPill]);

  const scheduleHoverLeave = useCallback(
    (blockId: string, point: Point2D | null) => {
      const track = activeHoverRef.current;
      if (!track || track.blockId !== blockId) return;
      clearHoverGrace();

      const targetRect = track.getTriggerRect();
      const approaching = Boolean(
        point &&
          targetRect &&
          isPointApproachingTarget({
            origin: track.lastOrigin,
            current: point,
            targetRect,
          }),
      );

      const armTimer = (delayMs: number) => {
        if (leaveTimerRef.current !== null) clearTimeout(leaveTimerRef.current);
        leaveTimerRef.current = setTimeout(() => {
          leaveTimerRef.current = null;
          globalMoveUnsubRef.current?.();
          globalMoveUnsubRef.current = null;
          if (activeHoverRef.current?.blockId === blockId && !activeHoverRef.current.inTrigger) {
            activeHoverRef.current = null;
            setHoveredBlockId((prev) => (prev === blockId ? null : prev));
          }
        }, delayMs);
      };

      armTimer(approaching ? HOVER_APPROACH_GRACE_MS : HOVER_LEAVE_GRACE_MS);

      globalMoveUnsubRef.current = subscribeGlobalPointerMove((move) => {
        if (move.pointerType === "touch") {
          clearHoverState();
          return;
        }
        const current = activeHoverRef.current;
        if (!current || current.blockId !== blockId) {
          clearHoverGrace();
          return;
        }
        if (current.inTrigger) {
          clearHoverGrace();
          return;
        }
        const rect = current.getTriggerRect();
        if (
          rect &&
          isPointApproachingTarget({
            origin: current.lastOrigin,
            current: { x: move.x, y: move.y },
            targetRect: rect,
          })
        ) {
          armTimer(HOVER_APPROACH_GRACE_MS);
        }
      });
    },
    [clearHoverGrace, clearHoverState],
  );

  const enterBlock = useCallback<DesktopHoverCoordinator["onBlockEnter"]>(
    (blockId, point, getTriggerRect) => {
      const prev = activeHoverRef.current;
      if (
        prev &&
        prev.blockId !== blockId &&
        leaveTimerRef.current !== null &&
        point
      ) {
        const prevRect = prev.getTriggerRect();
        if (
          prevRect &&
          isPointApproachingTarget({
            origin: prev.lastOrigin,
            current: point,
            targetRect: prevRect,
          })
        ) {
          return;
        }
      }
      clearHoverGrace();
      activeHoverRef.current = {
        blockId,
        lastOrigin: point ?? { x: 0, y: 0 },
        getTriggerRect,
        inTrigger: false,
      };
      setHoveredBlockId(blockId);
    },
    [clearHoverGrace],
  );

  const hoverCoordinator = useMemo<DesktopHoverCoordinator>(
    () => ({
      onBlockEnter: enterBlock,
      onBlockMove(blockId, point, getTriggerRect) {
        const track = activeHoverRef.current;
        if (track?.blockId !== blockId) {
          enterBlock(blockId, point, getTriggerRect);
        } else if (!track.inTrigger) {
          clearHoverGrace();
          track.lastOrigin = point;
        }
      },
      onBlockLeave(blockId, point) {
        scheduleHoverLeave(blockId, point);
      },
      onTriggerEnter(blockId) {
        const track = activeHoverRef.current;
        if (track && track.blockId === blockId) {
          track.inTrigger = true;
          clearHoverGrace();
        }
      },
      onTriggerLeave(blockId) {
        const track = activeHoverRef.current;
        if (track && track.blockId === blockId) {
          track.inTrigger = false;
        }
      },
    }),
    [clearHoverGrace, enterBlock, scheduleHoverLeave],
  );

  const blocks = useMemo(() => parseChatBlocks(item.data.text), [item.data.text]);
  const sections = useFoldableSections(host.id, useTouchInteractions, blocks);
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

  const selecting = selectionPill !== null;
  const onSelectionChange = embeddedSlot?.onAnnotationSelectionChange;
  useLayoutEffect(() => {
    if (!selecting) return;
    const releasePosition = keepAnnotationInView(messageRef.current, "selection");
    onSelectionChange?.(true);
    return () => {
      releasePosition();
      onSelectionChange?.(false);
    };
  }, [selecting, onSelectionChange]);

  const handleOpenSelectionPill = useCallback(() => {
    if (!selectionPill) return;
    const block = blocks.find((candidate) => candidate.id === selectionPill.blockId);
    if (!block) return;
    const liveSelection = readWebSelectionForBlock(null, messageRef.current);
    const selectedQuote = liveSelection || selectionPill.text;
    const selectedQuoteStart = readSelectionQuoteStart(block.id, messageRef.current);
    clearWebSelection();
    setSelectionPill(null);
    openBlockAnnotationEditor({
      serverId: host.id,
      agentId,
      messageKey,
      messageOrder,
      blockId: block.id,
      blockIndex: block.index,
      blockKind: block.kind,
      fullBlockQuoteText: block.quoteText,
      selectedQuote,
      selectedQuoteStart,
    });
  }, [agentId, blocks, host.id, messageKey, messageOrder, selectionPill]);

  const handleInsertBareQuote = useCallback(
    async (entry: ChatAnnotationEntry) => {
      const formatted = formatBareQuote(resolveOutgoingAnnotationQuote(entry));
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

  const renderBlock = (block: ChatBlock, prevBlock: ChatBlock | undefined) => (
    <AnnotatableBlockRow
      key={block.id}
      block={block}
      prevBlock={prevBlock}
      serverId={host.id}
      agentId={agentId}
      messageKey={messageKey}
      messageOrder={messageOrder}
      messageNodeRef={messageRef}
      annotations={annotationsByBlock.get(block.id) ?? NO_ANNOTATIONS}
      pendingEntries={session.pending}
      editingId={editingId}
      sending={session.sending}
      theme={theme}
      compact={layout.compact}
      hovered={hoveredBlockId === block.id}
      hasActiveSelectionPill={selectionPill !== null}
      isPointerDragging={isPointerDragging}
      useTouchInteractions={useTouchInteractions}
      hoverCoordinator={hoverCoordinator}
      canSend={canSend}
      hasComposerText={hasComposerText}
      onSend={send}
      onInsertBareQuote={handleInsertBareQuote}
    />
  );

  return (
    <View
      ref={messageRef}
      testID="ask-inbox-annotatable-message"
      style={{
        position: "relative",
        paddingVertical: 10,
      }}
    >
      {sections ? (
        <FoldableReply
          foldKey={replyFoldKey(host.id, agentId, item.data.contentHash)}
          sections={sections}
          annotationsByBlock={annotationsByBlock}
          renderBlock={renderBlock}
          theme={theme}
          compact={layout.compact}
        />
      ) : (
        blocks.map((block, index) => renderBlock(block, blocks[index - 1]))
      )}
      {selectionPill ? (
        <SelectionAnnotationPill
          top={selectionPill.top}
          left={selectionPill.left}
          theme={theme}
          compact={layout.compact}
          onPress={handleOpenSelectionPill}
        />
      ) : null}
    </View>
  );
}
