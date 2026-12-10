import type {
  PluginButtonRegistration,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import { ASK_INBOX_ACTIONS } from "./client/inbox-actions";
import { AskInboxScreen } from "./client/inbox-screen";
import { createInboxSidebarView } from "./client/inbox-sidebar-view";
import {
  ChatFooterAskCard,
  InlineAskCard,
  registerChatFooterAskCardActive,
} from "./client/inline-ask-card";
import {
  formatRecoveryBadgeLabel,
  getRecoveryEntries,
  recoveryVisualMeta,
  setAutoResumeEntries,
  setErrorRetryEntries,
} from "./client/resume-store";
import { connectInboxHostRpc } from "./client/rpc-bridge";
import { SessionResumePillPopover, WorkspaceResumePopover } from "./client/session-resume-pill";
import { createAskInboxSettings } from "./client/settings-screen";
import { AskInboxSidebarItem } from "./client/sidebar-item";
import { WorkspaceResumeBadge } from "./client/workspace-resume-badge";
import {
  ASK_CARD_TIMELINE_KIND,
  ASK_CARD_TIMELINE_VERSION,
  askCardDataSchema,
} from "./shared/ask-card";
import type { AutoResumeSnapshot } from "./shared/auto-resume";
import type { ErrorRetrySnapshot } from "./shared/error-retry";
import { autoResumeEventsSub, errorRetryEventsSub } from "./shared/rpc";
import { ASK_INBOX_SCREEN_ID } from "./shared/types";
import { ASK_INBOX_SIDEBAR_VIEW_ID } from "./shared/workspace-sidebar-groups";

export default function contribute(client: PluginClientContext) {
  const disconnectRpc = connectInboxHostRpc(client);
  const pills = new Map<string, PluginButtonRegistration>();
  const workspaceButtons = new Map<string, PluginButtonRegistration>();
  let disposed = false;
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let tickIntervalMs = 0;

  function syncRecoveryUi() {
    const entries = getRecoveryEntries();
    const nowMs = Date.now();
    const activeIds = new Set<string>();
    const workspaceIds = new Set<string>();

    for (const entry of entries) {
      if (!entry.workspaceId) continue;
      activeIds.add(entry.agentId);
      workspaceIds.add(entry.workspaceId);
      const visual = recoveryVisualMeta(entry);
      const label = formatRecoveryBadgeLabel(entry, nowMs);

      const existing = pills.get(entry.agentId);
      if (existing) {
        existing.update({ icon: visual.icon, label, visible: true });
      } else {
        const pillId = `ask-inbox-resume-${entry.agentId.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`;
        const reg = client.addComposerPill({
          id: pillId,
          workspaceId: entry.workspaceId,
          agentId: entry.agentId,
          button: {
            title: visual.title,
            icon: visual.icon,
            label,
            behavior: {
              kind: "popover",
              Content: SessionResumePillPopover,
            },
          },
        });
        pills.set(entry.agentId, reg);
      }
    }

    for (const [agentId, reg] of pills.entries()) {
      if (!activeIds.has(agentId)) {
        reg.remove();
        pills.delete(agentId);
      }
    }

    for (const workspaceId of workspaceIds) {
      if (workspaceButtons.has(workspaceId)) continue;
      workspaceButtons.set(workspaceId, client.addHeaderButton({
        id: "ask-inbox-resume-tasks",
        workspaceId,
        button: {
          title: "续跑与重试",
          label: "续跑与重试",
          icon: "RotateCw",
          behavior: { kind: "popover", Content: WorkspaceResumePopover },
        },
      }));
    }
    for (const [workspaceId, reg] of workspaceButtons) {
      if (workspaceIds.has(workspaceId)) continue;
      reg.remove();
      workspaceButtons.delete(workspaceId);
    }

    const needsFastTick = entries.some(
      (entry) => entry.kind === "error-retry" && entry.state.status === "waiting",
    );
    const needsSlowTick = entries.some(
      (entry) => entry.kind === "quota" && entry.state.mode === "wait",
    );
    const desiredMs = needsFastTick ? 1_000 : needsSlowTick ? 30_000 : 0;

    if (desiredMs !== tickIntervalMs) {
      if (tickTimer !== null) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
      tickIntervalMs = desiredMs;
      if (desiredMs > 0) {
        tickTimer = setInterval(() => {
          if (!disposed) {
            syncRecoveryUi();
          }
        }, desiredMs);
      }
    }
  }

  function subscribeWithReconnect<T>(
    start: (
      onEvent: (event: T) => void,
      onClosed: () => void,
    ) => { readonly ready: Promise<unknown>; release(): Promise<void> },
    onEvent: (event: T) => void,
  ): () => void {
    let active: { readonly ready: Promise<unknown>; release(): Promise<void> } | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let gen = 0;

    const schedule = () => {
      if (disposed || retryTimer !== null) return;
      const delay = Math.min(10_000, 1_000 * 2 ** Math.min(attempt, 4));
      attempt += 1;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!disposed) open();
      }, delay);
    };

    const onDrop = (id: number) => {
      if (id !== gen || disposed) return;
      if (active) {
        const stale = active;
        active = null;
        void stale.release().catch(() => {});
      }
      schedule();
    };

    const open = () => {
      if (disposed) return;
      const id = ++gen;
      const sub = start(
        (event) => {
          if (id !== gen || disposed) return;
          attempt = 0;
          onEvent(event);
        },
        () => onDrop(id),
      );
      active = sub;
      void sub.ready.catch(() => onDrop(id));
    };

    open();
    return () => {
      gen += 1;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (active) {
        const stale = active;
        active = null;
        void stale.release().catch(() => {});
      }
    };
  }

  const releaseAutoResumeSub = subscribeWithReconnect<AutoResumeSnapshot>(
    (onEvent, onClosed) => client.subscribe(autoResumeEventsSub, {}, onEvent, { onClosed }),
    (snapshot) => {
      setAutoResumeEntries(snapshot.entries);
      syncRecoveryUi();
    },
  );

  const releaseErrorRetrySub = subscribeWithReconnect<ErrorRetrySnapshot>(
    (onEvent, onClosed) => client.subscribe(errorRetryEventsSub, {}, onEvent, { onClosed }),
    (snapshot) => {
      setErrorRetryEntries(snapshot.entries);
      syncRecoveryUi();
    },
  );

  const removeScreen = client.addScreen({
    id: ASK_INBOX_SCREEN_ID,
    title: "收件箱",
    Component: AskInboxScreen,
  });

  const AskInboxSettingsScreen = createAskInboxSettings(() =>
    client.openScreen({ screenId: ASK_INBOX_SCREEN_ID }),
  );
  const removeSettings = client.addSettingsScreen({
    id: "ask-inbox",
    title: "收件箱",
    icon: "Inbox",
    Component: AskInboxSettingsScreen,
  });

  const removeSidebar = client.addSidebarHeaderItem({
    id: ASK_INBOX_SCREEN_ID,
    title: "收件箱",
    Component: AskInboxSidebarItem,
  });

  const InboxSidebarView = createInboxSidebarView(client.openScreen);
  const removeSidebarView =
    typeof client.addSidebarView === "function"
      ? client.addSidebarView({
          id: ASK_INBOX_SIDEBAR_VIEW_ID,
          title: "收件箱优先（Workspaces 默认折叠）",
          description: "全高跨主机收件箱，Workspaces 默认折叠，点开默认只展开运行中。",
          Component: InboxSidebarView,
        })
      : () => {};

  const removeWorkspaceBadge = client.addWorkspaceRowBadgeItem({
    id: "ask-inbox-auto-resume-badge",
    title: "自动续跑状态",
    icon: "Clock",
    Component: WorkspaceResumeBadge,
  });

  const actionCleanups: Array<() => void> = [];
  if (typeof client.addAction === "function" && typeof client.addKeybinding === "function") {
    actionCleanups.push(
      client.addAction({
        id: ASK_INBOX_ACTIONS.open,
        title: "打开收件箱",
        icon: "Inbox",
        context: "global",
        run({ openScreen }) {
          openScreen({ screenId: ASK_INBOX_SCREEN_ID });
        },
      }),
      client.addAction({
        id: ASK_INBOX_ACTIONS.next,
        title: "收件箱：下一条",
        icon: "ArrowDown",
        context: "global",
      }),
      client.addAction({
        id: ASK_INBOX_ACTIONS.prev,
        title: "收件箱：上一条",
        icon: "ArrowUp",
        context: "global",
      }),
      client.addAction({
        id: ASK_INBOX_ACTIONS.toggleChat,
        title: "收件箱：切换实时对话视图",
        icon: "Columns2",
        context: "global",
      }),
      client.addAction({
        id: ASK_INBOX_ACTIONS.openAgent,
        title: "收件箱：在标签页打开原对话",
        icon: "ExternalLink",
        context: "global",
      }),
      client.addKeybinding({
        action: ASK_INBOX_ACTIONS.open,
        combo: "Mod+Shift+I",
      }),
      client.addKeybinding({
        action: ASK_INBOX_ACTIONS.next,
        combo: "J",
        when: { scope: "inbox" },
      }),
      client.addKeybinding({
        action: ASK_INBOX_ACTIONS.prev,
        combo: "K",
        when: { scope: "inbox" },
      }),
      client.addKeybinding({
        action: ASK_INBOX_ACTIONS.toggleChat,
        combo: "V",
        when: { scope: "inbox" },
      }),
      client.addKeybinding({
        action: ASK_INBOX_ACTIONS.openAgent,
        combo: "O",
        when: { scope: "inbox" },
      }),
      client.addCommandCenterItem({
        id: "open-ask-inbox",
        action: ASK_INBOX_ACTIONS.open,
        keywords: ["inbox", "收件箱", "待办", "提问", "汇报"],
      }),
    );
  } else {
    actionCleanups.push(
      client.addCommandCenterItem({
        id: "open-ask-inbox",
        title: "打开收件箱",
        icon: "Inbox",
        context: "global",
        onSelect({ openScreen }) {
          openScreen({ screenId: ASK_INBOX_SCREEN_ID });
        },
      }),
    );
  }

  // Apps older than 0.20.3 lack addChatFooterItem; guard with `!client.addChatFooterItem`
  // rather than `typeof ... === "function"` with an `else` branch (which narrows to `never`).
  const removeChatFooterCard = !client.addChatFooterItem
    ? () => {}
    : (() => {
        const unregisterFlag = registerChatFooterAskCardActive();
        const removeFooter = client.addChatFooterItem({
          id: "ask-inbox-pending-card",
          Component: ChatFooterAskCard,
        });
        return () => {
          removeFooter();
          unregisterFlag();
        };
      })();

  const removeTimelineCard = client.addTimelineRenderer({
    kind: ASK_CARD_TIMELINE_KIND,
    version: ASK_CARD_TIMELINE_VERSION,
    schema: askCardDataSchema,
    Component: InlineAskCard,
  });

  const removeNotificationOpen = client.onNotificationOpen(({ event, openScreen }) => {
    const agentId = typeof event.data?.agentId === "string" ? event.data.agentId : undefined;
    openScreen({
      screenId: ASK_INBOX_SCREEN_ID,
      ...(agentId ? { params: { agentId } } : {}),
    });
  });

  return () => {
    disposed = true;
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    releaseAutoResumeSub();
    releaseErrorRetrySub();
    for (const reg of pills.values()) {
      reg.remove();
    }
    pills.clear();
    for (const reg of workspaceButtons.values()) reg.remove();
    workspaceButtons.clear();
    setAutoResumeEntries([]);
    setErrorRetryEntries([]);
    disconnectRpc();
    removeNotificationOpen();
    removeTimelineCard();
    removeChatFooterCard();
    for (const cleanup of actionCleanups.reverse()) cleanup();
    removeWorkspaceBadge();
    removeSidebarView();
    removeSidebar();
    removeSettings();
    removeScreen();
  };
}
