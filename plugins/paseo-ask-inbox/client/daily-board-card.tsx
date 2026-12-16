import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Platform, Pressable, Text, View, type TextInputProps } from "react-native";
import { resolveAnnotationEditorKeyAction } from "../shared/annotation-shortcuts";
import type {
  DailyBoardItem,
  ParsedDailyBoard,
  WebLinkRef,
} from "../shared/daily-board";
import type { LinkedFileRef } from "../shared/types";
import { typeScale } from "./theme";
import {
  attachWebCompositionGuard,
  hasDesktopFinePointer,
  isMacDesktopWeb,
  isTouchPointerWeb,
} from "./web";

export interface DailyBoardViewProps {
  board: ParsedDailyBoard;
  itemFingerprint: string;
  theme: PluginTheme;
  compact: boolean;
  annotations: Readonly<Record<string, string>>;
  editingBlockId: string | null;
  autoFocusBlockId?: string | null;
  canSendReport?: boolean;
  onToggleBlockEditor: (blockId: string) => void;
  onCancelBlockEditor?: (blockId: string) => void;
  onUpdateAnnotation: (blockId: string, text: string) => void;
  onRemoveAnnotation: (blockId: string) => void;
  onSendReport?: () => void;
  onOpenFile: (ref: LinkedFileRef) => void;
}

interface ItemLinksRowProps {
  fileLinks: readonly LinkedFileRef[];
  webLinks: readonly WebLinkRef[];
  theme: PluginTheme;
  onOpenFile: (ref: LinkedFileRef) => void;
}

