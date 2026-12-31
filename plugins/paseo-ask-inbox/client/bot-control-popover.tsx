import type {
  PluginComposerPillPopoverProps,
  PluginPopoverProps,
} from "@getpaseo/plugin/client";
import { getPaseoClient, useAgent } from "@getpaseo/plugin/client";
import { Icon, Loading, Markdown, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState, type ComponentType, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type { ResolvedCrossHostBot } from "../shared/bot-ownership";
import { formatContextualTimestamp } from "../shared/time-buckets";
import { BotActionButton, BotNote, MONO_FONT, RevealIconButton, type BotControlTheme } from "./bot-controls";
import { useCrossHostBots } from "./bot-data";
import { agentRefFor, botThreadKind } from "./bot-hooks";
import {
  createAndOpenBotTopic,
  errorText,
  hostNavigationSurface,
  openBotAgent,
  openBotMain,
  rotateAndOpenBotMain,
  type BotNavigationSurface,
} from "./bot-navigation";
import { BotPortrait } from "./bot-portrait";
import { BotSettingsEditor } from "./bot-settings-form";
import { buildCodeFence, stripFrontmatter } from "./file-modal";
import { archiveBotTopicOnHost, readBotRuleFileOnHost } from "./rpc-bridge";
import { typeScale } from "./theme";

const TABS = [
  { key: "threads", label: "话题" },
  { key: "rules", label: "规则" },
  { key: "settings", label: "设置" },
] as const;

type BotPanelTab = (typeof TABS)[number]["key"];

/** A topic is first titled `<Bot> · 旁路话题`. The Bot is already named beside it. */
export function topicTitle(title: string | null | undefined, botName: string): string {
  const trimmed = title?.trim() ?? "";
  const prefix = `${botName} · `;
  return (trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed) || "旁路话题";
}

/** AGENTS.md of the Bot's own directory can be read without being listed as a rule file. */
export function botRulePaths(ruleFiles: readonly string[], workspaceDir: string): string[] {
  const directory = workspaceDir.replace(/[\\/]+$/, "");
  if (!directory) return [...ruleFiles];
  const shortcut = `${directory}${directory.includes("\\") ? "\\" : "/"}AGENTS.md`;
  return ruleFiles.includes(shortcut) ? [...ruleFiles] : [...ruleFiles, shortcut];
}

function useAgentRef(serverId: string, agentId: string) {
  return useMemo(() => agentRefFor(serverId, agentId), [serverId, agentId]);
}

function ThreadRow({
  title,
  time,
  current,
  running,
  unread,
  onPress,
  trailing,
  testID,
  theme,
  compact,
}: BotControlTheme & {
  readonly title: string;
  readonly time: string;
  readonly current: boolean;
  readonly running: boolean;
  readonly unread: "failed" | "unread" | null;
  readonly onPress: () => void;
  readonly trailing?: (revealed: boolean) => ReactNode;
  readonly testID?: string;
}) {
  const { colors } = theme;
  const type = typeScale(theme, compact);
  const [hovered, setHovered] = useState(false);
  const state = unread === "failed" ? "出错" : running ? "运行中" : unread ? "未读" : null;
  const dot =
    unread === "failed" ? colors.statusDanger : running ? colors.statusSuccess : colors.accent;
  return (
    <View
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      style={{
        minHeight: compact ? 48 : 36,
        borderRadius: 8,
        flexDirection: "row",
        alignItems: "center",
        backgroundColor: current || hovered ? colors.surface2 : "transparent",
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${title}${state ? `，${state}` : ""}${current ? "，当前" : ""}`}
        testID={testID}
        onPress={onPress}
        style={{
          flex: 1,
          minWidth: 0,
          minHeight: compact ? 48 : 36,
          paddingHorizontal: 8,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        }}
      >
        <View style={{ width: 14, alignItems: "center" }}>
          {state ? (
            <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: dot }} />
          ) : current ? (
            <Icon name="Check" size={14} color={colors.foreground} />
          ) : null}
        </View>
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            color: colors.foreground,
            fontSize: type.base,
            fontWeight: current || unread ? "600" : "400",
          }}
        >
          {title}
        </Text>
        {time ? (
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: type.caption,
              fontVariant: ["tabular-nums"],
            }}
          >
            {time}
          </Text>
        ) : null}
      </Pressable>
      {trailing?.(hovered)}
    </View>
  );
}

interface AgentThreadRowProps extends BotControlTheme {
  readonly entry: ResolvedCrossHostBot;
  readonly agentId: string;
  readonly current: boolean;
  readonly onOpen: (agentId: string) => void;
  readonly trailing?: (revealed: boolean) => ReactNode;
}

function LiveThreadRow({ entry, agentId, current, onOpen, trailing, ...shared }: AgentThreadRowProps) {
  const agent = useAgent(useAgentRef(entry.serverId, agentId));
  const unread = entry.bot.unreadByAgent[agentId];
  const running = agent?.status === "running" || agent?.status === "initializing";
  return (
    <ThreadRow
      title={agentId === entry.bot.mainAgentId ? "主会话" : topicTitle(agent?.title, entry.bot.name)}
      time={agent ? formatContextualTimestamp(Date.parse(agent.lastActivityAt), Date.now(), { compact: true }) : ""}
      current={current}
      running={running}
      unread={unread ? (unread.failed && !running ? "failed" : "unread") : null}
      onPress={() => onOpen(agentId)}
      trailing={trailing}
      testID={`bot-thread-${agentId}`}
      {...shared}
    />
  );
}

/** Archived sessions drop out of the live list, so their titles are read from the host. */
function HistoryThreadRow({ entry, agentId, current, onOpen, ...shared }: AgentThreadRowProps) {
  const live = useAgent(useAgentRef(entry.serverId, agentId));
  const archived = useQuery({
    queryKey: ["paseo-ask-inbox", "bot-history", entry.serverId, agentId],
    enabled: !live && entry.online,
    staleTime: Infinity,
    queryFn: async () => {
      const found = (await getPaseoClient(entry.serverId)?.agents.ref(agentId).refresh())?.agent;
      return found ? { title: found.title, lastActivityAt: found.updatedAt } : null;
    },
  });
  const agent = live ?? archived.data;
  const title = agent?.title?.trim();
  return (
    <ThreadRow
      title={title && title !== entry.bot.name ? topicTitle(title, entry.bot.name) : "主会话"}
      time={
        agent?.lastActivityAt
          ? formatContextualTimestamp(Date.parse(agent.lastActivityAt), Date.now(), { compact: true })
          : ""
      }
      current={current}
      running={false}
      unread={null}
      onPress={() => onOpen(agentId)}
      testID={`bot-history-${agentId}`}
      {...shared}
    />
  );
}

interface BotTabProps extends BotControlTheme {
  readonly entry: ResolvedCrossHostBot;
  readonly surface: BotNavigationSurface;
  readonly activeAgentId: string | null;
  readonly onClose: () => void;
}

function ThreadsTab({ entry, surface, activeAgentId, onClose, theme, compact }: BotTabProps) {
  const { bot, serverId, canMutate } = entry;
  const { colors } = theme;
  const type = typeScale(theme, compact);
  const shared = { theme, compact };
  const toast = useToast();
  const [historyOpen, setHistoryOpen] = useState(
    () => activeAgentId !== null && botThreadKind(bot, activeAgentId) === "history",
  );
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [archivingId, setArchivingId] = useState<string | null>(null);
  const mainStatus = useAgent(
    useAgentRef(serverId, bot.mainAgentId ?? ""),
    (agent) => agent.status,
  );
  const mainRunning = mainStatus === "running" || mainStatus === "initializing";

  const open = (agentId: string) => {
    onClose();
    void openBotAgent(entry, agentId, surface);
  };
  const openMain = () => {
    onClose();
    void openBotMain(entry, surface);
  };
  const rotate = () => {
    if (mainRunning && !confirmRotate) {
      setConfirmRotate(true);
      return;
    }
    onClose();
    void rotateAndOpenBotMain(entry, surface);
  };
  const createTopic = () => {
    onClose();
    void createAndOpenBotTopic(entry, surface);
  };
  const archiveTopic = async (agentId: string) => {
    setArchivingId(agentId);
    try {
      const result = await archiveBotTopicOnHost(serverId, bot.id, agentId);
      if (!result.ok) throw new Error(result.error || "归档失败");
    } catch (error) {
      toast.error(errorText(error, "归档失败"));
    } finally {
      setArchivingId(null);
    }
  };
  const rotateButton = (
    <BotActionButton
      icon="SquarePen"
      label="换新会话"
      disabled={!canMutate}
      onPress={rotate}
      testID="bot-rotate-main"
      {...shared}
    />
  );

  return (
    <View style={{ gap: 2 }}>
      {bot.mainAgentId ? (
        <LiveThreadRow
          entry={entry}
          agentId={bot.mainAgentId}
          current={activeAgentId === bot.mainAgentId}
          onOpen={openMain}
          trailing={() => rotateButton}
          {...shared}
        />
      ) : (
        <ThreadRow
          title="主会话"
          time=""
          current={false}
          running={false}
          unread={null}
          onPress={openMain}
          {...shared}
        />
      )}
      {confirmRotate ? (
        <View
          style={{
            paddingLeft: 30,
            paddingRight: 4,
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
          }}
        >
          <View style={{ flex: 1 }}>
            <BotNote {...shared}>主会话还在运行，换新会停下它。</BotNote>
          </View>
          <BotActionButton label="仍要换新" tone="danger" onPress={rotate} {...shared} />
          <BotActionButton label="取消" tone="muted" onPress={() => setConfirmRotate(false)} {...shared} />
        </View>
      ) : null}

      <View
        style={{
          minHeight: compact ? 44 : 32,
          marginTop: 6,
          paddingLeft: 8,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, fontWeight: "600" }}>
          旁路话题
        </Text>
        <BotActionButton
          icon="Plus"
          label="新话题"
          disabled={!canMutate}
          onPress={createTopic}
          testID="bot-create-topic"
          {...shared}
        />
      </View>
      {bot.sideTopicAgentIds.length === 0 ? (
        <View style={{ paddingHorizontal: 8, paddingBottom: 6 }}>
          <BotNote {...shared}>另起一件事时开新话题，会打开独立标签页。</BotNote>
        </View>
      ) : (
        bot.sideTopicAgentIds.map((agentId) => (
          <LiveThreadRow
            key={agentId}
            entry={entry}
            agentId={agentId}
            current={activeAgentId === agentId}
            onOpen={open}
            trailing={(revealed) =>
              canMutate ? (
                <RevealIconButton
                  icon="Archive"
                  label="归档话题"
                  revealed={revealed || archivingId === agentId}
                  onPress={() => {
                    if (archivingId === null) void archiveTopic(agentId);
                  }}
                  testID={`bot-topic-archive-${agentId}`}
                  {...shared}
                />
              ) : null
            }
            {...shared}
          />
        ))
      )}

      {bot.historyAgentIds.length > 0 ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${historyOpen ? "收起" : "展开"}历史，共 ${bot.historyAgentIds.length} 个会话`}
            accessibilityState={{ expanded: historyOpen }}
            testID="bot-history-toggle"
            onPress={() => setHistoryOpen(!historyOpen)}
            style={({ pressed }) => ({
              minHeight: compact ? 44 : 32,
              marginTop: 4,
              paddingHorizontal: 8,
              borderRadius: 8,
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              backgroundColor: pressed ? colors.surface2 : "transparent",
            })}
          >
            <Icon
              name={historyOpen ? "ChevronDown" : "ChevronRight"}
              size={14}
              color={colors.foregroundMuted}
            />
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, fontWeight: "600" }}>
              历史 {bot.historyAgentIds.length}
            </Text>
          </Pressable>
          {historyOpen
            ? bot.historyAgentIds.map((agentId) => (
                <HistoryThreadRow
                  key={agentId}
                  entry={entry}
                  agentId={agentId}
                  current={activeAgentId === agentId}
                  onOpen={open}
                  {...shared}
                />
              ))
            : null}
        </>
      ) : null}
    </View>
  );
}

