import { settingsRpc } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { registerAnnotationSurfaces } from "./client/annotation-surfaces";
import {
  attachChatAnnotationStorage,
  registerInlineChatAnnotationsController,
  syncInlineChatAnnotationsEnabled,
} from "./client/chat-annotation-store";
import {
  ChatAnnotatableMessage,
  createChatMessageTransformer,
} from "./client/chat-message-annotator";
import { ASK_INBOX_ACTIONS } from "./client/inbox-actions";
import { AskInboxScreen } from "./client/inbox-screen";
import { createInboxSidebarView } from "./client/inbox-sidebar-view";
import {
  ChatFooterAskCard,
  InlineAskCard,
  registerChatFooterAskCardActive,
} from "./client/inline-ask-card";
import { connectInboxHostRpc } from "./client/rpc-bridge";
import { createAskInboxSettings } from "./client/settings-screen";
import { AskInboxSidebarItem } from "./client/sidebar-item";
import { webChatAnnotationStorageAdapter } from "./client/web";
import {
  ASK_CARD_TIMELINE_KIND,
  ASK_CARD_TIMELINE_VERSION,
  askCardDataSchema,
} from "./shared/ask-card";
import {
  CHAT_ANNOTATION_TIMELINE_KIND,
  CHAT_ANNOTATION_TIMELINE_VERSION,
  chatAnnotationTimelineDataSchema,
} from "./shared/chat-annotations";
import { askInboxSettings, parseAskInboxConfig } from "./shared/settings";
import { ASK_INBOX_SCREEN_ID } from "./shared/types";
import { ASK_INBOX_SIDEBAR_VIEW_ID } from "./shared/workspace-sidebar-groups";

export default function contribute(client: PluginClientContext) {
  attachChatAnnotationStorage(webChatAnnotationStorageAdapter);
  const disconnectRpc = connectInboxHostRpc(client);

  const removeScreen = client.addScreen({
    id: ASK_INBOX_SCREEN_ID,
    title: "收件箱",
    Component: AskInboxScreen,
  });

  const AskInboxSettingsScreen = createAskInboxSettings(() =>
    client.openScreen({
      screenId: ASK_INBOX_SCREEN_ID,
      params: { view: "auto", focusAt: String(Date.now()) },
    }),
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
          title: "收件箱优先",
          description: "全高跨主机收件箱，底部 Workspaces 默认仅展开运行中，并记住折叠状态。",
          Component: InboxSidebarView,
        })
      : () => {};

  const actionCleanups: Array<() => void> = [];
  if (typeof client.addAction === "function" && typeof client.addKeybinding === "function") {
    actionCleanups.push(
      client.addAction({
        id: ASK_INBOX_ACTIONS.open,
        title: "打开收件箱",
        icon: "Inbox",
        context: "global",
        run({ openScreen }) {
          openScreen({
            screenId: ASK_INBOX_SCREEN_ID,
            params: { view: "auto", focusAt: String(Date.now()) },
          });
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
          openScreen({
            screenId: ASK_INBOX_SCREEN_ID,
            params: { view: "auto", focusAt: String(Date.now()) },
          });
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

  const removeChatAnnotationRenderer = client.addTimelineRenderer({
    kind: CHAT_ANNOTATION_TIMELINE_KIND,
    version: CHAT_ANNOTATION_TIMELINE_VERSION,
    schema: chatAnnotationTimelineDataSchema,
    Component: ChatAnnotatableMessage,
  });

  let disposed = false;
  let syncedEnabled = true;
  let userToggledInSession = false;
  let resolvedHostId: string | null = null;
  let removeChatTransformer: (() => void) | null = null;
  let removeAnnotationSurfaces: (() => void) | null = null;
  let unregisterHostController: (() => void) | null = null;

  const applyInlineAnnotationsRegistration = (enabled: boolean) => {
    if (disposed) return;
    if (enabled) {
      if (!removeChatTransformer && typeof client.addTimelineTransformer === "function") {
        removeChatTransformer = client.addTimelineTransformer(createChatMessageTransformer());
      }
      if (!removeAnnotationSurfaces) {
        removeAnnotationSurfaces = registerAnnotationSurfaces(client);
      }
    } else {
      removeChatTransformer?.();
      removeChatTransformer = null;
      removeAnnotationSurfaces?.();
      removeAnnotationSurfaces = null;
    }
  };

  applyInlineAnnotationsRegistration(true);

  if (client.paseo?.hosts?.list) {
    void client.paseo.hosts
      .list()
      .then(({ self }) => {
        if (disposed || !self?.serverId) return;
        resolvedHostId = self.serverId;
        unregisterHostController = registerInlineChatAnnotationsController(
          self.serverId,
          (enabled, source) => {
            if (source === "user") {
              userToggledInSession = true;
            }
            applyInlineAnnotationsRegistration(enabled);
          },
        );
        if (!userToggledInSession) {
          syncInlineChatAnnotationsEnabled(self.serverId, syncedEnabled);
        }
      })
      .catch(() => {});
  }

  void client
    .rpc(settingsRpc(askInboxSettings.id).read, {})
    .then((result) => {
      if (disposed || userToggledInSession || result.status !== "ready") return;
      const config = parseAskInboxConfig(result.values);
      syncedEnabled = config.inlineChatAnnotations;
      if (resolvedHostId) {
        syncInlineChatAnnotationsEnabled(resolvedHostId, syncedEnabled);
      } else {
        applyInlineAnnotationsRegistration(syncedEnabled);
      }
    })
    .catch(() => {});

  const removeNotificationOpen = client.onNotificationOpen(({ event, openScreen }) => {
    const agentId = typeof event.data?.agentId === "string" ? event.data.agentId : undefined;
    const cardId = typeof event.data?.cardId === "string" ? event.data.cardId : undefined;
    openScreen({
      screenId: ASK_INBOX_SCREEN_ID,
      ...(agentId || cardId
        ? { params: { ...(agentId ? { agentId } : {}), ...(cardId ? { cardId } : {}) } }
        : {}),
    });
  });

  return () => {
    disposed = true;
    unregisterHostController?.();
    unregisterHostController = null;
    removeChatTransformer?.();
    removeChatTransformer = null;
    removeAnnotationSurfaces?.();
    removeAnnotationSurfaces = null;
    removeChatAnnotationRenderer();
    disconnectRpc();
    removeNotificationOpen();
    removeTimelineCard();
    removeChatFooterCard();
    for (const cleanup of actionCleanups.reverse()) cleanup();
    removeSidebarView();
    removeSidebar();
    removeSettings();
    removeScreen();
  };
}
