import type { PluginTheme } from "@getpaseo/plugin";
import {
  Icon,
  Markdown,
  ProviderIcon,
  ScrollView,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View, type TextInputProps } from "react-native";
import { resolveAnnotationEditorKeyAction } from "../shared/annotation-shortcuts";
import { parseDailyBoard } from "../shared/daily-board";
import {
  normalizeReportAnnotations,
  type ReportDraftPayload,
} from "../shared/drafts";
import { extractFileLinks } from "../shared/file-links";
import type { LinkedFileRef, ReportInboxItem } from "../shared/types";
import { DailyBoardView } from "./daily-board-card";
import {
  flushDraft,
  getDraftPayload,
  upsertLocalDraft,
  useItemDraft,
} from "./draft-store";
import { FileLinksBar } from "./file-modal";
import {
  clearOptimisticAnswered,
  markInboxItemAnswered,
  markReportAsRead,
  sendReportAnnotations,
} from "./inbox-data";
import { typeScale } from "./theme";
import {
  attachWebCompositionGuard,
  hasDesktopFinePointer,
  isMacDesktopWeb,
  isTouchPointerWeb,
} from "./web";

function formatReportAge(timestamp: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestamp) / 1000));
  if (diffSec < 60) return "刚刚";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

export interface ReportCardProps {
  item: ReportInboxItem;
  theme: PluginTheme;
  compact: boolean;
  hasNext: boolean;
  onOpenAgent: (item: ReportInboxItem) => void;
  onOpenFile: (ref: LinkedFileRef) => void;
  onHandled: (item: ReportInboxItem) => void;
  onBusyChange: (busy: boolean) => void;
  onSkip: (item: ReportInboxItem) => void;
}

const EMPTY_ANNOTATIONS: Readonly<Record<string, string>> = {};

function readReportPayload(fingerprint: string): ReportDraftPayload {
  return (
    getDraftPayload(fingerprint, "report") ?? {
      kind: "report",
      annotations: {},
      generalNote: "",
      editingBlockId: null,
      displayMode: "board",
    }
  );
}

