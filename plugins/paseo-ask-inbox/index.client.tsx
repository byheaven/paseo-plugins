import { settingsRpc } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { registerAnnotationSurfaces } from "./client/annotation-surfaces";
import {
  attachChatAnnotationStorage,
  registerInlineChatAnnotationsController,
  syncInlineChatAnnotationsEnabled,
} from "./client/chat-annotation-store";
import { registerCardAnchors, registerCardAnswers } from "./client/card-anchors";
import { createChatMessageTransformer } from "./client/chat-message-annotator";
import { ChatMessageWithCards } from "./client/chat-message-with-cards";
import { BotChatTracker } from "./client/bot-chat-tracker";
import { BotDraftItem } from "./client/bot-draft-item";
import { cycleNextBot, selectBotSlot, type BotNavigationSurface } from "./client/bot-navigation";
import { BotSidebarHeaderItem } from "./client/bot-sidebar-grid";
import { ASK_INBOX_ACTIONS, BOT_SLOTS } from "./client/inbox-actions";
import { WorkspaceEngineBadge } from "./client/engine-icon";
import { ChatFooterEntryScrollAnchor } from "./client/entry-scroll-anchor";
import {
  attachEntryScrollStorage,
  syncScrollToLatestReplyTopEnabled,
} from "./client/entry-scroll-store";
import { AskInboxScreen } from "./client/inbox-screen";
import { createInboxSidebarView } from "./client/inbox-sidebar-view";
import {
  AskCardAnswer,
  AskCardCall,
  ChatFooterAskCard,
  InlineAskCard,
  registerChatFooterAskCardActive,
} from "./client/inline-ask-card";
import { attachReplyFoldStorage, syncReplyFoldEnabled } from "./client/reply-fold-store";
import { registerReplyFolding } from "./client/reply-folding";
import { ChatReadingTracker } from "./client/reply-reading-tracker";
import { connectInboxHostRpc } from "./client/rpc-bridge";
import { ChatFooterGoalConfirmCard } from "./client/goal-confirm-card";
import { registerChatFooterGoalConfirmCardActive } from "./client/goal-confirm-store";
import { ChatFooterSecretCard } from "./client/secret-card";
import {
  openProactiveSecretComposer,
  registerChatFooterSecretCardActive,
} from "./client/secret-runtime-store";
import { createAskInboxSettings } from "./client/settings-screen";
import { hasAnchoredCardForHash } from "./client/settled-card-store";
import { AskInboxSidebarItem } from "./client/sidebar-item";
import { TaskCommTimelineRow } from "./client/timeline-noise";
import {
  webChatAnnotationStorageAdapter,
  webEntryScrollStorageAdapter,
  webReplyFoldStorageAdapter,
} from "./client/web";
import {
  ASK_CARD_ANSWER_TIMELINE_KIND,
  ASK_CARD_CALL_TIMELINE_KIND,
  ASK_CARD_TIMELINE_KIND,
  ASK_CARD_TIMELINE_VERSION,
  askCardAnswerDataSchema,
  askCardCallDataSchema,
  askCardDataSchema,
} from "./shared/ask-card";
import {
  CHAT_ANNOTATION_TIMELINE_KIND,
  CHAT_ANNOTATION_TIMELINE_VERSION,
  chatAnnotationTimelineDataSchema,
} from "./shared/chat-annotations";
import { askInboxSettings, parseAskInboxConfig } from "./shared/settings";
import {
  NO_REPLY_HIDE_TRANSFORMER_ID,
  TASK_COMM_HANDOFF_TRANSFORMER_ID,
  TASK_COMM_TIMELINE_KIND,
  TASK_COMM_TIMELINE_VERSION,
  TASK_COMM_TOOL_TRANSFORMER_ID,
  taskCommTimelineDataSchema,
  transformNoReplyAssistantMessage,
  transformSystemHandoffUserMessage,
  transformTaskCommToolCall,
} from "./shared/timeline-noise";
import { inboxNoticeParams } from "./shared/inbox-navigation";
import { ASK_INBOX_SCREEN_ID } from "./shared/types";
import { ASK_INBOX_SIDEBAR_VIEW_ID } from "./shared/workspace-sidebar-groups";

