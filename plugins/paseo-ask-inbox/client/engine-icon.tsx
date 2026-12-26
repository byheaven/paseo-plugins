import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import {
  type AgentRef,
  type PluginWorkspaceRowBadgeItemProps,
  useAgent,
  useAgents,
} from "@getpaseo/plugin/client";
import { ProviderIcon, WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { type ReactElement, useMemo } from "react";
import { View } from "react-native";
import { isHiddenHelperAgent } from "../shared/bot-identity";

export function visibleMember(agent: PluginAgentSnapshot): boolean {
  return !agent.background && !isHiddenHelperAgent(agent);
}

/** Paseo draws an extra account such as `codex-work` as a generic bot, so use its engine's icon. */
function engineIconProvider(provider: string): string {
  return /^(codex|claude)-/.exec(provider)?.[1] ?? provider;
}

/** Keeps its width without a provider so titles never shift. */
export function EngineIcon({
  provider,
  hostId,
  size,
  color,
}: {
  readonly provider: string | null;
  readonly hostId?: string;
  readonly size: number;
  readonly color: string;
}) {
  return (
    <View style={{ width: size, height: size, flexShrink: 0 }}>
      {provider ? (
        <ProviderIcon
          provider={engineIconProvider(provider)}
          hostId={hostId}
          size={size}
          color={color}
        />
      ) : null}
    </View>
  );
}

/** Helpers are created by a session already in the workspace, so the earliest member is its lead. */
export function useLeadAgentByWorkspace(): ReadonlyMap<string, AgentRef> {
  const members = useAgents({
    where: visibleMember,
    orderBy: "createdAt",
    groupBy: (agent) => agent.workspace.key,
  });
  return useMemo(() => {
    const leads = new Map<string, AgentRef>();
    for (const group of members) {
      const lead = group.items[0];
      if (lead) leads.set(group.key, lead);
    }
    return leads;
  }, [members]);
}

export function LeadEngineIcon({
  agent,
  size,
  color,
}: {
  readonly agent: AgentRef;
  readonly size: number;
  readonly color: string;
}) {
  const provider = useAgent(agent, (snapshot) => snapshot.provider);
  return <EngineIcon provider={provider} hostId={agent.hostId} size={size} color={color} />;
}

type BadgeIcon = (props: { size: number; color: string }) => ReactElement;
const badgeIcons = new Map<string, BadgeIcon>();

// The host remounts a badge icon whose component identity changes.
function badgeIcon(provider: string, hostId: string): BadgeIcon {
  const key = `${hostId}:${provider}`;
  let icon = badgeIcons.get(key);
  if (!icon) {
    icon = ({ size, color }) => (
      <EngineIcon provider={provider} hostId={hostId} size={size} color={color} />
    );
    badgeIcons.set(key, icon);
  }
  return icon;
}

function LeadEngineBadge({ agent }: { readonly agent: AgentRef }) {
  const provider = useAgent(agent, (snapshot) => snapshot.provider);
  if (!provider) return null;
  return (
    <WorkspaceRowBadge
      icon={badgeIcon(provider, agent.hostId)}
      accessibilityLabel={`执行引擎 ${provider}`}
    />
  );
}

/** Paseo's own sidebar only lets plugins draw on the line under the title. */
export function WorkspaceEngineBadge({ workspaceId, host }: PluginWorkspaceRowBadgeItemProps) {
  const [lead] = useAgents({
    hosts: [host.id],
    where: (agent) => agent.workspaceId === workspaceId && visibleMember(agent),
    orderBy: "createdAt",
  });
  return lead ? <LeadEngineBadge agent={lead} /> : null;
}