function ItemLinksRow({ fileLinks, webLinks, theme, onOpenFile }: ItemLinksRowProps) {
  if (fileLinks.length === 0 && webLinks.length === 0) return null;
  const colors = theme.colors;
  const type = typeScale(theme);

  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
      {fileLinks.map((ref) => (
        <Pressable
          key={`file:${ref.path}#${ref.lineStart ?? ""}-${ref.lineEnd ?? ""}`}
          accessibilityRole="button"
          accessibilityLabel={`预览文件 ${ref.label}`}
          onPress={() => onOpenFile(ref)}
          style={({ pressed }) => ({
            minHeight: 26,
            maxWidth: "100%",
            paddingHorizontal: 8,
            paddingVertical: 3,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: pressed ? colors.accent : colors.border,
            backgroundColor: pressed ? colors.surface2 : colors.surface0,
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
          })}
        >
          <Icon name="FileText" size={12} color={colors.accent} />
          <Text
            numberOfLines={1}
            style={{
              color: colors.foreground,
              fontSize: type.caption,
              fontWeight: "500",
              flexShrink: 1,
            }}
          >
            {ref.label}
          </Text>
        </Pressable>
      ))}
      {webLinks.map((ref) => (
        <Pressable
          key={`web:${ref.url}`}
          accessibilityRole="link"
          accessibilityLabel={`打开链接 ${ref.label}`}
          onPress={() => void openExternalUrl(ref.url)}
          style={({ pressed }) => ({
            minHeight: 26,
            maxWidth: "100%",
            paddingHorizontal: 8,
            paddingVertical: 3,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: pressed ? colors.accent : colors.border,
            backgroundColor: pressed ? colors.surface2 : colors.surface0,
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
          })}
        >
          <Icon name="ExternalLink" size={12} color={colors.accent} />
          <Text
            numberOfLines={1}
            style={{
              color: colors.foreground,
              fontSize: type.caption,
              fontWeight: "500",
              flexShrink: 1,
            }}
          >
            {ref.label}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

interface BoardRowProps {
  entry: DailyBoardItem;
  theme: PluginTheme;
  compact: boolean;
  muted?: boolean;
  running?: boolean;
  showDivider: boolean;
  annotations: Readonly<Record<string, string>>;
  editingBlockId: string | null;
  autoFocusBlockId?: string | null;
  canSendReport?: boolean;
  onToggleBlockEditor: (blockId: string) => void;
  onCancelBlockEditor?: (blockId: string) => void;
  onUpdateAnnotation: (blockId: string, text: string) => void;
  onRemoveAnnotation: (blockId: string) => void;
  onSendReport?: () => void;
  onOpenFile: (ref: LinkedFileRef) => void;
}

function BoardRow({
  entry,
  theme,
  compact,
  muted,
  running,
  showDivider,
  annotations,
  editingBlockId,
  autoFocusBlockId,
  canSendReport,
  onToggleBlockEditor,
  onCancelBlockEditor,
  onUpdateAnnotation,
  onRemoveAnnotation,
  onSendReport,
  onOpenFile,
}: BoardRowProps) {
  const colors = theme.colors;
  const type = typeScale(theme);
  const blockId = entry.blockId;
  const noteText = blockId ? (annotations[blockId] ?? "") : "";
  const hasNote = noteText.trim().length > 0;
  const isEditing = Boolean(blockId && editingBlockId === blockId);
  const editorWrapRef = useRef<View>(null);
  const isComposingRef = useRef<() => boolean>(() => false);

  useEffect(() => {
    if (Platform.OS !== "web" || !isEditing) {
      isComposingRef.current = () => false;
      return;
    }
    const guard = attachWebCompositionGuard(editorWrapRef.current);
    isComposingRef.current = guard.isComposing;
    return () => {
      guard.detach();
      isComposingRef.current = () => false;
    };
  }, [isEditing]);

  const desktopShortcutsEnabled =
    Platform.OS === "web" && !compact && !isTouchPointerWeb();
  const editorPlaceholder = desktopShortcutsEnabled
    ? isMacDesktopWeb()
      ? "写下批注…（Enter 完成，Shift+Enter 换行，⌘Enter 发送）"
      : "写下批注…（Enter 完成，Shift+Enter 换行，Ctrl+Enter 发送）"
    : "对这项写下批注、追问或指示…";

  const handleKeyPress: TextInputProps["onKeyPress"] = (event) => {
    if (!blockId) return;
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
      imeComposing: isComposingRef.current(),
      canDirectSend: Boolean(canSendReport && onSendReport),
    });
    if (outcome.preventDefault) event.preventDefault();
    if (outcome.action === "cancel") {
      (onCancelBlockEditor ?? onToggleBlockEditor)(blockId);
    } else if (outcome.action === "finish") {
      onToggleBlockEditor(blockId);
    } else if (outcome.action === "send") {
      onSendReport?.();
    }
  };

  return (
    <View
      style={{
        paddingHorizontal: 14,
        paddingVertical: running ? 9 : 10,
        borderTopWidth: showDivider ? 1 : 0,
        borderTopColor: colors.border,
        backgroundColor: hasNote || isEditing ? colors.surface2 : "transparent",
        gap: 5,
      }}
    >
      <View style={{ gap: 4 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "flex-start", gap: 9 }}>
            {running ? (
              <View
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 4,
                  backgroundColor: colors.accent,
                  marginTop: 7,
                  flexShrink: 0,
                }}
              />
            ) : null}
            <Text
              style={{
                flex: 1,
                minWidth: 0,
                color: muted ? colors.foregroundMuted : colors.foreground,
                fontSize: running ? type.base : type.content,
                lineHeight: type.lineHeight(running ? type.base : type.content, 1.47),
                fontWeight: muted ? "500" : "600",
              }}
            >
              {entry.title}
            </Text>
          </View>

          {blockId ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={hasNote ? "编辑批注" : "批注该项"}
              onPress={() => onToggleBlockEditor(blockId)}
              style={({ pressed }) => ({
                minHeight: 26,
                paddingHorizontal: 7,
                paddingVertical: 3,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: hasNote ? colors.accent : colors.border,
                backgroundColor: pressed ? colors.surface2 : colors.surface0,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                marginTop: 1,
                flexShrink: 0,
              })}
            >
              <Icon
                name="MessageSquarePlus"
                size={11}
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

        {entry.detail || entry.fileLinks.length > 0 || entry.webLinks.length > 0 ? (
          <View style={{ paddingLeft: running ? 16 : 0, gap: 3 }}>
            {entry.detail ? (
              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: type.sm,
                  lineHeight: type.lineHeight(type.sm, 1.45),
                }}
              >
                {entry.detail}
              </Text>
            ) : null}
            <ItemLinksRow
              fileLinks={entry.fileLinks}
              webLinks={entry.webLinks}
              theme={theme}
              onOpenFile={onOpenFile}
            />
          </View>
        ) : null}
      </View>

      {blockId && isEditing ? (
        <View ref={editorWrapRef} style={{ gap: 8, paddingTop: 2 }}>
          <TextInput
            accessibilityLabel="条目批注内容"
            value={noteText}
            onChangeText={(text) => onUpdateAnnotation(blockId, text)}
            onKeyPress={Platform.OS === "web" ? handleKeyPress : undefined}
            placeholder={editorPlaceholder}
            placeholderTextColor={colors.foregroundMuted}
            multiline
            autoFocus={autoFocusBlockId === blockId}
            style={{
              minHeight: 54,
              maxHeight: 140,
              paddingHorizontal: 11,
              paddingVertical: 8,
              borderRadius: 8,
              borderWidth: 1.5,
              borderColor: colors.accent,
              backgroundColor: colors.surface0,
              color: colors.foreground,
              fontSize: type.base,
              lineHeight: type.lineHeight(type.base, 1.45),
            }}
          />
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            {hasNote ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => onRemoveAnnotation(blockId)}
                style={{ minHeight: 28, paddingHorizontal: 8, justifyContent: "center" }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption}}>移除</Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              onPress={() => onToggleBlockEditor(blockId)}
              style={({ pressed }) => ({
                minHeight: 28,
                paddingHorizontal: 11,
                borderRadius: 6,
                backgroundColor: colors.accent,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 4,
                opacity: pressed ? 0.85 : 1,
              })}
            >
              <Text style={{ color: colors.accentForeground, fontSize: type.caption, fontWeight: "600" }}>完成</Text>
              {desktopShortcutsEnabled ? (
                <Text style={{ color: colors.accentForeground, fontSize: type.badge, opacity: 0.72 }}>↵</Text>
              ) : null}
            </Pressable>
          </View>
        </View>
      ) : blockId && hasNote ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => onToggleBlockEditor(blockId)}
          style={{
            paddingHorizontal: 10,
            paddingVertical: 7,
            borderRadius: 7,
            backgroundColor: colors.surface0,
            borderWidth: 1,
            borderColor: colors.border,
            gap: 2,
          }}
        >
          <Text style={{ color: colors.accent, fontSize: type.badge, fontWeight: "600" }}>批注</Text>
          <Text style={{ color: colors.foreground, fontSize: type.sm, lineHeight: type.lineHeight(type.sm, 1.45)}}>{noteText}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