export function ReportCard({
  item,
  theme,
  compact,
  hasNext,
  onOpenAgent,
  onOpenFile,
  onHandled,
  onBusyChange,
  onSkip,
}: ReportCardProps) {
  const toast = useToast();
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const stored = useItemDraft(item.fingerprint, "report");
  const annotations = stored?.annotations ?? EMPTY_ANNOTATIONS;
  const editingBlockId = stored?.editingBlockId ?? null;
  const generalNote = stored?.generalNote ?? "";
  const displayMode = stored?.displayMode ?? "board";
  const [busy, setBusy] = useState<"sending" | "reading" | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [hoveredBlockId, setHoveredBlockId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const busyRef = useRef(false);
  const justOpenedBlockRef = useRef<string | null>(null);
  const editingBaselineRef = useRef<{ blockId: string; note: string } | null>(null);
  const rawEditorWrapRef = useRef<View>(null);
  const rawEditorComposingRef = useRef<() => boolean>(() => false);
  const generalWrapRef = useRef<View>(null);
  const generalComposingRef = useRef<() => boolean>(() => false);

  useEffect(() => {
    setBusy(null);
    setErrorText(null);
    busyRef.current = false;
    justOpenedBlockRef.current = null;
    editingBaselineRef.current = null;
    const fp = item.fingerprint;
    return () => {
      flushDraft(fp);
    };
  }, [item.fingerprint]);

  useEffect(() => {
    if (Platform.OS !== "web" || !editingBlockId) {
      rawEditorComposingRef.current = () => false;
      return;
    }
    const guard = attachWebCompositionGuard(rawEditorWrapRef.current);
    rawEditorComposingRef.current = guard.isComposing;
    return () => {
      guard.detach();
      rawEditorComposingRef.current = () => false;
    };
  }, [editingBlockId, displayMode]);

  useEffect(() => {
    if (Platform.OS !== "web") return;
    const guard = attachWebCompositionGuard(generalWrapRef.current);
    generalComposingRef.current = guard.isComposing;
    return () => {
      guard.detach();
      generalComposingRef.current = () => false;
    };
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const persistReportDraft = (
    updater: (prev: ReportDraftPayload) => ReportDraftPayload,
    immediate: boolean,
  ) => {
    const prev = readReportPayload(item.fingerprint);
    const next = updater(prev);
    upsertLocalDraft({
      fingerprint: item.fingerprint,
      serverId: item.serverId,
      agentId: item.agentId,
      workspaceId: item.workspaceId,
      payload: {
        kind: "report",
        annotations: normalizeReportAnnotations(next.annotations),
        generalNote: next.generalNote,
        editingBlockId: next.editingBlockId,
        displayMode: next.displayMode,
      },
      immediate,
    });
  };

  const parsedBoard = useMemo(
    () => parseDailyBoard(item.replyText, item.blocks),
    [item.replyText, item.blocks],
  );
  const showBoard = parsedBoard !== null && displayMode === "board";

  const allReportLinks = useMemo(
    () => extractFileLinks(item.replyText),
    [item.replyText],
  );

  const blockFileLinks = useMemo(() => {
    const map = new Map<string, LinkedFileRef[]>();
    for (const block of item.blocks) {
      const links = extractFileLinks(block.markdown);
      if (links.length > 0) map.set(block.id, links);
    }
    return map;
  }, [item.blocks]);

  const annotationCount = useMemo(
    () =>
      Object.values(annotations).filter((value) => value.trim().length > 0).length,
    [annotations],
  );

  const hasOutgoingContent = annotationCount > 0 || generalNote.trim().length > 0;

  const toggleBlockEditor = (blockId: string) => {
    setErrorText(null);
    persistReportDraft((prev) => {
      const nextEditing = prev.editingBlockId === blockId ? null : blockId;
      justOpenedBlockRef.current = nextEditing;
      editingBaselineRef.current = nextEditing
        ? { blockId: nextEditing, note: prev.annotations[nextEditing] ?? "" }
        : null;
      return { ...prev, editingBlockId: nextEditing };
    }, true);
  };

  const updateAnnotation = (blockId: string, text: string) => {
    setErrorText(null);
    persistReportDraft((prev) => {
      const nextAnnotations = { ...prev.annotations };
      if (!text) delete nextAnnotations[blockId];
      else nextAnnotations[blockId] = text;
      return { ...prev, annotations: nextAnnotations };
    }, false);
  };

  const removeAnnotation = (blockId: string) => {
    editingBaselineRef.current = null;
    persistReportDraft((prev) => {
      const nextAnnotations = { ...prev.annotations };
      delete nextAnnotations[blockId];
      return {
        ...prev,
        annotations: nextAnnotations,
        editingBlockId: prev.editingBlockId === blockId ? null : prev.editingBlockId,
      };
    }, true);
  };

  const cancelBlockEditor = (blockId: string) => {
    const baseline =
      editingBaselineRef.current?.blockId === blockId ? editingBaselineRef.current : null;
    editingBaselineRef.current = null;
    persistReportDraft((prev) => {
      const nextAnnotations = { ...prev.annotations };
      if (baseline) {
        if (baseline.note) nextAnnotations[blockId] = baseline.note;
        else delete nextAnnotations[blockId];
      }
      return {
        ...prev,
        annotations: nextAnnotations,
        editingBlockId: prev.editingBlockId === blockId ? null : prev.editingBlockId,
      };
    }, true);
  };

  const setDisplayMode = (mode: "board" | "raw") => {
    persistReportDraft((prev) => ({ ...prev, displayMode: mode }), true);
  };

  const setEditingBlockId = (blockId: string | null) => {
    justOpenedBlockRef.current = blockId;
    persistReportDraft((prev) => {
      editingBaselineRef.current = blockId
        ? { blockId, note: prev.annotations[blockId] ?? "" }
        : null;
      return { ...prev, editingBlockId: blockId };
    }, true);
  };

  const updateGeneralNote = (text: string) => {
    setErrorText(null);
    persistReportDraft((prev) => ({ ...prev, generalNote: text }), false);
  };

  const handleSendAnnotations = async () => {
    if (busyRef.current || !hasOutgoingContent) return;
    busyRef.current = true;
    onBusyChange(true);
    setBusy("sending");
    setErrorText(null);
    try {
      const result = await sendReportAnnotations(item, annotations, generalNote);
      if (result.status === "stale") {
        markInboxItemAnswered(item.fingerprint);
        toast.show(result.message ?? "该汇报已更新", { variant: "info" });
        onHandled(item);
        return;
      }
      markInboxItemAnswered(item.fingerprint);
      toast.show(
        annotationCount > 0
          ? `已发送 ${annotationCount} 处批注给 ${item.agentTitle}`
          : `已发送回复给 ${item.agentTitle}`,
        { variant: "success" },
      );
      onHandled(item);
    } catch (error) {
      clearOptimisticAnswered(item.fingerprint);
      const message = error instanceof Error ? error.message : "发送批注失败";
      setErrorText(message);
      toast.error(message);
    } finally {
      busyRef.current = false;
      setBusy(null);
      onBusyChange(false);
    }
  };

  const handleMarkRead = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    onBusyChange(true);
    setBusy("reading");
    setErrorText(null);
    try {
      const result = await markReportAsRead(item);
      markInboxItemAnswered(item.fingerprint);
      toast.show(
        result.status === "stale"
          ? result.message ?? "该汇报已处理"
          : `已标为已读：${item.agentTitle}`,
        { variant: result.status === "stale" ? "info" : "default" },
      );
      onHandled(item);
    } catch (error) {
      clearOptimisticAnswered(item.fingerprint);
      const message = error instanceof Error ? error.message : "标记已读失败";
      setErrorText(message);
      toast.error(message);
    } finally {
      busyRef.current = false;
      setBusy(null);
      onBusyChange(false);
    }
  };

  const padH = compact ? 14 : 24;
  const desktopShortcutsEnabled =
    Platform.OS === "web" && !compact && !isTouchPointerWeb();
  const blockEditorPlaceholder = desktopShortcutsEnabled
    ? isMacDesktopWeb()
      ? "写下批注…（Enter 完成，Shift+Enter 换行，⌘Enter 发送）"
      : "写下批注…（Enter 完成，Shift+Enter 换行，Ctrl+Enter 发送）"
    : "对这段写下批注、追问或行动要求…";

  const handleRawBlockKeyPress = (blockId: string): TextInputProps["onKeyPress"] => (event) => {
    const key = event.nativeEvent as unknown as {
      key?: string;
      shiftKey?: boolean;
      metaKey?: boolean;
      ctrlKey?: boolean;
      altKey?: boolean;
      isComposing?: boolean;
      keyCode?: number;
      repeat?: boolean;
    };
    const outcome = resolveAnnotationEditorKeyAction(key, {
      allowEnterToFinish: hasDesktopFinePointer(),
      imeComposing: rawEditorComposingRef.current(),
      canDirectSend: hasOutgoingContent && busy === null,
    });
    if (outcome.preventDefault) event.preventDefault();
    if (outcome.action === "cancel") {
      cancelBlockEditor(blockId);
    } else if (outcome.action === "finish") {
      setEditingBlockId(null);
    } else if (outcome.action === "send") {
      void handleSendAnnotations();
    }
  };

  const handleGeneralKeyPress: TextInputProps["onKeyPress"] = (event) => {
    const key = event.nativeEvent as unknown as {
      key?: string;
      shiftKey?: boolean;
      metaKey?: boolean;
      ctrlKey?: boolean;
      altKey?: boolean;
      isComposing?: boolean;
      keyCode?: number;
      repeat?: boolean;
    };
    const outcome = resolveAnnotationEditorKeyAction(key, {
      allowEnterToFinish: hasDesktopFinePointer(),
      imeComposing: generalComposingRef.current(),
      canDirectSend: hasOutgoingContent && busy === null,
      plainEnterBehavior: "newline",
    });
    if (outcome.preventDefault) event.preventDefault();
    if (outcome.action === "send") {
      void handleSendAnnotations();
    }
  };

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
            flexWrap: "wrap",
            gap: 10,
          }}
        >
          <View
            style={{
              flex: 1,
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              minWidth: 160,
            }}
          >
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
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {parsedBoard ? (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface1,
                  padding: 2,
                  gap: 2,
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: displayMode === "board" }}
                  onPress={() => setDisplayMode("board")}
                  style={{
                    minHeight: 28,
                    paddingHorizontal: 8,
                    borderRadius: 6,
                    backgroundColor: displayMode === "board" ? colors.surface2 : "transparent",
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                  }}
                >
                  <Icon
                    name="LayoutGrid"
                    size={12}
                    color={displayMode === "board" ? colors.foreground : colors.foregroundMuted}
                  />
                  <Text
                    style={{
                      color: displayMode === "board" ? colors.foreground : colors.foregroundMuted,
                      fontSize: type.caption,
                      fontWeight: displayMode === "board" ? "600" : "500",
                    }}
                  >
                    看板
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: displayMode === "raw" }}
                  onPress={() => setDisplayMode("raw")}
                  style={{
                    minHeight: 28,
                    paddingHorizontal: 8,
                    borderRadius: 6,
                    backgroundColor: displayMode === "raw" ? colors.surface2 : "transparent",
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                  }}
                >
                  <Icon
                    name="AlignLeft"
                    size={12}
                    color={displayMode === "raw" ? colors.foreground : colors.foregroundMuted}
                  />
                  <Text
                    style={{
                      color: displayMode === "raw" ? colors.foreground : colors.foregroundMuted,
                      fontSize: type.caption,
                      fontWeight: displayMode === "raw" ? "600" : "500",
                    }}
                  >
                    原文
                  </Text>
                </Pressable>
              </View>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="打开原对话"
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
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="标为已读"
              disabled={busy !== null}
              onPress={() => void handleMarkRead()}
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
                opacity: busy !== null ? 0.5 : 1,
              })}
            >
              <Icon name="Check" size={13} color={colors.foreground} />
              <Text style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "500" }}>
                已读
              </Text>
            </Pressable>
          </View>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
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
          <View
            style={{
              paddingHorizontal: 7,
              paddingVertical: 2,
              borderRadius: 5,
              backgroundColor: colors.surface1,
              borderWidth: 1,
              borderColor: colors.border,
            }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "500" }}>
              {item.hostLabel}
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
            <Text style={{ color: colors.accent, fontSize: type.badge, fontWeight: "600" }}>
              {parsedBoard ? "今日看板" : "定时汇报"}
            </Text>
          </View>
          <Text style={{ color: colors.foregroundMuted, fontSize: type.caption}}>
            · {formatReportAge(item.askedAt, nowMs)}
          </Text>
        </View>
      </View>

      <ScrollView
        style={{ flex: 1, minHeight: 0 }}
        contentContainerStyle={{
          paddingHorizontal: padH,
          paddingVertical: showBoard ? (compact ? 12 : 14) : compact ? 14 : 20,
          gap: showBoard ? 10 : 6,
          maxWidth: showBoard ? 960 : 780,
          width: "100%",
          alignSelf: "center",
        }}
      >
        {showBoard && parsedBoard ? (
          <DailyBoardView
            board={parsedBoard}
            itemFingerprint={item.fingerprint}
            theme={theme}
            compact={compact}
            annotations={annotations}
            editingBlockId={editingBlockId}
            autoFocusBlockId={justOpenedBlockRef.current}
            canSendReport={hasOutgoingContent && busy === null}
            onToggleBlockEditor={toggleBlockEditor}
            onCancelBlockEditor={cancelBlockEditor}
            onUpdateAnnotation={updateAnnotation}
            onRemoveAnnotation={removeAnnotation}
            onSendReport={() => void handleSendAnnotations()}
            onOpenFile={onOpenFile}
          />
        ) : (
          <>
            {allReportLinks.length > 0 ? (
              <View
                style={{
                  marginBottom: 8,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface1,
                  paddingHorizontal: 14,
                  paddingVertical: 10,
                  gap: 4,
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, fontWeight: "600" }}>
                  相关文件（点击直接预览）
                </Text>
                <FileLinksBar links={allReportLinks} theme={theme} onOpenFile={onOpenFile} />
              </View>
            ) : null}

            {item.blocks.map((block) => {
              const noteText = annotations[block.id] ?? "";
              const hasNote = noteText.trim().length > 0;
              const isEditing = editingBlockId === block.id;
              const highlighted = hasNote || isEditing;
              const fileLinks = blockFileLinks.get(block.id) ?? [];
              const hideHeadingButton =
                block.kind === "heading" &&
                desktopShortcutsEnabled &&
                !highlighted &&
                hoveredBlockId !== block.id;

              return (
                <View
                  key={block.id}
                  {...(Platform.OS === "web"
                    ? ({
                        onPointerEnter: () => setHoveredBlockId(block.id),
                        onPointerLeave: () =>
                          setHoveredBlockId((prev) => (prev === block.id ? null : prev)),
                      } as Record<string, unknown>)
                    : null)}
                  style={{
                    borderLeftWidth: 3,
                    borderLeftColor: highlighted ? colors.accent : "transparent",
                    backgroundColor: highlighted ? colors.surface1 : "transparent",
                    borderRadius: 8,
                    paddingLeft: 10,
                    paddingRight: 8,
                    paddingVertical: block.kind === "heading" ? 6 : 5,
                    gap: 8,
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "flex-start",
                      justifyContent: "space-between",
                      gap: 12,
                    }}
                  >
                    <View style={{ flex: 1, minWidth: 0, alignItems: "stretch" }}>
                      <Markdown>{block.markdown}</Markdown>
                      <FileLinksBar links={fileLinks} theme={theme} onOpenFile={onOpenFile} />
                    </View>

                    {!hideHeadingButton ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={hasNote ? "编辑该段批注" : "批注该段"}
                        onPress={() => toggleBlockEditor(block.id)}
                        style={({ pressed }) => ({
                          marginTop: 2,
                          minHeight: 28,
                          paddingHorizontal: 8,
                          paddingVertical: 4,
                          borderRadius: 6,
                          backgroundColor: pressed ? colors.surface2 : colors.surface0,
                          borderWidth: 1,
                          borderColor: hasNote ? colors.accent : colors.border,
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 4,
                          flexShrink: 0,
                        })}
                      >
                        <Icon
                          name="MessageSquarePlus"
                          size={12}
                          color={hasNote ? colors.accent : colors.foregroundMuted}
                        />
                        <Text
                          style={{
                            color: hasNote ? colors.accent : colors.foregroundMuted,
                            fontSize: type.badge,
                            fontWeight: "600",
                          }}
                        >
                          {hasNote ? "已批注" : "批注"}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>

                  {isEditing ? (
                    <View ref={rawEditorWrapRef} style={{ gap: 8, paddingBottom: 4 }}>
                      <TextInput
                        accessibilityLabel="段落批注内容"
                        value={noteText}
                        onChangeText={(text) => updateAnnotation(block.id, text)}
                        onKeyPress={Platform.OS === "web" ? handleRawBlockKeyPress(block.id) : undefined}
                        placeholder={blockEditorPlaceholder}
                        placeholderTextColor={colors.foregroundMuted}
                        multiline
                        autoFocus={justOpenedBlockRef.current === block.id}
                        style={{
                          minHeight: 58,
                          maxHeight: 160,
                          paddingHorizontal: 12,
                          paddingVertical: 10,
                          borderRadius: 8,
                          borderWidth: 1.5,
                          borderColor: colors.accent,
                          backgroundColor: colors.surface0,
                          color: colors.foreground,
                          fontSize: type.content,
                          lineHeight: type.lineHeight(type.content, 1.45),
                        }}
                      />
                      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                        {hasNote ? (
                          <Pressable
                            accessibilityRole="button"
                            onPress={() => removeAnnotation(block.id)}
                            style={{
                              minHeight: 30,
                              paddingHorizontal: 10,
                              borderRadius: 6,
                              justifyContent: "center",
                            }}
                          >
                            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption}}>移除批注</Text>
                          </Pressable>
                        ) : null}
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => setEditingBlockId(null)}
                          style={({ pressed }) => ({
                            minHeight: 30,
                            paddingHorizontal: 12,
                            borderRadius: 6,
                            backgroundColor: colors.accent,
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "center",
                            gap: 4,
                            opacity: pressed ? 0.85 : 1,
                          })}
                        >
                          <Text style={{ color: colors.accentForeground, fontSize: type.caption, fontWeight: "600" }}>
                            完成
                          </Text>
                          {desktopShortcutsEnabled ? (
                            <Text style={{ color: colors.accentForeground, fontSize: type.badge, opacity: 0.72 }}>
                              ↵
                            </Text>
                          ) : null}
                        </Pressable>
                      </View>
                    </View>
                  ) : hasNote ? (
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setEditingBlockId(block.id)}
                      style={{
                        paddingHorizontal: 12,
                        paddingVertical: 8,
                        borderRadius: 8,
                        backgroundColor: colors.surface0,
                        borderWidth: 1,
                        borderColor: colors.border,
                        gap: 3,
                      }}
                    >
                      <Text style={{ color: colors.accent, fontSize: type.caption, fontWeight: "600" }}>
                        批注
                      </Text>
                      <Text style={{ color: colors.foreground, fontSize: type.content, lineHeight: type.lineHeight(type.content, 1.45)}}>
                        {noteText}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              );
            })}
          </>
        )}

        <View ref={generalWrapRef} style={{ marginTop: 14, gap: 6 }}>
          <TextInput
            accessibilityLabel="整体追问或补充说明"
            value={generalNote}
            onChangeText={updateGeneralNote}
            onKeyPress={Platform.OS === "web" ? handleGeneralKeyPress : undefined}
            placeholder={
              showBoard
                ? "补充追问或指示（可选，也可点条目右侧「批注」）…"
                : "整体补充追问或指示（可选，也可只点选上方段落写批注）…"
            }
            placeholderTextColor={colors.foregroundMuted}
            multiline
            style={{
              minHeight: 50,
              maxHeight: 160,
              paddingHorizontal: 14,
              paddingVertical: 11,
              borderRadius: 10,
              borderWidth: generalNote.trim() ? 1.5 : 1,
              borderColor: generalNote.trim() ? colors.accent : colors.border,
              backgroundColor: colors.surface1,
              color: colors.foreground,
              fontSize: type.lg,
              lineHeight: type.lineHeight(type.lg, 1.5),
            }}
          />
        </View>

        {errorText ? (
          <View
            style={{
              marginTop: 8,
              padding: 12,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.statusDanger,
              backgroundColor: colors.surface1,
            }}
          >
            <Text style={{ color: colors.statusDanger, fontSize: type.base, lineHeight: type.lineHeight(type.base, 1.45)}}>
              {errorText}
            </Text>
          </View>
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
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text
            numberOfLines={1}
            style={{
              color: hasOutgoingContent ? colors.foreground : colors.foregroundMuted,
              fontSize: type.base,
              fontWeight: hasOutgoingContent ? "500" : "400",
            }}
          >
            {busy === "sending"
              ? "正在发送批注…"
              : busy === "reading"
                ? "正在标记已读…"
                : annotationCount > 0
                  ? `已批注 ${annotationCount} 处${generalNote.trim() ? " + 补充说明" : ""}`
                  : generalNote.trim()
                    ? "已填写补充回复"
                    : "点右侧「批注」写意见"}
          </Text>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {hasNext ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="跳过到下一条"
              disabled={busy !== null}
              onPress={() => onSkip(item)}
              style={({ pressed }) => ({
                minHeight: 40,
                paddingHorizontal: 12,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: pressed ? colors.surface2 : colors.surface0,
                justifyContent: "center",
                opacity: busy !== null ? 0.5 : 1,
              })}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: type.base, fontWeight: "500" }}>
                跳过
              </Text>
            </Pressable>
          ) : null}

          {hasOutgoingContent ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="发送批注"
              disabled={busy !== null}
              onPress={() => void handleSendAnnotations()}
              style={({ pressed }) => ({
                minHeight: 40,
                paddingHorizontal: 16,
                borderRadius: 8,
                backgroundColor: colors.accent,
                justifyContent: "center",
                alignItems: "center",
                flexDirection: "row",
                gap: 6,
                opacity: busy !== null ? 0.5 : pressed ? 0.85 : 1,
              })}
            >
              <Icon name="Send" size={14} color={colors.accentForeground} />
              <Text style={{ color: colors.accentForeground, fontSize: type.base, fontWeight: "600" }}>
                {annotationCount > 0 ? `发送批注 (${annotationCount})` : "发送回复"}
              </Text>
            </Pressable>
          ) : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={hasNext ? "标为已读并下一条" : "标为已读"}
              disabled={busy !== null}
              onPress={() => void handleMarkRead()}
              style={({ pressed }) => ({
                minHeight: 40,
                paddingHorizontal: 16,
                borderRadius: 8,
                backgroundColor: colors.accent,
                justifyContent: "center",
                alignItems: "center",
                flexDirection: "row",
                gap: 6,
                opacity: busy !== null ? 0.5 : pressed ? 0.85 : 1,
              })}
            >
              <Icon name="Check" size={14} color={colors.accentForeground} />
              <Text style={{ color: colors.accentForeground, fontSize: type.base, fontWeight: "600" }}>
                {hasNext ? "已读并下一条" : "标为已读"}
              </Text>
            </Pressable>
          )}
        </View>
      </View>
    </View>
  );
}
