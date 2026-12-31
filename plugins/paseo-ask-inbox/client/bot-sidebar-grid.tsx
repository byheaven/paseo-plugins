import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginOpenScreenInput, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { ResolvedCrossHostBot } from "../shared/bot-ownership";
import { BotControlPanel, botPopoverFor } from "./bot-control-popover";
import { RevealIconButton } from "./bot-controls";
import { useCrossHostBots } from "./bot-data";
import {
  useBotOwnership,
  useBotShortcuts,
  useMemberWorkByWorkspace,
  useRunningAgentKeys,
  useRunningWorkspaceCounts,
} from "./bot-hooks";
import { activateBot, hostNavigationSurface, type BotNavigationSurface } from "./bot-navigation";
import { BOT_STATUS_LABEL, BotPortrait, resolveBotStatus, type BotStatus } from "./bot-portrait";
import { useCrossHostInbox } from "./inbox-data";
import { useIsInboxSidebarViewActive } from "./sidebar-view-state";
import { typeScale } from "./theme";
import { isPreviewAnchor, showAnchoredPanel } from "./web";

const TILES_PER_ROW = 3;
const TILE_GAP = 6;
const MAX_VISIBLE_ROWS = 3;

/** Rows of at most three whose lengths differ by one at most: 4 is 2 + 2, 5 is 3 + 2. */
export function balancedRows<Item>(items: readonly Item[]): Item[][] {
  const rowCount = Math.ceil(items.length / TILES_PER_ROW);
  const rows: Item[][] = [];
  let start = 0;
  for (let row = 0; row < rowCount; row += 1) {
    const length = Math.ceil((items.length - start) / (rowCount - row));
    rows.push(items.slice(start, start + length));
    start += length;
  }
  return rows;
}

