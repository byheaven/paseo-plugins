import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, SettingsCard, SettingsSection, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type { ResolvedCrossHostBot } from "../shared/bot-ownership";
import type { BotClientSummary, HostBotsSnapshot } from "../shared/bots";
import { BotActionButton, BotNote, MONO_FONT, type BotControlTheme } from "./bot-controls";
import { useCrossHostBots } from "./bot-data";
import { errorText } from "./bot-navigation";
import { BotPortrait } from "./bot-portrait";
import { BotCreateForm, BotSettingsEditor } from "./bot-settings-form";
import { ASK_INBOX_ACTIONS, BOT_SLOTS, OptionalShortcut } from "./inbox-actions";
import {
  detectLegacyBotsOnHost,
  importLegacyBotsOnHost,
  restoreBotOnHost,
  undoLegacyBotsImportOnHost,
} from "./rpc-bridge";
import { typeScale } from "./theme";

function Block({
  first = false,
  children,
  theme,
}: {
  readonly first?: boolean;
  readonly children: ReactNode;
  readonly theme: PluginTheme;
}) {
  return (
    <View
      style={{
        paddingHorizontal: 14,
        paddingVertical: 10,
        gap: 8,
        borderTopWidth: first ? 0 : 1,
        borderTopColor: theme.colors.border,
      }}
    >
      {children}
    </View>
  );
}

function BotSummary({
  bot,
  detail,
  theme,
  compact,
}: BotControlTheme & { readonly bot: BotClientSummary; readonly detail: ReactNode }) {
  const { colors } = theme;
  const type = typeScale(theme, compact);
  return (
    <>
      <BotPortrait portrait={bot.portrait} color={bot.color} size={36} theme={theme} />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: type.base, fontWeight: "600" }}>
          {bot.name}
        </Text>
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: type.caption }}>
          {detail}
        </Text>
      </View>
    </>
  );
}