function RulesTab({
  entry,
  onAddRule,
  theme,
  compact,
}: BotControlTheme & { readonly entry: ResolvedCrossHostBot; readonly onAddRule: () => void }) {
  const { bot, serverId } = entry;
  const { colors } = theme;
  const type = typeScale(theme, compact);
  const shared = { theme, compact };
  const paths = botRulePaths(bot.ruleFiles, bot.effectiveWorkspaceDir);
  const [picked, setPicked] = useState<string | null>(null);
  const path = picked && paths.includes(picked) ? picked : (paths[0] ?? null);
  const preview = useQuery({
    queryKey: ["paseo-ask-inbox", "bot-rule", serverId, bot.id, path],
    enabled: path !== null && entry.online,
    staleTime: 15_000,
    queryFn: () => readBotRuleFileOnHost(serverId, bot.id, path!),
  });
  const file = preview.data;

  return (
    <View style={{ gap: 8 }}>
      <View
        style={{
          minHeight: compact ? 40 : 28,
          paddingHorizontal: 8,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        }}
      >
        <Icon name="Folder" size={14} color={colors.foregroundMuted} />
        <Text
          selectable
          numberOfLines={1}
          ellipsizeMode="middle"
          accessibilityLabel={`工作目录 ${bot.effectiveWorkspaceDir}`}
          style={{ flex: 1, color: colors.foreground, fontSize: type.caption, fontFamily: MONO_FONT }}
        >
          {bot.effectiveWorkspaceDir || "专属目录"}
        </Text>
      </View>

      <View style={{ paddingHorizontal: 4, flexDirection: "row", flexWrap: "wrap", gap: 2 }}>
        {paths.map((entryPath) => {
          const selected = entryPath === path;
          return (
            <Pressable
              key={entryPath}
              accessibilityRole="button"
              accessibilityLabel={`查看规则文件 ${entryPath}`}
              accessibilityState={{ selected }}
              onPress={() => setPicked(entryPath)}
              style={({ pressed }) => ({
                minHeight: compact ? 44 : 28,
                maxWidth: "100%",
                paddingHorizontal: 9,
                borderRadius: 7,
                justifyContent: "center",
                backgroundColor: selected || pressed ? colors.surface2 : "transparent",
              })}
            >
              <Text
                numberOfLines={1}
                style={{
                  color: selected ? colors.foreground : colors.foregroundMuted,
                  fontSize: type.caption,
                  fontWeight: selected ? "600" : "400",
                  fontFamily: MONO_FONT,
                }}
              >
                {entryPath.split(/[\\/]/).pop()}
              </Text>
            </Pressable>
          );
        })}
        {bot.ruleFiles.length === 0 ? (
          <BotActionButton icon="Plus" label="添加规则文件" onPress={onAddRule} {...shared} />
        ) : null}
      </View>

      {path ? (
        <View
          testID="bot-rule-preview"
          style={{
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: 8,
            backgroundColor: colors.surface0,
            paddingHorizontal: 14,
            paddingVertical: 12,
            gap: 8,
          }}
        >
          {!entry.online ? (
            <BotNote {...shared}>{entry.hostLabel} 未连接，暂时读不到文件</BotNote>
          ) : preview.isPending ? (
            <View style={{ height: 96 }}>
              <Loading />
            </View>
          ) : file?.ok ? (
            <>
              {file.truncated ? <BotNote {...shared}>文件较大，只显示前一部分</BotNote> : null}
              {file.content.trim() ? (
                <Markdown>
                  {file.language === "markdown"
                    ? stripFrontmatter(file.content)
                    : buildCodeFence(file.content, file.language)}
                </Markdown>
              ) : (
                <BotNote {...shared}>这是空文件</BotNote>
              )}
            </>
          ) : (
            <>
              <BotNote {...shared}>
                {file?.error ?? errorText(preview.error, "读取规则文件失败")}
              </BotNote>
              <View style={{ flexDirection: "row" }}>
                <BotActionButton label="重试" onPress={() => void preview.refetch()} {...shared} />
              </View>
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}

export interface BotControlPanelProps extends BotControlTheme {
  readonly botKey: string;
  readonly surface: BotNavigationSurface;
  readonly activeAgentId: string | null;
  readonly onClose: () => void;
  /** Off where the surrounding sheet already names the Bot. */
  readonly showIdentity?: boolean;
}

export function BotControlPanel({
  botKey,
  surface,
  activeAgentId,
  onClose,
  showIdentity = true,
  theme,
  compact,
}: BotControlPanelProps) {
  const { colors } = theme;
  const type = typeScale(theme, compact);
  const entry = useCrossHostBots().bots.find((candidate) => candidate.key === botKey);
  const [tab, setTab] = useState<BotPanelTab>("threads");
  const gone = !entry;
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);
  if (!entry) return null;
  const shared = { theme, compact };

  return (
    <View
      testID="bot-control-panel"
      style={{ flex: 1, minHeight: compact ? 320 : 0, width: compact ? "100%" : 380 }}
    >
      <View
        style={{
          paddingTop: 10,
          paddingBottom: 6,
          paddingLeft: showIdentity ? 14 : 8,
          paddingRight: 10,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        }}
      >
        {showIdentity ? (
          <>
            <BotPortrait portrait={entry.bot.portrait} color={entry.bot.color} size={18} theme={theme} />
            <Text
              numberOfLines={1}
              style={{ flex: 1, color: colors.foreground, fontSize: type.base, fontWeight: "600" }}
            >
              {entry.bot.name}
            </Text>
          </>
        ) : null}
        <View
          accessibilityRole="tablist"
          style={{ flexDirection: "row", gap: 2, flex: showIdentity ? undefined : 1 }}
        >
          {TABS.map(({ key, label }) => {
            const selected = tab === key;
            return (
              <Pressable
                key={key}
                accessibilityRole="tab"
                accessibilityLabel={label}
                accessibilityState={{ selected }}
                testID={`bot-panel-tab-${key}`}
                onPress={() => setTab(key)}
                style={({ pressed }) => ({
                  flex: showIdentity ? undefined : 1,
                  minHeight: compact ? 44 : 28,
                  paddingHorizontal: 10,
                  borderRadius: 7,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: selected || pressed ? colors.surface2 : "transparent",
                })}
              >
                <Text
                  style={{
                    color: selected ? colors.foreground : colors.foregroundMuted,
                    fontSize: type.sm,
                    fontWeight: selected ? "600" : "500",
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
      <ScrollView
        key={tab}
        keyboardShouldPersistTaps="handled"
        style={{ flex: 1, minHeight: 0 }}
        contentContainerStyle={{
          paddingHorizontal: tab === "settings" ? 14 : 8,
          paddingTop: 2,
          paddingBottom: 12,
        }}
      >
        {tab === "threads" ? (
          <ThreadsTab
            key={botKey}
            entry={entry}
            surface={surface}
            activeAgentId={activeAgentId}
            onClose={onClose}
            {...shared}
          />
        ) : tab === "rules" ? (
          <RulesTab key={botKey} entry={entry} onAddRule={() => setTab("settings")} {...shared} />
        ) : (
          <BotSettingsEditor key={botKey} entry={entry} onArchived={onClose} {...shared} />
        )}
      </ScrollView>
    </View>
  );
}

/** Inside a host popover, where the app supplies the frame and tab navigation. */
export function BotControlPopover({
  botKey,
  activeAgentId = null,
  close,
  openScreen,
  navigation,
  theme,
  layout,
}: PluginPopoverProps & { readonly botKey: string; readonly activeAgentId?: string | null }) {
  const toast = useToast();
  const surface = useMemo(
    () => hostNavigationSurface({ navigation, openScreen, notify: (message) => toast.error(message) }),
    [navigation, openScreen, toast],
  );
  return (
    <BotControlPanel
      botKey={botKey}
      surface={surface}
      activeAgentId={activeAgentId}
      onClose={close}
      theme={theme}
      compact={layout.compact}
    />
  );
}

export function BotComposerPopover(props: PluginComposerPillPopoverProps) {
  const { bots } = useCrossHostBots();
  // Fixed on open, so a rotation cannot swap or drop the Bot while the panel is up.
  const [botKey] = useState(
    () =>
      bots.find(
        (entry) =>
          entry.serverId === props.host.id && botThreadKind(entry.bot, props.agentId) !== null,
      )?.key ?? null,
  );
  return botKey ? (
    <BotControlPopover {...props} botKey={botKey} activeAgentId={props.agentId} />
  ) : null;
}

const popoverByBot = new Map<string, ComponentType<PluginPopoverProps>>();

/** The host identifies an open popover by its component, so each Bot keeps one. */
export function botPopoverFor(botKey: string): ComponentType<PluginPopoverProps> {
  let Popover = popoverByBot.get(botKey);
  if (!Popover) {
    Popover = (props) => <BotControlPopover {...props} botKey={botKey} />;
    popoverByBot.set(botKey, Popover);
  }
  return Popover;
}
