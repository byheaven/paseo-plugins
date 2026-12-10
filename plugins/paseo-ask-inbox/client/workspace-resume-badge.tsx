import type { PluginWorkspaceRowBadgeItemProps } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import {
  formatRecoveryBadgeLabel,
  recoveryVisualMeta,
  useWorkspaceRecoveries,
} from "./resume-store";

export function WorkspaceResumeBadge({
  workspaceId,
}: PluginWorkspaceRowBadgeItemProps) {
  const entry = useWorkspaceRecoveries(workspaceId)[0];
  const [nowMs, setNowMs] = useState(() => Date.now());
  const tickMs =
    entry?.kind === "error-retry" && entry.state.status === "waiting"
      ? 1_000
      : entry?.kind === "quota" && entry.state.mode === "wait"
        ? 30_000
        : 0;

  useEffect(() => {
    if (!tickMs) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), tickMs);
    return () => clearInterval(timer);
  }, [tickMs, entry?.state.dueAt]);

  if (!entry) return null;

  const visual = recoveryVisualMeta(entry);
  const label = formatRecoveryBadgeLabel(entry, nowMs);

  return (
    <WorkspaceRowBadge
      icon={visual.icon}
      tone={visual.tone}
      label={label}
      accessibilityLabel={label}
    />
  );
}