function BotTile({
  entry,
  status,
  runningCount,
  selected,
  panelOpen,
  onSelect,
  onOpenPanel,
  theme,
  compact,
}: {
  readonly entry: ResolvedCrossHostBot;
  readonly status: BotStatus;
  readonly runningCount: number;
  readonly selected: boolean;
  readonly panelOpen: boolean;
  readonly onSelect: (entry: ResolvedCrossHostBot) => void;
  readonly onOpenPanel: (entry: ResolvedCrossHostBot, anchor: unknown) => void;
  readonly theme: PluginTheme;
  readonly compact: boolean;
}) {
  const { bot, online } = entry;
  const { colors } = theme;
  const type = typeScale(theme, compact);
  const tile = useRef<View>(null);
  const [hovered, setHovered] = useState(false);
  const background = selected || hovered ? colors.surface2 : colors.surface1;
  const nameSize = compact ? type.base : type.sm;
  const label = [
    bot.name,
    online ? BOT_STATUS_LABEL[status] : "离线",
    ...(runningCount > 0 ? [`${runningCount} 个工作区运行中`] : []),
  ].join("，");
  return (
    <View
      ref={tile}
      collapsable={false}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      style={{ flex: 1, minWidth: 0 }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityHint="切换到此 Bot，长按打开控台"
        accessibilityState={{ selected }}
        testID={`bot-tile-${bot.id}`}
        onPress={() => onSelect(entry)}
        onLongPress={() => onOpenPanel(entry, tile.current)}
        style={({ pressed }) => ({
          height: compact ? 78 : 74,
          paddingHorizontal: 6,
          borderRadius: 14,
          borderWidth: 1,
          borderColor: selected ? colors.foregroundMuted : "transparent",
          backgroundColor: pressed ? colors.surface2 : background,
          alignItems: "center",
          justifyContent: "center",
          gap: 2,
        })}
      >
        <View style={{ opacity: online ? 1 : 0.5 }}>
          <BotPortrait
            portrait={bot.portrait}
            color={bot.color}
            size={40}
            status={online ? status : "idle"}
            backdrop={background}
            theme={theme}
          />
        </View>
        <View
          style={{
            maxWidth: "100%",
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 4,
          }}
        >
          <Text
            numberOfLines={1}
            style={{
              flexShrink: 1,
              minWidth: 0,
              color: online ? colors.foreground : colors.foregroundMuted,
              fontSize: nameSize,
              lineHeight: type.lineHeight(nameSize, 1.3),
              fontWeight: selected ? "600" : "500",
            }}
          >
            {bot.name}
          </Text>
          {runningCount > 0 ? (
            <View
              testID={`bot-tile-running-${bot.id}`}
              style={{
                flexShrink: 0,
                flexDirection: "row",
                alignItems: "center",
                gap: 2,
                opacity: online ? 0.72 : 0.45,
              }}
            >
              <View
                style={{
                  width: 5,
                  height: 5,
                  borderRadius: 2.5,
                  backgroundColor: colors.statusSuccess,
                }}
              />
              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: type.badge,
                  lineHeight: type.lineHeight(type.badge, 1.25),
                  fontWeight: "500",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {runningCount}
              </Text>
            </View>
          ) : null}
        </View>
      </Pressable>
      {compact ? null : (
        <RevealIconButton
          icon="Settings2"
          label={`${bot.name} 控台`}
          revealed={hovered || panelOpen}
          onPress={() => onOpenPanel(entry, tile.current)}
          style={{ position: "absolute", top: 3, right: 3 }}
          testID={`bot-tile-settings-${bot.id}`}
          theme={theme}
          compact={false}
        />
      )}
    </View>
  );
}

export function BotSidebarGrid({
  bots,
  selectedBotKey,
  panelBotKey = null,
  runningCounts,
  onSelect,
  onOpenPanel,
  theme,
  compact,
}: {
  readonly bots: readonly ResolvedCrossHostBot[];
  readonly selectedBotKey: string | null;
  readonly panelBotKey?: string | null;
  readonly runningCounts: ReadonlyMap<string, number>;
  readonly onSelect: (entry: ResolvedCrossHostBot) => void;
  readonly onOpenPanel: (entry: ResolvedCrossHostBot, anchor: unknown) => void;
  readonly theme: PluginTheme;
  readonly compact: boolean;
}) {
  const runningAgentKeys = useRunningAgentKeys();
  if (bots.length === 0) return null;
  const rows = balancedRows(bots);
  const grid = (
    <View
      testID="bot-sidebar-grid"
      accessibilityLabel="Bots"
      style={{
        paddingHorizontal: compact ? 12 : 8,
        paddingTop: compact ? 12 : 8,
        paddingBottom: 4,
        gap: TILE_GAP,
      }}
    >
      {rows.map((row) => (
        <View key={row[0]!.key} style={{ flexDirection: "row", gap: TILE_GAP }}>
          {row.map((entry) => (
            <BotTile
              key={entry.key}
              entry={entry}
              status={resolveBotStatus(entry.serverId, entry.bot, runningAgentKeys)}
              runningCount={runningCounts.get(entry.key) ?? 0}
              selected={entry.key === selectedBotKey}
              panelOpen={entry.key === panelBotKey}
              onSelect={onSelect}
              onOpenPanel={onOpenPanel}
              theme={theme}
              compact={compact}
            />
          ))}
        </View>
      ))}
    </View>
  );
  if (rows.length <= MAX_VISIBLE_ROWS) return <View style={{ flexShrink: 0 }}>{grid}</View>;
  // The half row shows that there is more to scroll to.
  return (
    <ScrollView
      style={{ flexGrow: 0, flexShrink: 0, maxHeight: (MAX_VISIBLE_ROWS + 0.5) * ((compact ? 78 : 74) + TILE_GAP) }}
    >
      {grid}
    </ScrollView>
  );
}

interface BotPanelTarget {
  readonly botKey: string;
  readonly anchor: unknown;
}

/** A sidebar view gets no host popover, so it opens the panel over the app itself. */
export function useBotPanel() {
  const [target, setTarget] = useState<BotPanelTarget | null>(null);
  const dismissed = useRef<{ botKey: string; at: number } | null>(null);
  const close = useCallback(() => {
    setTarget((current) => {
      if (current) dismissed.current = { botKey: current.botKey, at: Date.now() };
      return null;
    });
  }, []);
  const open = useCallback((botKey: string, anchor: unknown) => {
    // Pressing the button of an open panel has just light-dismissed it. That press means close.
    const last = dismissed.current;
    dismissed.current = null;
    if (last?.botKey === botKey && Date.now() - last.at < 300) return;
    setTarget({ botKey, anchor });
  }, []);
  return { target, open, close };
}

export function BotPanelSurface({
  target,
  surface,
  activeAgent,
  onClose,
  theme,
  compact,
}: {
  readonly target: BotPanelTarget | null;
  readonly surface: BotNavigationSurface;
  readonly activeAgent: { readonly hostId: string; readonly id: string } | null;
  readonly onClose: () => void;
  readonly theme: PluginTheme;
  readonly compact: boolean;
}) {
  const { bots } = useCrossHostBots();
  const panel = useRef<View>(null);
  const anchored = !compact && isPreviewAnchor(target?.anchor);
  const anchor = anchored ? target?.anchor : null;
  useLayoutEffect(() => {
    if (anchor) return showAnchoredPanel(panel.current, anchor, onClose);
  }, [anchor, onClose]);
  const entry = target ? bots.find((candidate) => candidate.key === target.botKey) : undefined;
  if (!target || !entry) return null;

  const content = (
    <BotControlPanel
      key={target.botKey}
      botKey={target.botKey}
      surface={surface}
      activeAgentId={activeAgent?.hostId === entry.serverId ? activeAgent.id : null}
      onClose={onClose}
      showIdentity={anchored}
      theme={theme}
      compact={!anchored}
    />
  );
  if (!anchored) {
    return (
      <Modal
        open
        title={entry.bot.name}
        icon={<BotPortrait portrait={entry.bot.portrait} color={entry.bot.color} size={20} theme={theme} />}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
          {content}
        </Modal.Content>
      </Modal>
    );
  }
  return (
    <View
      ref={panel}
      collapsable={false}
      role="dialog"
      accessibilityLabel={`${entry.bot.name} 控台`}
      testID="bot-anchored-panel"
      style={{
        position: "absolute",
        padding: 0,
        overflow: "hidden",
        backgroundColor: theme.colors.surface1,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        shadowColor: "#000000",
        shadowOpacity: 0.18,
        shadowRadius: 16,
        shadowOffset: { width: 0, height: 6 },
      }}
    >
      {content}
    </View>
  );
}

export function BotSidebarHeaderItem(props: PluginSidebarItemProps) {
  const sidebarViewActive = useIsInboxSidebarViewActive();
  const { hasAnyBot } = useCrossHostBots();
  return sidebarViewActive || !hasAnyBot ? null : <BotSidebarHeaderContent {...props} />;
}

function BotSidebarHeaderContent({
  navigation,
  openScreen,
  openPopover,
  theme,
  layout,
}: PluginSidebarItemProps & { openScreen(input: PluginOpenScreenInput): void }) {
  const crossHostBots = useCrossHostBots();
  const { bots, selectedBotKey } = crossHostBots;
  const runningCounts = useRunningWorkspaceCounts(
    useBotOwnership(crossHostBots),
    useMemberWorkByWorkspace(),
    useCrossHostInbox().workspaceActivityByHost,
  );
  const toast = useToast();
  const surface = useMemo(
    () =>
      hostNavigationSurface({
        navigation,
        openScreen,
        notify: (message) => toast.error(message),
      }),
    [navigation, openScreen, toast],
  );
  useBotShortcuts(surface, true);
  return (
    <BotSidebarGrid
      bots={bots}
      selectedBotKey={selectedBotKey}
      runningCounts={runningCounts}
      onSelect={(entry) => void activateBot(entry, surface)}
      onOpenPanel={(entry) => openPopover(botPopoverFor(entry.key))}
      theme={theme}
      compact={layout.compact}
    />
  );
}
