import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Loading, Markdown, Modal } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { extractFileLinks } from "../shared/file-links";
import type { LinkedFileRef } from "../shared/types";
import { useReadLinkedFile } from "./rpc-bridge";
import { typeScale } from "./theme";

export interface FilePreviewTarget {
  ref: LinkedFileRef;
  serverId: string;
  agentId: string;
  agentTitle: string;
}

export interface FileLinksBarProps {
  links: readonly LinkedFileRef[];
  theme: PluginTheme;
  onOpenFile: (ref: LinkedFileRef) => void;
}

export function FileLinksBar({ links, theme, onOpenFile }: FileLinksBarProps) {
  if (links.length === 0) return null;
  const colors = theme.colors;
  const type = typeScale(theme);

  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        gap: 6,
        marginTop: 6,
      }}
    >
      {links.map((ref) => (
        <Pressable
          key={`${ref.path}#${ref.lineStart ?? ""}-${ref.lineEnd ?? ""}`}
          accessibilityRole="button"
          accessibilityLabel={`打开文件 ${ref.label}`}
          onPress={() => onOpenFile(ref)}
          style={({ pressed }) => ({
            minHeight: 30,
            maxWidth: "100%",
            paddingHorizontal: 10,
            paddingVertical: 5,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: pressed ? colors.accent : colors.border,
            backgroundColor: pressed ? colors.surface2 : colors.surface1,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
          })}
        >
          <Icon name="FileText" size={13} color={colors.accent} />
          <Text
            numberOfLines={1}
            style={{
              color: colors.foreground,
              fontSize: type.sm,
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

export interface FilePreviewModalProps {
  target: FilePreviewTarget | null;
  theme: PluginTheme;
  onClose: () => void;
  onOpenFile: (ref: LinkedFileRef) => void;
  onOpenAgent: (serverId: string, agentId: string) => void;
}

export function stripFrontmatter(markdown: string): string {
  if (!markdown.startsWith("---\n") && !markdown.startsWith("---\r\n")) return markdown;
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(markdown);
  return match ? markdown.slice(match[0].length) : markdown;
}

export function buildCodeFence(content: string, language: string): string {
  const longest = (content.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 2);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${content}\n${fence}`;
}

export function FilePreviewModal({
  target,
  theme,
  onClose,
  onOpenFile,
  onOpenAgent,
}: FilePreviewModalProps) {
  const colors = theme.colors;
  const type = typeScale(theme);
  const readLinkedFile = useReadLinkedFile();

  const query = useQuery({
    queryKey: [
      "paseo-ask-inbox",
      "file-preview",
      target?.serverId ?? "",
      target?.ref.path ?? "",
      target?.ref.lineStart ?? 0,
      target?.ref.lineEnd ?? 0,
    ],
    enabled: Boolean(target),
    staleTime: 15_000,
    queryFn: async () => {
      if (!target) throw new Error("未选择文件");
      return readLinkedFile(target.serverId, {
        path: target.ref.path,
        ...(target.ref.lineStart !== undefined ? { lineStart: target.ref.lineStart } : {}),
        ...(target.ref.lineEnd !== undefined ? { lineEnd: target.ref.lineEnd } : {}),
      });
    },
  });

  const renderedMarkdown = useMemo(() => {
    const data = query.data;
    if (!data?.ok) return "";
    if (data.language === "markdown") {
      return stripFrontmatter(data.content);
    }
    return buildCodeFence(data.content, data.language);
  }, [query.data]);

  const nestedLinks = useMemo(() => {
    const data = query.data;
    if (!data?.ok || data.language !== "markdown") return [];
    return extractFileLinks(data.content).filter((ref) => ref.path !== target?.ref.path);
  }, [query.data, target?.ref.path]);

  const modalTitle = query.data?.ok
    ? query.data.title
    : target?.ref.label ?? "文件预览";

  if (!target) return null;

  return (
    <Modal
      open
      title={modalTitle}
      icon={<Icon name="FileText" size={18} color={colors.foregroundMuted} />}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Modal.Content contentContainerStyle={{ paddingHorizontal: 20, paddingVertical: 16, gap: 14 }}>
        {target ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: 8,
              paddingBottom: 10,
              borderBottomWidth: 1,
              borderBottomColor: colors.border,
            }}
          >
            <View style={{ flex: 1, minWidth: 160, gap: 2 }}>
              <Text
                numberOfLines={1}
                selectable
                style={{ color: colors.foregroundMuted, fontSize: type.caption }}
              >
                {query.data?.ok ? query.data.relativePath : target.ref.path}
              </Text>
              <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                {target.ref.lineStart !== undefined ? (
                  <Text style={{ color: colors.accent, fontSize: type.caption, fontWeight: "600" }}>
                    {target.ref.lineEnd && target.ref.lineEnd !== target.ref.lineStart
                      ? `引用第 ${target.ref.lineStart}–${target.ref.lineEnd} 行`
                      : `引用第 ${target.ref.lineStart} 行`}
                  </Text>
                ) : null}
                {query.data?.ok && query.data.truncated ? (
                  <Text style={{ color: colors.statusWarning, fontSize: type.caption }}>
                    内容超过 256 KB，已截断显示
                  </Text>
                ) : null}
              </View>
            </View>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="打开原对话"
              onPress={() => {
                onClose();
                onOpenAgent(target.serverId, target.agentId);
              }}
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
              <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "500" }}>
                打开原对话
              </Text>
            </Pressable>
          </View>
        ) : null}

        {query.isPending ? (
          <View style={{ paddingVertical: 40, alignItems: "center", justifyContent: "center" }}>
            <Loading />
          </View>
        ) : query.isError ? (
          <View style={{ paddingVertical: 20, gap: 10 }}>
            <Text style={{ color: colors.statusDanger, fontSize: type.content, lineHeight: type.lineHeight(type.content) }}>
              {query.error instanceof Error ? query.error.message : "读取文件失败"}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => void query.refetch()}
              style={{
                alignSelf: "flex-start",
                minHeight: 34,
                paddingHorizontal: 12,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface1,
                justifyContent: "center",
              }}
            >
              <Text style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "500" }}>重试</Text>
            </Pressable>
          </View>
        ) : query.data && !query.data.ok ? (
          <View style={{ paddingVertical: 20, gap: 8 }}>
            <Text style={{ color: colors.statusWarning, fontSize: type.content, lineHeight: type.lineHeight(type.content) }}>
              {query.data.error ?? "无法预览该文件"}
            </Text>
            <Text selectable style={{ color: colors.foregroundMuted, fontSize: type.sm }}>
              {query.data.path}
            </Text>
          </View>
        ) : query.data?.ok ? (
          <View style={{ alignItems: "stretch", gap: 14 }}>
            <View style={{ alignItems: "stretch" }}>
              <Markdown>{renderedMarkdown}</Markdown>
            </View>
            {nestedLinks.length > 0 ? (
              <View
                style={{
                  paddingTop: 10,
                  borderTopWidth: 1,
                  borderTopColor: colors.border,
                  gap: 6,
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, fontWeight: "600" }}>
                  文档内文件链接
                </Text>
                <FileLinksBar links={nestedLinks} theme={theme} onOpenFile={onOpenFile} />
              </View>
            ) : null}
          </View>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}