export default function contribute(client: PluginClientContext) {
  attachChatAnnotationStorage(webChatAnnotationStorageAdapter);
  attachEntryScrollStorage(webEntryScrollStorageAdapter);
  attachReplyFoldStorage(webReplyFoldStorageAdapter);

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
  const removeBotSidebar = client.addSidebarHeaderItem({
    id: "ask-inbox-bots",
    title: "Bots",
    Component: BotSidebarHeaderItem,
  });

  const removeBotChatTracker =
    typeof client.addComposerPillItem === "function"
      ? client.addComposerPillItem({
          id: "ask-inbox-bot",
          title: "Bot 会话跟随",
          Component: BotChatTracker,
        })
      : () => {};

  const removeBotDraftItem =
    typeof client.addComposerItem === "function"
      ? client.addComposerItem({ id: "ask-inbox-bot-draft", Component: BotDraftItem })
      : () => {};

  const InboxSidebarView = createInboxSidebarView(client.openScreen);
  const removeSidebarView =
    typeof client.addSidebarView === "function"
      ? client.addSidebarView({
          id: ASK_INBOX_SIDEBAR_VIEW_ID,
          title: "收件箱优先",
          description: "全高跨主机收件箱，下方是 Bots 和当前 Bot 的 Workspaces，默认仅展开运行中，并记住折叠状态。",
          Component: InboxSidebarView,
        })
      : () => {};

  const removeEngineBadge =
    typeof client.addWorkspaceRowBadgeItem === "function"
      ? client.addWorkspaceRowBadgeItem({
          id: "session-engine",
          title: "执行引擎",
          icon: "Bot",
          Component: WorkspaceEngineBadge,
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
    // A mounted sidebar handles these with its own tab navigation. `run` covers a hidden sidebar.
    const botActions = [
      {
        id: ASK_INBOX_ACTIONS.botNext,
        title: "切换到下一个 Bot",
        combo: "Mod+Alt+B",
        run: cycleNextBot,
      },
      ...BOT_SLOTS.map((slot) => ({
        id: ASK_INBOX_ACTIONS[`botSlot${slot}`],
        title: `切换到第 ${slot} 个 Bot`,
        // Avoid macOS Paseo Desktop's built-in Cmd+Alt+Digit "Jump to tab" shortcut.
        combo: `Ctrl+Alt+${slot}`,
        run: (surface: BotNavigationSurface) => selectBotSlot(slot, surface),
      })),
    ];
    for (const { id, title, combo, run } of botActions) {
      actionCleanups.push(
        client.addAction({
          id,
          title,
          icon: "Bot",
          context: "global",
          async run({ openScreen }) {
            await run({
              openScreen,
              // An action has no toast. The Bot is still selected when the sidebar comes back.
              notify: (message) => console.warn(`[ask-inbox] ${message}`),
            });
          },
        }),
        client.addKeybinding({ action: id, combo }),
        client.addCommandCenterItem({
          id: id.replaceAll(".", "-"),
          action: id,
          keywords: ["bot", "助手", "切换", "workspaces"],
        }),
      );
    }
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
        const unregisterSecretFlag = registerChatFooterSecretCardActive();
        const unregisterGoalConfirmFlag = registerChatFooterGoalConfirmCardActive();
        const removeFooter = client.addChatFooterItem({
          id: "ask-inbox-pending-card",
          Component: ChatFooterAskCard,
        });
        const removeGoalConfirmFooter = client.addChatFooterItem({
          id: "ask-inbox-goal-confirm-card",
          Component: ChatFooterGoalConfirmCard,
        });
        const removeSecretFooter = client.addChatFooterItem({
          id: "ask-inbox-secret-card",
          Component: ChatFooterSecretCard,
        });
        const removeEntryScrollFooter = client.addChatFooterItem({
          id: "ask-inbox-entry-scroll-anchor",
          Component: ChatFooterEntryScrollAnchor,
        });
        const removeReadingTracker = client.addChatFooterItem({
          id: "ask-inbox-reply-reading-tracker",
          Component: ChatReadingTracker,
        });
        return () => {
          removeReadingTracker();
          removeEntryScrollFooter();
          removeSecretFooter();
          removeGoalConfirmFooter();
          removeFooter();
          unregisterGoalConfirmFlag();
          unregisterSecretFlag();
          unregisterFlag();
        };
      })();

  // Only register /secret when addChatFooterItem can mount the proactive card in chat (Finding #12).
  const removeSecretSlashCommand =
    Boolean(client.addChatFooterItem) && typeof client.addSlashCommand === "function"
      ? client.addSlashCommand({
          name: "secret",
          description: "安全注入一次性密码、API Key 或 Bitwarden 密钥（零明文）",
          argumentHint: "[标签]",
          context: "agent",
          onSubmit({ agent, args }) {
            openProactiveSecretComposer(agent.hostId, agent.id, args);
          },
        })
      : () => {};

  const removeTimelineCard = client.addTimelineRenderer({
    kind: ASK_CARD_TIMELINE_KIND,
    version: ASK_CARD_TIMELINE_VERSION,
    schema: askCardDataSchema,
    Component: InlineAskCard,
  });

  const removeAskCardCall = client.addTimelineRenderer({
    kind: ASK_CARD_CALL_TIMELINE_KIND,
    version: 1,
    schema: askCardCallDataSchema,
    Component: AskCardCall,
  });

  const removeAskCardAnswer = client.addTimelineRenderer({
    kind: ASK_CARD_ANSWER_TIMELINE_KIND,
    version: 1,
    schema: askCardAnswerDataSchema,
    Component: AskCardAnswer,
  });
  const removeTaskCommRenderer = client.addTimelineRenderer({
    kind: TASK_COMM_TIMELINE_KIND,
    version: TASK_COMM_TIMELINE_VERSION,
    schema: taskCommTimelineDataSchema,
    Component: TaskCommTimelineRow,
  });
  const removeCardAnswers = registerCardAnswers(client);
  const removeTaskCommToolTransformer =
    typeof client.addTimelineTransformer === "function"
      ? client.addTimelineTransformer({
          id: TASK_COMM_TOOL_TRANSFORMER_ID,
          query: { itemType: "tool_call" },
          transform: transformTaskCommToolCall,
        })
      : () => {};
  const removeTaskCommHandoffTransformer =
    typeof client.addTimelineTransformer === "function"
      ? client.addTimelineTransformer({
          id: TASK_COMM_HANDOFF_TRANSFORMER_ID,
          query: { itemType: "user_message" },
          transform: transformSystemHandoffUserMessage,
        })
      : () => {};
  let resolvedHostId: string | null = null;
  // Before the other reply transformers: it has to see every reply, and Paseo stops at the first
  // one that returns something.
  const replyFolding = registerReplyFolding(client);
  const removeNoReplyTransformer =
    typeof client.addTimelineTransformer === "function"
      ? client.addTimelineTransformer({
          id: NO_REPLY_HIDE_TRANSFORMER_ID,
          query: { itemType: "assistant_message" },
          transform: (input) =>
            transformNoReplyAssistantMessage(input, {
              hasAnchoredCard: (hash) => hasAnchoredCardForHash(resolvedHostId, hash),
            }),
        })
      : () => {};

  const removeChatAnnotationRenderer = client.addTimelineRenderer({
    kind: CHAT_ANNOTATION_TIMELINE_KIND,
    version: CHAT_ANNOTATION_TIMELINE_VERSION,
    schema: chatAnnotationTimelineDataSchema,
    Component: ChatMessageWithCards,
  });
  const cardAnchors = registerCardAnchors(client);

  let disposed = false;
  let syncedEnabled = true;
  let syncedScrollToLatestReplyTop = true;
  let syncedFoldLongReplies: boolean | null = null;
  let userToggledInSession = false;
  let removeChatTransformer: (() => void) | null = null;
  let removeAnnotationSurfaces: (() => void) | null = null;
  let unregisterHostController: (() => void) | null = null;

  const applyInlineAnnotationsRegistration = (enabled: boolean) => {
    if (disposed) return;
    if (enabled) {
      if (!removeChatTransformer && typeof client.addTimelineTransformer === "function") {
        removeChatTransformer = client.addTimelineTransformer(
          createChatMessageTransformer((hash) => hasAnchoredCardForHash(resolvedHostId, hash)),
        );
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
    cardAnchors.setAnnotationsEnabled(enabled);
    replyFolding.setAnnotationsEnabled(enabled);
  };

  applyInlineAnnotationsRegistration(true);

  const disconnectRpc = connectInboxHostRpc(client, {
    onRegistered(serverId) {
      resolvedHostId = serverId;
      cardAnchors.setHost(serverId);
      replyFolding.setHost(serverId);
      unregisterHostController = registerInlineChatAnnotationsController(serverId, (enabled, source) => {
        if (source === "user") userToggledInSession = true;
        applyInlineAnnotationsRegistration(enabled);
      });
      if (!userToggledInSession) syncInlineChatAnnotationsEnabled(serverId, syncedEnabled);
      syncScrollToLatestReplyTopEnabled(serverId, syncedScrollToLatestReplyTop);
      if (syncedFoldLongReplies !== null) syncReplyFoldEnabled(serverId, syncedFoldLongReplies);
    },
  });

  void client
    .rpc(settingsRpc(askInboxSettings.id).read, {})
    .then((result) => {
      if (disposed || result.status !== "ready") return;
      const config = parseAskInboxConfig(result.values);
      syncedScrollToLatestReplyTop = config.scrollToLatestReplyTop;
      syncedFoldLongReplies = config.foldLongReplies;
      if (resolvedHostId) {
        syncScrollToLatestReplyTopEnabled(resolvedHostId, syncedScrollToLatestReplyTop);
        syncReplyFoldEnabled(resolvedHostId, syncedFoldLongReplies);
      }
      if (userToggledInSession) return;
      syncedEnabled = config.inlineChatAnnotations;
      if (resolvedHostId) {
        syncInlineChatAnnotationsEnabled(resolvedHostId, syncedEnabled);
      } else {
        applyInlineAnnotationsRegistration(syncedEnabled);
      }
    })
    .catch(() => {});

  const removeNotificationOpen = client.onNotificationOpen(({ event, navigation, openScreen }) => {
    const data = event.data;
    if (
      data?.openTarget === "agent" &&
      typeof data.agentId === "string" &&
      data.agentId
    ) {
      navigation.openAgent({
        agentId: data.agentId,
        ...(typeof data.serverId === "string" && data.serverId
          ? { serverId: data.serverId }
          : {}),
      });
      return;
    }
    openScreen({
      screenId: ASK_INBOX_SCREEN_ID,
      params: inboxNoticeParams(data),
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
    cardAnchors.dispose();
    replyFolding.dispose();
    removeChatAnnotationRenderer();
    disconnectRpc();
    removeNotificationOpen();
    removeTimelineCard();
    removeAskCardCall();
    removeNoReplyTransformer();
    removeTaskCommHandoffTransformer();
    removeTaskCommToolTransformer();
    removeCardAnswers();
    removeTaskCommRenderer();
    removeAskCardAnswer();
    removeSecretSlashCommand();
    removeChatFooterCard();
    for (const cleanup of actionCleanups.reverse()) cleanup();
    removeEngineBadge();
    removeSidebarView();
    removeBotDraftItem();
    removeBotChatTracker();
    removeBotSidebar();
    removeSidebar();
    removeSettings();
    removeScreen();
  };
}
