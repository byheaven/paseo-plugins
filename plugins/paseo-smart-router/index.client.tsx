import type { PluginClientContext } from "@getpaseo/plugin/client";
import { z } from "zod";
import { Notice } from "./client/primitives";
import { createDraftRouteItem } from "./client/draft-route-item";
import { SETTINGS_SCREEN_ID } from "./client/format";
import { NewWorkspaceClusterItem } from "./client/new-workspace-cluster-item";
import { createRecoveryStore } from "./client/recovery-store";
import { createSessionSurfaces } from "./client/session-popover";
import { SmartRouterSettings } from "./client/settings-screen";
import { subscribeWithReconnect } from "./client/subscriptions";
import type { AutoResumeSnapshot } from "./shared/auto-resume";
import type { ErrorRetrySnapshot } from "./shared/error-retry";
import { autoResumeEventsSub, errorRetryEventsSub } from "./shared/rpc";
import {
  STREAM_GUARD_TIMELINE_KIND,
  streamGuardTimelineDataSchema,
} from "./shared/stream-guard";

export default function contribute(client: PluginClientContext) {
  const store = createRecoveryStore();
  const openSettings = () => client.openSettings(SETTINGS_SCREEN_ID);

  const removeHint = client.addTimelineRenderer({
    kind: "prompt-guard",
    version: 1,
    schema: z.object({ hint: z.string() }),
    Component: ({ theme, item }) => <Notice theme={theme} tone="warning" icon="Info">{item.data.hint}</Notice>,
  });
  const removeStreamGuardNotice = client.addTimelineRenderer({
    kind: STREAM_GUARD_TIMELINE_KIND,
    version: 1,
    schema: streamGuardTimelineDataSchema,
    Component: ({ theme, item }) => (
      <Notice theme={theme} tone="warning" icon="ShieldAlert">
        {`${item.data.summary} — ${item.data.detail}`}
      </Notice>
    ),
  });
  const removeSettings = client.addSettingsScreen({
    id: SETTINGS_SCREEN_ID,
    title: "智能路由",
    icon: "GitBranch",
    Component: SmartRouterSettings,
  });

  const { SessionPill } = createSessionSurfaces({ store, openSettings });
  const removePill = client.addComposerPillItem({
    id: "smart-router-status",
    title: "智能路由",
    Component: SessionPill,
  });

  // Older apps lack composer or new-workspace items; those controls stay absent there.
  const removeDraftRouteItem =
    typeof client.addComposerItem === "function"
      ? client.addComposerItem({
          id: "smart-router-draft-route",
          Component: createDraftRouteItem({ openSettings }),
        })
      : () => {};

  const removeNewWorkspaceClusterItem =
    typeof client.addNewWorkspaceItem === "function"
      ? client.addNewWorkspaceItem({
          id: "smart-router-cluster-hint",
          Component: NewWorkspaceClusterItem,
        })
      : () => {};

  const stopAutoResume = subscribeWithReconnect<AutoResumeSnapshot>(
    (onEvent, onClosed) => client.subscribe(autoResumeEventsSub, {}, onEvent, { onClosed }),
    (snapshot) => store.setQuotaEntries(snapshot.entries),
  );
  const stopErrorRetry = subscribeWithReconnect<ErrorRetrySnapshot>(
    (onEvent, onClosed) => client.subscribe(errorRetryEventsSub, {}, onEvent, { onClosed }),
    (snapshot) => store.setErrorRetryEntries(snapshot.entries),
  );

  const removeCommand = client.addCommandCenterItem({
    id: "open-smart-router-settings",
    title: "智能路由设置",
    icon: "GitBranch",
    context: "global",
    keywords: ["smart router", "route", "路由", "配额", "quota", "codex fast"],
    onSelect({ openSettings: open }) {
      open(SETTINGS_SCREEN_ID);
    },
  });

  return () => {
    stopAutoResume();
    stopErrorRetry();
    store.clear();
    removeCommand();
    removeNewWorkspaceClusterItem();
    removeDraftRouteItem();
    removePill();
    removeStreamGuardNotice();
    removeHint();
    removeSettings();
  };
}