interface MetricPillProps {
  label: string;
  count: number;
  dotColor: string;
  highlight?: boolean;
  theme: PluginTheme;
}

function MetricPill({ label, count, dotColor, highlight, theme }: MetricPillProps) {
  const colors = theme.colors;
  const type = typeScale(theme);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 8,
        backgroundColor: colors.surface0,
        borderWidth: 1,
        borderColor: highlight ? dotColor : colors.border,
      }}
    >
      <View
        style={{
          width: 7,
          height: 7,
          borderRadius: 4,
          backgroundColor: dotColor,
        }}
      />
      <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, fontWeight: "500" }}>{label}</Text>
      <Text
        style={{
          color: highlight ? dotColor : colors.foreground,
          fontSize: type.base,
          fontWeight: "700",
          fontVariant: ["tabular-nums"],
        }}
      >
        {count}
      </Text>
    </View>
  );
}

export function DailyBoardView({
  board,
  itemFingerprint,
  theme,
  compact,
  annotations,
  editingBlockId,
  autoFocusBlockId,
  canSendReport,
  onToggleBlockEditor,
  onCancelBlockEditor,
  onUpdateAnnotation,
  onRemoveAnnotation,
  onSendReport,
  onOpenFile,
}: DailyBoardViewProps) {
  const colors = theme.colors;
  const type = typeScale(theme, compact);
  const hasUnchangedDraft = board.unchangedReminders.some(
    (entry) =>
      Boolean(entry.blockId) &&
      (editingBlockId === entry.blockId || Boolean(annotations[entry.blockId!]?.length)),
  );
  const [oldExpanded, setOldExpanded] = useState(hasUnchangedDraft);
  const [boardWidth, setBoardWidth] = useState(0);

  useEffect(() => {
    setOldExpanded(hasUnchangedDraft);
  }, [itemFingerprint]);

  const stackColumns = compact || (boardWidth > 0 && boardWidth < 580);

  const hasHeadlineRow =
    Boolean(board.headline) ||
    board.headlineFileLinks.length > 0 ||
    board.headlineWebLinks.length > 0;

  return (
    <View
      onLayout={(event) => {
        const nextWidth = Math.round(event.nativeEvent.layout.width);
        if (nextWidth > 0 && nextWidth !== boardWidth) {
          setBoardWidth(nextWidth);
        }
      }}
      style={{ gap: compact ? 10 : 11 }}
    >
      <View
        style={{
          borderRadius: 12,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          paddingHorizontal: 14,
          paddingVertical: 10,
          gap: 7,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 8,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <MetricPill
              label="待你处理"
              count={board.needsYou.length}
              dotColor={board.needsYou.length > 0 ? colors.statusWarning : colors.statusSuccess}
              highlight={board.needsYou.length > 0}
              theme={theme}
            />
            <MetricPill
              label="昨日成果"
              count={board.yesterday.length}
              dotColor={colors.statusSuccess}
              theme={theme}
            />
            <MetricPill
              label="正在跑"
              count={board.running.length}
              dotColor={colors.accent}
              theme={theme}
            />
          </View>

          {board.dateLabel ? (
            <Text
              style={{
                color: colors.foregroundMuted,
                fontSize: type.caption,
                fontWeight: "500",
                fontVariant: ["tabular-nums"],
              }}
            >
              {board.dateLabel}
            </Text>
          ) : null}
        </View>

        {hasHeadlineRow ? (
          <View style={{ gap: 2 }}>
            {board.headline ? (
              <Text style={{ color: colors.foreground, fontSize: type.base, lineHeight: type.lineHeight(type.base, 1.45)}}>
                {board.headline}
              </Text>
            ) : null}
            <ItemLinksRow
              fileLinks={board.headlineFileLinks}
              webLinks={board.headlineWebLinks}
              theme={theme}
              onOpenFile={onOpenFile}
            />
          </View>
        ) : null}
      </View>

      {board.needsYou.length > 0 ? (
        <View
          testID="daily-board-needs-you"
          style={{
            borderRadius: 12,
            borderWidth: 1,
            borderColor: colors.border,
            borderLeftWidth: 3,
            borderLeftColor: colors.statusWarning,
            backgroundColor: colors.surface1,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              paddingHorizontal: 14,
              paddingVertical: 8,
              borderBottomWidth: 1,
              borderBottomColor: colors.border,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
              <Icon name="AlertCircle" size={15} color={colors.statusWarning} />
              <Text style={{ color: colors.foreground, fontSize: type.base, fontWeight: "700" }}>
                待你处理
              </Text>
              <View
                style={{
                  paddingHorizontal: 6,
                  paddingVertical: 1,
                  borderRadius: 99,
                  backgroundColor: colors.surface2,
                }}
              >
                <Text
                  style={{
                    color: colors.statusWarning,
                    fontSize: type.badge,
                    fontWeight: "700",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {board.needsYou.length}
                </Text>
              </View>
            </View>
            <Text style={{ color: colors.foregroundMuted, fontSize: type.badge}}>仅新出现</Text>
          </View>
          {board.needsYou.map((entry, idx) => (
            <BoardRow
              key={entry.id}
              entry={entry}
              theme={theme}
              compact={compact}
              showDivider={idx > 0}
              annotations={annotations}
              editingBlockId={editingBlockId}
              autoFocusBlockId={autoFocusBlockId}
              canSendReport={canSendReport}
              onToggleBlockEditor={onToggleBlockEditor}
              onCancelBlockEditor={onCancelBlockEditor}
              onUpdateAnnotation={onUpdateAnnotation}
              onRemoveAnnotation={onRemoveAnnotation}
              onSendReport={onSendReport}
              onOpenFile={onOpenFile}
            />
          ))}
        </View>
      ) : (
        <View
          testID="daily-board-needs-you-empty"
          style={{
            borderRadius: 12,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            paddingHorizontal: 14,
            paddingVertical: 11,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Icon name="CheckCircle2" size={16} color={colors.statusSuccess} />
            <Text style={{ color: colors.foreground, fontSize: type.base, fontWeight: "600" }}>
              待你处理
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: type.sm}}>
              暂无需要你拍板或动手的新事项
            </Text>
          </View>
        </View>
      )}

      <View
        style={{
          flexDirection: stackColumns ? "column" : "row",
          alignItems: stackColumns ? "stretch" : "flex-start",
          gap: stackColumns ? 10 : 12,
        }}
      >
        <View
          testID="daily-board-yesterday"
          style={{
            flex: stackColumns ? undefined : 1.45,
            minWidth: 0,
            borderRadius: 12,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              paddingHorizontal: 14,
              paddingVertical: 8,
              borderBottomWidth: 1,
              borderBottomColor: colors.border,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
              <Icon name="CheckCircle2" size={15} color={colors.statusSuccess} />
              <Text style={{ color: colors.foreground, fontSize: type.base, fontWeight: "700" }}>
                昨日成果
              </Text>
            </View>
            <Text
              style={{
                color: colors.foregroundMuted,
                fontSize: type.badge,
                fontVariant: ["tabular-nums"],
              }}
            >
              {board.yesterday.length} 项
            </Text>
          </View>
          {board.yesterday.length > 0 ? (
            board.yesterday.map((entry, idx) => (
              <BoardRow
                key={entry.id}
                entry={entry}
                theme={theme}
                compact={compact}
                showDivider={idx > 0}
                annotations={annotations}
                editingBlockId={editingBlockId}
                autoFocusBlockId={autoFocusBlockId}
                canSendReport={canSendReport}
                onToggleBlockEditor={onToggleBlockEditor}
                onCancelBlockEditor={onCancelBlockEditor}
                onUpdateAnnotation={onUpdateAnnotation}
                onRemoveAnnotation={onRemoveAnnotation}
                onSendReport={onSendReport}
                onOpenFile={onOpenFile}
              />
            ))
          ) : (
            <View style={{ paddingHorizontal: 14, paddingVertical: 14 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: type.sm}}>
                近 24 小时暂无新交付成果
              </Text>
            </View>
          )}
        </View>

        <View
          testID="daily-board-running"
          style={{
            flex: stackColumns ? undefined : 1,
            minWidth: 0,
            borderRadius: 12,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              paddingHorizontal: 14,
              paddingVertical: 8,
              borderBottomWidth: 1,
              borderBottomColor: colors.border,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
              <Icon name="Activity" size={15} color={colors.accent} />
              <Text style={{ color: colors.foreground, fontSize: type.base, fontWeight: "700" }}>
                正在跑
              </Text>
            </View>
            <Text
              style={{
                color: colors.foregroundMuted,
                fontSize: type.badge,
                fontVariant: ["tabular-nums"],
              }}
            >
              {board.running.length} 项
            </Text>
          </View>
          {board.running.length > 0 ? (
            board.running.map((entry, idx) => (
              <BoardRow
                key={entry.id}
                entry={entry}
                theme={theme}
                compact={compact}
                running
                showDivider={idx > 0}
                annotations={annotations}
                editingBlockId={editingBlockId}
                autoFocusBlockId={autoFocusBlockId}
                canSendReport={canSendReport}
                onToggleBlockEditor={onToggleBlockEditor}
                onCancelBlockEditor={onCancelBlockEditor}
                onUpdateAnnotation={onUpdateAnnotation}
                onRemoveAnnotation={onRemoveAnnotation}
                onSendReport={onSendReport}
                onOpenFile={onOpenFile}
              />
            ))
          ) : (
            <View style={{ paddingHorizontal: 14, paddingVertical: 14 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: type.sm}}>
                当前无后台在跑任务
              </Text>
            </View>
          )}
        </View>
      </View>

      {board.extraSections.map((section) => {
        const isAlert = /(?:风险|预警|注意|未验证|阻断|失败|异常)/.test(section.title);
        return (
          <View
            key={section.id}
            style={{
              borderRadius: 12,
              borderWidth: 1,
              borderColor: isAlert ? colors.statusWarning : colors.border,
              backgroundColor: colors.surface1,
              overflow: "hidden",
            }}
          >
            <View
              style={{
                paddingHorizontal: 14,
                paddingVertical: 10,
                borderBottomWidth: 1,
                borderBottomColor: colors.border,
                flexDirection: "row",
                alignItems: "center",
                gap: 7,
              }}
            >
              <Icon
                name={isAlert ? "AlertCircle" : "Info"}
                size={15}
                color={isAlert ? colors.statusWarning : colors.foregroundMuted}
              />
              <Text style={{ color: colors.foreground, fontSize: type.base, fontWeight: "700" }}>
                {section.title}
              </Text>
            </View>
            {section.items.map((entry, idx) => (
              <BoardRow
                key={entry.id}
                entry={entry}
                theme={theme}
                compact={compact}
                showDivider={idx > 0}
                annotations={annotations}
                editingBlockId={editingBlockId}
                autoFocusBlockId={autoFocusBlockId}
                canSendReport={canSendReport}
                onToggleBlockEditor={onToggleBlockEditor}
                onCancelBlockEditor={onCancelBlockEditor}
                onUpdateAnnotation={onUpdateAnnotation}
                onRemoveAnnotation={onRemoveAnnotation}
                onSendReport={onSendReport}
                onOpenFile={onOpenFile}
              />
            ))}
          </View>
        );
      })}

      {board.unchangedReminders.length > 0 ? (
        <View
          testID="daily-board-old-reminders"
          style={{
            borderRadius: 12,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            overflow: "hidden",
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={oldExpanded ? "收起旧备忘" : "展开旧备忘"}
            accessibilityState={{ expanded: oldExpanded }}
            onPress={() => setOldExpanded((prev) => !prev)}
            style={({ pressed }) => ({
              minHeight: 38,
              paddingHorizontal: 14,
              paddingVertical: 8,
              backgroundColor: pressed ? colors.surface2 : "transparent",
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            })}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
              <Icon name="Clock" size={14} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foregroundMuted, fontSize: type.sm, fontWeight: "600" }}>
                旧备忘 · {board.unchangedReminders.length} 项无新变化
              </Text>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption}}>
                {oldExpanded ? "收起" : "展开"}
              </Text>
              <Icon
                name={oldExpanded ? "ChevronUp" : "ChevronDown"}
                size={14}
                color={colors.foregroundMuted}
              />
            </View>
          </Pressable>

          {oldExpanded ? (
            <View style={{ borderTopWidth: 1, borderTopColor: colors.border }}>
              {board.unchangedReminders.map((entry, idx) => (
                <BoardRow
                  key={entry.id}
                  entry={entry}
                  theme={theme}
                  compact={compact}
                  muted
                  showDivider={idx > 0}
                  annotations={annotations}
                  editingBlockId={editingBlockId}
                  autoFocusBlockId={autoFocusBlockId}
                  canSendReport={canSendReport}
                  onToggleBlockEditor={onToggleBlockEditor}
                  onCancelBlockEditor={onCancelBlockEditor}
                  onUpdateAnnotation={onUpdateAnnotation}
                  onRemoveAnnotation={onRemoveAnnotation}
                  onSendReport={onSendReport}
                  onOpenFile={onOpenFile}
                />
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