function ActiveBotRow({
  entry,
  slot,
  first,
  open,
  onToggle,
  theme,
  compact,
}: BotControlTheme & {
  readonly entry: ResolvedCrossHostBot;
  readonly slot: number;
  readonly first: boolean;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const { bot } = entry;
  const shortcut = BOT_SLOTS.find((candidate) => candidate === slot);
  return (
    <Block first={first} theme={theme}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${open ? "收起" : "编辑"} ${bot.name}`}
        accessibilityState={{ expanded: open }}
        testID={`bot-settings-row-${bot.id}`}
        onPress={onToggle}
        style={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: 10 }}
      >
        <BotSummary
          bot={bot}
          detail={
            <>
              {bot.primary ? "主 Bot · " : ""}
              {bot.agentConfig?.model ?? bot.agentConfig?.provider ?? "默认引擎"}
              {" · "}
              <Text style={{ fontFamily: MONO_FONT }}>{bot.workspaceDir || "专属目录"}</Text>
            </>
          }
          theme={theme}
          compact={compact}
        />
        {shortcut ? <OptionalShortcut action={ASK_INBOX_ACTIONS[`botSlot${shortcut}`]} /> : null}
        <Icon
          name={open ? "ChevronDown" : "ChevronRight"}
          size={16}
          color={theme.colors.foregroundMuted}
        />
      </Pressable>
      {open ? <BotSettingsEditor entry={entry} theme={theme} compact={compact} /> : null}
    </Block>
  );
}

function ArchivedBots({
  serverId,
  bots,
  disabled,
  theme,
  compact,
}: BotControlTheme & {
  readonly serverId: string;
  readonly bots: readonly BotClientSummary[];
  readonly disabled: boolean;
}) {
  const toast = useToast();
  const [restoring, setRestoring] = useState<string | null>(null);
  const restore = async (bot: BotClientSummary) => {
    setRestoring(bot.id);
    try {
      const result = await restoreBotOnHost(serverId, bot.id);
      if (!result.ok) throw new Error(result.error || "恢复失败");
      toast.show(`已恢复「${bot.name}」`);
    } catch (error) {
      toast.error(errorText(error, "恢复失败"));
    } finally {
      setRestoring(null);
    }
  };
  return bots.map((bot) => (
    <Block key={bot.id} theme={theme}>
      <View style={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: 10 }}>
        <BotSummary bot={bot} detail="已归档" theme={theme} compact={compact} />
        <BotActionButton
          icon="ArchiveRestore"
          label={restoring === bot.id ? "恢复中…" : "恢复"}
          accessibilityLabel={`恢复 ${bot.name}`}
          disabled={disabled || restoring !== null}
          onPress={() => void restore(bot)}
          theme={theme}
          compact={compact}
        />
      </View>
    </Block>
  ));
}

function LegacyImportCard({
  serverId,
  legacy,
  disabled,
  theme,
  compact,
}: BotControlTheme & {
  readonly serverId: string;
  readonly legacy: HostBotsSnapshot["legacyImport"];
  readonly disabled: boolean;
}) {
  const toast = useToast();
  const type = typeScale(theme, compact);
  const shared = { theme, compact };
  const [busy, setBusy] = useState(false);
  const [confirmUndo, setConfirmUndo] = useState(false);
  const canImport = legacy.available && legacy.pendingCount > 0;
  const preview = useQuery({
    queryKey: ["paseo-ask-inbox", "bot-legacy", serverId, legacy.pendingCount],
    enabled: canImport && !disabled,
    staleTime: 60_000,
    queryFn: () => detectLegacyBotsOnHost(serverId),
  });
  if (!canImport && legacy.importedCount === 0) return null;

  const run = async (action: () => Promise<string>, failure: string) => {
    setBusy(true);
    try {
      toast.show(await action());
      setConfirmUndo(false);
    } catch (error) {
      toast.error(errorText(error, failure));
    } finally {
      setBusy(false);
    }
  };
  const importBots = () =>
    run(async () => {
      const result = await importLegacyBotsOnHost(serverId);
      if (!result.ok) throw new Error(result.error || "导入失败");
      return `已导入 ${result.importedCount} 个 Bot`;
    }, "导入失败");
  const undoImport = () =>
    run(async () => {
      const result = await undoLegacyBotsImportOnHost(serverId);
      if (!result.ok) throw new Error(result.error || "撤销失败");
      return `已撤销，移除了 ${result.removedCount} 个导入的 Bot`;
    }, "撤销失败");

  const names = preview.data?.items.filter((item) => !item.alreadyImported).map((item) => item.name);
  return (
    <SettingsCard testID="bot-legacy-import">
      <Block first theme={theme}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <View style={{ flex: 1, minWidth: 180, gap: 2 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: type.base, fontWeight: "600" }}>
              {canImport ? "从 personal-assistants 导入" : "已从 personal-assistants 导入"}
            </Text>
            <BotNote {...shared}>
              {confirmUndo
                ? `会移除 ${legacy.importedCount} 个导入的 Bot，以及导入后对它们的改动。原来的对话保留。`
                : canImport
                  ? `${names?.length ? names.join("、") : `${legacy.pendingCount} 个 Bot`}。沿用原来的对话和历史，之后可以撤销。`
                  : `${legacy.importedCount} 个 Bot，已接上原来的对话。`}
            </BotNote>
          </View>
          {confirmUndo ? (
            <>
              <BotActionButton label="取消" tone="muted" disabled={busy} onPress={() => setConfirmUndo(false)} {...shared} />
              <BotActionButton
                label={busy ? "撤销中…" : "确认撤销"}
                tone="danger"
                disabled={disabled || busy}
                onPress={() => void undoImport()}
                {...shared}
              />
            </>
          ) : (
            <>
              {legacy.importedCount > 0 ? (
                <BotActionButton
                  label="撤销导入"
                  tone="muted"
                  disabled={disabled || busy}
                  onPress={() => setConfirmUndo(true)}
                  {...shared}
                />
              ) : null}
              {canImport ? (
                <BotActionButton
                  label={busy ? "导入中…" : "一键无损导入"}
                  tone="primary"
                  disabled={disabled || busy}
                  onPress={() => void importBots()}
                  {...shared}
                />
              ) : null}
            </>
          )}
        </View>
      </Block>
    </SettingsCard>
  );
}

export function BotSettingsSection({
  hostId,
  theme,
  compact,
}: BotControlTheme & { readonly hostId: string }) {
  const { bots, slots } = useCrossHostBots();
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const shared = { theme, compact };
  const type = typeScale(theme, compact);
  const slot = slots.get(hostId);
  const snapshot = slot?.snapshot;
  const ready = slot?.phase === "ready";
  // Slots are numbered across hosts, in tile order.
  const hostBots = bots
    .map((entry, index) => ({ entry, slot: index + 1 }))
    .filter(({ entry }) => entry.serverId === hostId);
  const archived = snapshot?.archivedBots ?? [];

  return (
    <SettingsSection
      title="Bots（常驻助手）"
      testID="bot-settings-section"
      trailing={
        <BotActionButton
          icon="Plus"
          label="新建 Bot"
          disabled={!ready || creating}
          onPress={() => {
            setOpenId(null);
            setCreating(true);
          }}
          testID="bot-create-open"
          {...shared}
        />
      }
    >
      {snapshot ? (
        <LegacyImportCard serverId={hostId} legacy={snapshot.legacyImport} disabled={!ready} {...shared} />
      ) : null}
      <SettingsCard>
        {creating ? (
          <Block first theme={theme}>
            <Text style={{ color: theme.colors.foreground, fontSize: type.base, fontWeight: "600" }}>
              新建 Bot
            </Text>
            <BotCreateForm
              serverId={hostId}
              existing={hostBots.map(({ entry }) => entry.bot)}
              onDone={() => setCreating(false)}
              {...shared}
            />
          </Block>
        ) : null}
        {hostBots.map(({ entry, slot: number }, index) => (
          <ActiveBotRow
            key={entry.key}
            entry={entry}
            slot={number}
            first={index === 0 && !creating}
            open={openId === entry.bot.id}
            onToggle={() => setOpenId(openId === entry.bot.id ? null : entry.bot.id)}
            {...shared}
          />
        ))}
        {hostBots.length === 0 && !creating ? (
          <Block first theme={theme}>
            <BotNote {...shared}>
              {slot?.phase === "unsupported"
                ? "这台主机的插件版本还不支持 Bot，更新后可用。"
                : slot?.phase === "offline"
                  ? "主机未连接。"
                  : ready
                    ? "还没有 Bot。新建一个，它会出现在侧栏，有自己的主会话和规则。"
                    : "读取中…"}
            </BotNote>
          </Block>
        ) : null}
        {archived.length > 0 ? (
          <Block theme={theme}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${archivedOpen ? "收起" : "展开"}已归档的 Bot`}
              accessibilityState={{ expanded: archivedOpen }}
              onPress={() => setArchivedOpen(!archivedOpen)}
              style={{ minHeight: compact ? 44 : 28, flexDirection: "row", alignItems: "center", gap: 6 }}
            >
              <Icon
                name={archivedOpen ? "ChevronDown" : "ChevronRight"}
                size={14}
                color={theme.colors.foregroundMuted}
              />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: type.sm }}>
                已归档 {archived.length}
              </Text>
            </Pressable>
          </Block>
        ) : null}
        {archivedOpen ? (
          <ArchivedBots serverId={hostId} bots={archived} disabled={!ready} {...shared} />
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}
