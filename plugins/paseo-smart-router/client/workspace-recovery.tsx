import {
  useAgent,
  useWorkspaceLayout,
  type PluginButtonContentProps,
  type PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { Icon, WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import type { HostProviderCatalogEntry } from "../shared/rpc";
import { modelLabel, providerLabel } from "./format";
import { CancelRecoveryButton, RetryNowButton } from "./recovery-actions";
import {
  fastestTickMs,
  recoveryHeadline,
  recoveryKey,
  recoveryLabel,
  recoveryTickMs,
  recoveryVisual,
  type TrackedRecoveryEntry,
} from "./recovery-model";
import { useNow, useWorkspaceRecoveries, type RecoveryStore } from "./recovery-store";
import { PopoverFrame } from "./session-popover";
import { tint, toneColor, typeScale, type Theme } from "./theme";
import { useProviderCatalog } from "./use-provider-catalog";

export function createWorkspaceRecoveryBadge(store: RecoveryStore) {
  return function WorkspaceRecoveryBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
    const entries = useWorkspaceRecoveries(store, workspaceId);
    const entry = entries[0] ?? null;
    const nowMs = useNow(recoveryTickMs(entry));
    if (!entry) return null;
    const visual = recoveryVisual(entry);
    const label = recoveryLabel(entry, nowMs);
    const more = entries.length > 1 ? ` +${entries.length - 1}` : "";
    return (
      <WorkspaceRowBadge
        icon={visual.icon}
        tone={visual.tone === "accent" ? "info" : "warning"}
        label={`${label}${more}`}
        accessibilityLabel={`${visual.title}：${entry.title}，${label}${entries.length > 1 ? `，另有 ${entries.length - 1} 个会话在恢复` : ""}`}
      />
    );
  };
}

/** The agent focused in this workspace, when it is a visible session that could take over. */
function useFocusedSuccessor(workspaceId: string): { id: string; title: string } | null {
  const focusedId = useWorkspaceLayout(workspaceId, (layout) => {
    const tab = layout.tabs.find((candidate) => candidate.id === layout.focusedTabId);
    return tab?.panelId === "paseo/agent" && typeof tab.params.agentId === "string" ? tab.params.agentId : "";
  });
  const agentWorkspace = useAgent(focusedId ?? "", (agent) => agent.workspaceId);
  const background = useAgent(focusedId ?? "", (agent) => agent.background);
  const status = useAgent(focusedId ?? "", (agent) => agent.status);
  const title = useAgent(focusedId ?? "", (agent) => agent.title);
  const parentId = useAgent(focusedId ?? "", (agent) => agent.parentAgentId);
  const parentWorkspace = useAgent(parentId ?? "", (agent) => agent.workspaceId);
  if (!focusedId || agentWorkspace !== workspaceId || background || status === "closed") return null;
  // A sub-agent spawned inside this workspace is a helper, not a replacement session.
  if (parentWorkspace === workspaceId) return null;
  return { id: focusedId, title: title || "当前会话" };
}

interface RecoveryListProps {
  theme: Theme;
  compact: boolean;
  successor: { id: string; title: string } | null;
  nowMs: number;
  close(): void;
}

function RecoveryList({
  entries,
  ...props
}: RecoveryListProps & { entries: readonly TrackedRecoveryEntry[] }) {
  const catalog = useProviderCatalog();
  const titleCounts = new Map<string, number>();
  for (const { title } of entries) titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
  return entries.map((entry) => (
    <RecoveryItem
      key={`${entry.kind}:${entry.agentId}`}
      {...props}
      entry={entry}
      catalog={catalog}
      showId={(titleCounts.get(entry.title) ?? 0) > 1}
    />
  ));
}

function RecoveryItem({
  theme,
  compact,
  entry,
  successor,
  nowMs,
  showId,
  catalog,
  close,
}: RecoveryListProps & {
  entry: TrackedRecoveryEntry;
  showId: boolean;
  catalog: readonly HostProviderCatalogEntry[];
}) {
  const { colors } = theme;
  const type = typeScale(theme);
  const visual = recoveryVisual(entry);
  const color = toneColor(colors, visual.tone);
  const canTakeOver = successor !== null && successor.id !== entry.agentId;
  const engine = entry.state.model
    ? modelLabel(catalog, entry.state.provider, entry.state.model)
    : providerLabel(catalog, entry.state.provider);
  return (
    <View
      style={{
        gap: 10,
        padding: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
        <View
          style={{
            width: 24,
            height: 24,
            borderRadius: 6,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: tint(color, 0.14, colors.surface2),
          }}
        >
          <Icon name={visual.icon} size={13} color={color} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "600" }}>
            {entry.title || entry.agentId}
          </Text>
          <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5, lineHeight: 17 }}>
            {`${recoveryLabel(entry, nowMs)} · ${engine}${showId ? ` · ${entry.agentId.slice(0, 8)}` : ""}`}
          </Text>
          <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: type.caption, lineHeight: 16 }}>
            {recoveryHeadline(entry)}
          </Text>
        </View>
      </View>
      <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
        {entry.kind === "error-retry" && entry.state.status === "waiting" && !canTakeOver ? (
          <RetryNowButton theme={theme} compact={compact} entry={entry} onDone={close} grow={!compact} />
        ) : null}
        <CancelRecoveryButton
          theme={theme}
          compact={compact}
          entry={entry}
          replacementAgentId={canTakeOver ? successor.id : undefined}
          onDone={close}
          grow={!compact}
        />
        {canTakeOver ? (
          <CancelRecoveryButton theme={theme} compact={compact} entry={entry} onDone={close} grow={!compact} />
        ) : null}
      </View>
    </View>
  );
}

export function createWorkspaceRecoveryPopover(store: RecoveryStore) {
  return function WorkspaceRecoveryPopover({ theme, layout, workspaceId, close }: PluginButtonContentProps) {
    const { colors } = theme;
    const type = typeScale(theme);
    const live = useWorkspaceRecoveries(store, workspaceId);
    // Only offer actions on the jobs that were listed when the popover opened.
    const [offered] = useState(() => new Set(live.map(recoveryKey)));
    const entries = live.filter((entry) => offered.has(recoveryKey(entry)));
    const nowMs = useNow(fastestTickMs(entries));
    const successor = useFocusedSuccessor(workspaceId);
    const takeoverPossible = successor !== null && entries.some((entry) => entry.agentId !== successor.id);

    return (
      <PopoverFrame theme={theme} compact={layout.compact}>
        <View style={{ gap: 4 }}>
          <Text style={{ color: colors.foreground, fontSize: type.sm + 0.5, fontWeight: "600" }}>
            {entries.length > 0 ? `${entries.length} 个会话在自动恢复` : "续跑与重试"}
          </Text>
          {takeoverPossible ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption + 0.5, lineHeight: 18 }}>
              {`已经在「${successor.title}」里接着做了？选「已在此接续」，原会话就不再自动恢复。`}
            </Text>
          ) : null}
        </View>
        {entries.length === 0 ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Icon name="CircleCheck" size={15} color={colors.statusSuccess} />
            <Text style={{ color: colors.foregroundMuted, fontSize: type.sm }}>这些恢复都已经结束</Text>
          </View>
        ) : (
          <RecoveryList
            theme={theme}
            compact={layout.compact}
            entries={entries}
            successor={successor}
            nowMs={nowMs}
            close={close}
          />
        )}
      </PopoverFrame>
    );
  };
}
