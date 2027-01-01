import {
  type PluginClientContext,
  type PluginScreenProps,
  useActionScope,
  useAgent,
  useHosts,
  useRpc,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import { AgentChat, Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { type ComponentType, type ReactNode, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppState, Platform, Pressable, Text, View } from "react-native";
import { buildStableMessageId, designChatPrompt } from "../shared/prompts";
import { type DesignView, listLaunchModels, type WorkspaceAgentSummary } from "../shared/rpc";
import { designCanvasSettings } from "../shared/settings";
import { isOnlyClips } from "../shared/video";
import { type DesignTarget, listCatalog, storageCanvasApi, useCanvasCalls } from "./canvas-api";
import {
  archiveHomeDesign,
  getCrossHostHomeState,
  homeDesignAt,
  markHomeDesignSeen,
  markHomeDirty,
  refreshAllOnlineHosts,
  subscribeCrossHostHomeStore,
} from "./cross-host-home-store";
import { DesignHistory, type DesignOnCanvas } from "./design-history";
import { HOME_SCREEN_ID } from "./home";
import { messages } from "./i18n";
import { isRenderableComponent } from "./layout-helper";
import { MobileCanvas } from "./mobile-canvas";
import { useReducedMotion } from "./motion";
import { DESIGN_SCREEN_ID, openDesignFromHome } from "./open";
import { StartChat } from "./start-chat";
import { VideoStage } from "./video-stage";
import {
  type CanvasApi,
  type CanvasHandle,
  type ClipOnCanvas,
  type DesignList,
  mountCanvas,
  type PersistedCommentDraft,
  type Translate,
} from "./web/canvas";
import { pickImage, pickZip } from "./web/files";
import type { ThemeColors } from "./web/styles";

export { DESIGN_SCREEN_ID };

/** Stands for the chat that the first message starts, wherever the canvas expects one to send to. */
const NEW_CHAT_ID = "new-chat";
const CHAT_WIDTH = 400;
const FILL = { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 } as const;

/** A provider that fails to start answers with its whole crash report; the first line says what happened. */
function reasonOf(error: unknown): string {
  const lines = (error instanceof Error ? error.message : String(error)).split("\n").map((line) => line.trim());
  const [first = ""] = lines.filter(Boolean);
  return first.length > 160 ? `${first.slice(0, 160)}…` : first;
}

interface Draft {
  /** Stays the same until the message is sent, so sending it again from a new visit is not a second message. */
  id: string;
  text: string;
}

/** Unsent words survive leaving the page, like a draft in a chat does. */
const drafts = new Map<string, Draft>();

function emptyDraft(): Draft {
  return { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, text: "" };
}

interface Place {
  target: DesignTarget;
  slug: string;
}

function targetOf(at: { storageKey?: string; workspaceId?: string }): DesignTarget | null {
  return at.storageKey ? { storageKey: at.storageKey } : at.workspaceId ? { workspaceId: at.workspaceId } : null;
}

export function designScreen(client: PluginClientContext): ComponentType<PluginScreenProps> {
  return function BoundDesignScreen(props) {
    const { slug, serverId } = props.params;
    const target = targetOf(props.params);
    if (!target || !slug) return null;
    const { id } = props.host;
    const place = placeOn(id, serverId ?? id, { target, slug });
    if (!place) return <NotOnHost {...props} />;
    return (
      <DesignScreen
        key={`${id}/${place.target.storageKey ?? place.target.workspaceId}/${place.slug}`}
        {...props}
        client={client}
        place={place}
      />
    );
  };
}

/**
 * The app's host picker keeps the page's address, while each computer stores the same design under its own key.
 * The same key on another computer can belong to another project, so only what Home matched up is followed.
 */
function placeOn(serverId: string, openedOn: string, opened: Place): Place | null {
  if (openedOn === serverId) return opened;
  const known = homeDesignAt(openedOn, opened.target, opened.slug);
  const here = known?.versionSources.find((source) => source.serverId === serverId)?.design;
  const target = here && targetOf(here);
  return target ? { target, slug: here.slug } : null;
}

function NotOnHost({ host, theme, openScreen }: Pick<PluginScreenProps, "host" | "theme" | "openScreen">) {
  const { t } = useTranslation(messages);
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 14, padding: 24, backgroundColor: theme.colors.surface0 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 15, textAlign: "center" }}>
        {t("designNotOnHost", { host: host.label })}
      </Text>
      <Pressable
        accessibilityRole="button"
        onPress={() => openScreen({ screenId: HOME_SCREEN_ID })}
        style={({ pressed }) => ({
          minHeight: 40,
          justifyContent: "center",
          paddingHorizontal: 16,
          borderRadius: 10,
          backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
        })}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>{t("allDesigns")}</Text>
      </Pressable>
    </View>
  );
}

/** A design on the whole page. Its chat stays out of the way until asked for, and archiving takes one step. */
function DesignScreen({
  client,
  place,
  host,
  theme,
  layout,
  navigation,
  openScreen,
}: PluginScreenProps & { client: PluginClientContext; place: Place }) {
  const { t: translate, locale } = useTranslation(messages);
  const t = translate as unknown as Translate;
  const toast = useToast();
  const settings = useSettings(designCanvasSettings);
  const livingEnabled = settings.status !== "ready" || settings.values.livingCatchupEnabled;
  const { compact } = layout;
  const useMobileStage = Platform.OS !== "web" || compact;
  const reducedMotion = useReducedMotion();
  const { slug: initialSlug } = place;
  const { storageKey, workspaceId } = place.target;
  const target = useMemo<DesignTarget>(
    () => (storageKey ? { storageKey } : { workspaceId: workspaceId! }),
    [storageKey, workspaceId],
  );
  const scopeKey = `${host.id}/${storageKey ?? workspaceId}`;

  const [slug, setSlug] = useState(initialSlug);
  const draftKey = `${scopeKey}/${slug}`;
  const [draftState, setDraftState] = useState(() => ({ key: draftKey, draft: drafts.get(draftKey) ?? emptyDraft() }));
  if (draftState.key !== draftKey) setDraftState({ key: draftKey, draft: drafts.get(draftKey) ?? emptyDraft() });
  const { draft } = draftState;
  const [provider, setProvider] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [clip, setClip] = useState<ClipOnCanvas | null>(null);
  const [startedChats, setStartedChats] = useState<Record<string, string>>({});
  const [history, setHistory] = useState<DesignOnCanvas | null>(null);
  const [reloads, setReloads] = useState(0);
  const [commentDraftBySlug, setCommentDraftBySlug] = useState<Record<string, PersistedCommentDraft | null>>({});
  const commentDrafts = useRef(commentDraftBySlug);
  commentDrafts.current = commentDraftBySlug;
  const keepCommentDraft = useCallback((about: string, comment: PersistedCommentDraft | null) => {
    setCommentDraftBySlug((known) => ({ ...known, [about]: comment }));
  }, []);

  const calls = useCanvasCalls();
  const { data: listing, isError } = useQuery({
    queryKey: ["design-canvas:list", scopeKey, slug],
    queryFn: () => calls.listDesigns(target),
    placeholderData: (previous) => previous,
  });
  const card = useSyncExternalStore(subscribeCrossHostHomeStore, () => homeDesignAt(host.id, target, slug));
  const summary = listing?.designs.find((design) => design.slug === slug);
  const missing = Boolean(listing && !listing.designs.some((design) => design.slug === initialSlug));
  const known = summary ?? card;
  const isVideo = isOnlyClips(known);
  const title = known?.title ?? "";

  const { data: found, refetch: findChat } = useQuery({
    queryKey: ["design-canvas:chat", scopeKey, slug],
    queryFn: () => calls.findDesignPlace({ ...target, slug }),
  });
  const chatId = startedChats[slug] ?? (found?.isOwnChat ? found.agentId : null);
  const chat = useAgent(chatId ?? "", ({ title: name, status }) => ({ name, status }), (a, b) => a?.name === b?.name && a?.status === b?.status);
  const status = chatId ? (chat?.status ?? null) : null;
  const chatBusy = status === "running" || status === "initializing";
  const canShowChat = isRenderableComponent(AgentChat);

  const callListLaunchModels = useRpc(listLaunchModels);
  const { data: models } = useQuery({
    queryKey: ["launch-models", "none", "none"],
    queryFn: () => callListLaunchModels({ workspaceId: null }),
    staleTime: 30_000,
    enabled: chatOpen && !chatId,
  });

  const latest = useRef({ calls, navigation, openScreen, provider, chatId, slug, t });
  latest.current = { calls, navigation, openScreen, provider, chatId, slug, t };
  const isStarting = useRef(false);
  // The app hides a page that was left rather than unmounting it, and a hidden one has no active scope.
  const isInFront = useActionScope("design") !== null;

  const hosts = useHosts();
  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  // Without Home having been open first, nothing knows this design's card, which archiving needs.
  useEffect(() => {
    if (getCrossHostHomeState().home) return;
    void refreshAllOnlineHosts({ hosts: hostsRef.current, preferredHostId: host.id, waitForPending: true });
  }, [host.id]);

  // On leaving the page or the app as well: whatever the agent changed meanwhile happened in front of the user.
  useEffect(() => {
    if (!isInFront) return;
    const note = () => {
      const shownCard = homeDesignAt(host.id, target, slug);
      if (shownCard) markHomeDesignSeen(shownCard);
      else void latest.current.calls.markDesignSeen({ ...target, slug }).catch(() => {});
    };
    note();
    const appState = AppState.addEventListener("change", (state) => state !== "active" && note());
    return () => {
      appState.remove();
      note();
    };
  }, [host.id, isInFront, slug, target]);

  const listed = useRef<DesignList | null>(null);
  const shown = useRef<DesignView | null>(null);

  const keepDraft = (next: Draft) => {
    setDraftState({ key: draftKey, draft: next });
    if (next.text) drafts.set(draftKey, next);
    else drafts.delete(draftKey);
  };

  /** Sends to the design's own chat, which the first message creates. */
  const sendAbout = useCallback(
    async (prompt: string, messageId: string, about: string): Promise<void> => {
      if (isStarting.current) throw new Error(latest.current.t("startingChat"));
      isStarting.current = true;
      setStarting(true);
      try {
        const chosen = latest.current.chatId ? null : latest.current.provider;
        const { agentId } = await latest.current.calls.startDesignChat({
          ...target,
          slug: about,
          prompt,
          messageId,
          ...(chosen ? { provider: chosen } : {}),
        });
        setStartedChats((chats) => ({ ...chats, [about]: agentId }));
        markHomeDirty();
      } catch (error) {
        throw new Error(latest.current.t("startChatFailed", { reason: reasonOf(error) }));
      } finally {
        isStarting.current = false;
        setStarting(false);
      }
    },
    [target],
  );

  const sendText = async () => {
    const words = draft.text.trim();
    if (!words) return;
    const design = shown.current?.slug === slug ? shown.current : null;
    try {
      await sendAbout(
        designChatPrompt(slug, design?.manifest ?? null, words, design?.storagePath ?? listing?.storagePath),
        buildStableMessageId("chat", slug, [draft.id, words]),
        slug,
      );
      // Whoever left meanwhile may have come back and written on.
      if (drafts.get(draftKey)?.text === draft.text) drafts.delete(draftKey);
      setDraftState({ key: draftKey, draft: emptyDraft() });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  };

  /** A chat other than the design's own, such as the helper that catches it up with its code, opens in its tab. */
  const openAgent = useCallback((agentId: string) => {
    if (agentId === NEW_CHAT_ID || agentId === latest.current.chatId) setChatOpen(true);
    else latest.current.navigation?.openAgent({ agentId });
  }, []);

  const toggleChat = () => {
    if (!chatOpen && chatId && !canShowChat) {
      navigation?.openAgent({ agentId: chatId });
      return;
    }
    if (!chatOpen) void findChat();
    setChatOpen(!chatOpen);
  };
  const goHome = () => openScreen({ screenId: HOME_SCREEN_ID });
  const toggleArchived = () => {
    if (!card) return;
    archiveHomeDesign(card, !card.archived);
    goHome();
  };
  const page = useRef({ onBack: goHome, onChat: toggleChat, onArchive: toggleArchived });
  page.current = { onBack: goHome, onChat: toggleChat, onArchive: toggleArchived };

  const showHistory = useCallback((about: string) => {
    const summary = listed.current?.designs.find((design) => design.slug === about);
    setHistory({ slug: about, designId: summary?.designId ?? null, title: summary?.title ?? about });
  }, []);

  const api = useMemo<CanvasApi>(() => {
    const storage = storageCanvasApi(() => latest.current.calls, target, { livingEnabled });
    return {
      ...storage,
      listDesigns: async () => {
        const list = await latest.current.calls.listDesigns(target);
        listed.current = list;
        return { ...list, workspaceId: workspaceId ?? null, storageKey: storageKey ?? list.storageKey ?? null };
      },
      getDesign: async (wanted) => {
        const design = await storage.getDesign(wanted);
        shown.current = design;
        return design;
      },
      deleteDesign: async (gone) => {
        const trashedTo = await storage.deleteDesign(gone);
        if (gone === latest.current.slug) latest.current.openScreen({ screenId: HOME_SCREEN_ID });
        return trashedTo;
      },
      listAllDesigns: () => listCatalog(latest.current.calls, listed.current, latest.current.t("homeUnassignedProject"), null),
      openCatalogDesign: async (entry) => {
        await openDesignFromHome({
          client,
          serverId: host.id,
          source: entry.source,
          repositoryId: entry.repositoryId,
          designId: entry.designId,
          remoteCommit: entry.remoteCommit,
          remoteContentDigest: entry.remoteContentDigest,
          workspaceId: entry.workspaceId,
          storageKey: entry.storageKey,
          slug: entry.slug,
        });
      },
      pickZip,
      pickImage,
      sendToAgent: (_agentId, prompt, messageId, about) => sendAbout(prompt, messageId, about),
    };
  }, [client, host.id, livingEnabled, sendAbout, storageKey, target, workspaceId]);

  const chatTargetId = chatId ?? NEW_CHAT_ID;
  const chatName = chat?.name;
  const chats = useMemo<WorkspaceAgentSummary[]>(
    () => [{ id: chatTargetId, title: chatName || t("newChatName"), provider: "", model: null, status: "idle", updatedAt: null }],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [chatTargetId, chatName, locale],
  );
  const initialChats = useRef(chats);
  initialChats.current = chats;

  // Nothing until it is known which of the two this is. The canvas also says why the designs could not be listed.
  const showsCanvas = !isVideo && !missing && (Boolean(known) || isError);
  const hostRef = useRef<View>(null);
  const handleRef = useRef<CanvasHandle | null>(null);
  useEffect(() => {
    if (useMobileStage || !showsCanvas) return;
    const element = hostRef.current as unknown as HTMLElement | null;
    if (!element) return;
    const handle = mountCanvas({
      host: element,
      t,
      api,
      theme: theme.colors,
      initialSlug,
      pinnedSlug: initialSlug,
      initialShown: isInFront,
      startsChat: true,
      page: {
        onBack: () => page.current.onBack(),
        onChat: () => page.current.onChat(),
        onArchive: () => page.current.onArchive(),
      },
      initialAgents: initialChats.current,
      initialActiveLeftAgentId: initialChats.current[0]!.id,
      onOpenAgent: openAgent,
      onShowHistory: showHistory,
      onPlayClip: setClip,
      initialCommentDraftBySlug: commentDrafts.current,
      onCommentDraftChange: keepCommentDraft,
      onSlugChange: () => {},
    });
    handleRef.current = handle;
    return () => {
      handle.destroy();
      handleRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, initialSlug, locale, keepCommentDraft, openAgent, showHistory, showsCanvas, useMobileStage]);

  useEffect(() => {
    handleRef.current?.setTheme(theme.colors);
  }, [theme]);
  useEffect(() => {
    handleRef.current?.setShown(isInFront);
  }, [isInFront, api, locale, showsCanvas, useMobileStage]);
  const archived = card ? card.archived : null;
  useEffect(() => {
    handleRef.current?.setPage({ chatOpen, chatBusy, archived });
  }, [archived, chatBusy, chatOpen, api, locale, showsCanvas, useMobileStage]);
  useEffect(() => {
    handleRef.current?.setAgents(chats, chats[0]!.id);
    handleRef.current?.setAgentStatus(status);
  }, [chats, status, api, locale, showsCanvas, useMobileStage]);

  if (missing) return <NotOnHost host={host} theme={theme} openScreen={openScreen} />;

  const composer = (
    <StartChat
      text={draft.text}
      onText={(text) => keepDraft({ ...draft, text })}
      provider={provider}
      onProvider={setProvider}
      models={models}
      starting={starting}
      compact={useMobileStage}
      t={t}
      theme={theme.colors}
      onSend={() => void sendText()}
    />
  );
  const conversation = chatId && canShowChat ? <AgentChat agentId={chatId} testID="design-canvas-agent-chat" /> : null;
  const isBehindChat = useMobileStage && chatOpen;
  const stage = (start: ClipOnCanvas | null, onClose?: () => void) => (
    <VideoStage
      api={api}
      scope={scopeKey}
      slug={start?.slug ?? slug}
      hostLabel={host.label}
      start={start}
      agentId={chatTargetId}
      isShown={isInFront && !isBehindChat}
      compact={compact}
      theme={theme.colors}
      t={t}
      onClose={onClose}
    />
  );

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}>
      {isVideo ? (
        <PageBar
          title={title}
          compact={compact}
          chatOpen={chatOpen}
          chatBusy={chatBusy}
          archived={archived}
          colors={theme.colors}
          t={t}
          onBack={goHome}
          onChat={toggleChat}
          onArchive={toggleArchived}
        />
      ) : null}
      <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
        {useMobileStage ? null : (
          <ChatPanel open={chatOpen} reducedMotion={reducedMotion} colors={theme.colors}>
            {conversation ?? (
              <View style={{ flex: 1, justifyContent: "flex-end", padding: 14 }}>{composer}</View>
            )}
          </ChatPanel>
        )}
        <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
          {isVideo ? (
            stage(null)
          ) : !showsCanvas ? null : useMobileStage ? (
            <MobileCanvas
              api={api}
              t={t}
              theme={theme.colors}
              fontSize={theme.fontSize}
              selectedSlug={slug}
              onSlugChange={(next) => next && setSlug(next)}
              liveAgents={chats}
              activeLeftAgentId={chatTargetId}
              agentStatus={status}
              startsChat
              page={{ onBack: goHome, archived, onArchive: toggleArchived, chatBusy }}
              onPlayClip={setClip}
              onOpenAgent={openAgent}
              commentDraftBySlug={commentDraftBySlug}
              onCommentDraftChange={keepCommentDraft}
              onBackToChat={toggleChat}
              onShowHistory={showHistory}
              reloads={reloads}
            />
          ) : (
            <View ref={hostRef} style={{ flex: 1, position: "relative", overflow: "hidden" }} />
          )}
          {clip && !isVideo ? <View style={FILL}>{stage(clip, () => setClip(null))}</View> : null}
        </View>
      </View>
      {isBehindChat && conversation ? (
        <View style={[FILL, { backgroundColor: theme.colors.surface0 }]}>
          <PageBar title={title} compact colors={theme.colors} t={t} backLabel={t("chatHide")} onBack={toggleChat} />
          <View style={{ flex: 1, minHeight: 0 }}>{conversation}</View>
        </View>
      ) : null}
      {useMobileStage ? (
        <Modal
          open={chatOpen && !conversation}
          onOpenChange={(open) => starting || setChatOpen(open)}
          title={t("startChat")}
        >
          <Modal.Content>{composer}</Modal.Content>
        </Modal>
      ) : null}
      <DesignHistory
        design={history}
        host={host}
        target={target}
        colors={theme.colors}
        locale={locale}
        t={t}
        navigation={navigation}
        compact={compact}
        onClose={() => setHistory(null)}
        onRestored={() => {
          handleRef.current?.reload();
          setReloads((count) => count + 1);
        }}
      />
    </View>
  );
}

/** Beside the design, opened and closed without loading the chat again. */
function ChatPanel({
  open,
  reducedMotion,
  colors,
  children,
}: {
  open: boolean;
  reducedMotion: boolean;
  colors: ThemeColors;
  children: ReactNode;
}) {
  const [wasOpened, setWasOpened] = useState(open);
  if (open && !wasOpened) setWasOpened(true);
  const motion = {
    visibility: open ? "visible" : "hidden",
    transitionProperty: "width, visibility",
    transitionDuration: reducedMotion ? "0ms" : "240ms",
    transitionTimingFunction: "cubic-bezier(.2,.8,.2,1)",
  } as object;
  return (
    <View testID="design-canvas-chat-panel" style={[{ width: open ? CHAT_WIDTH : 0, overflow: "hidden" }, motion]}>
      <View style={{ width: CHAT_WIDTH, flex: 1, minHeight: 0, borderRightWidth: 1, borderColor: colors.border }}>
        {wasOpened ? children : null}
      </View>
    </View>
  );
}

function PageBar({
  title,
  compact,
  chatOpen = false,
  chatBusy = false,
  archived,
  backLabel,
  colors,
  t,
  onBack,
  onChat,
  onArchive,
}: {
  title: string;
  compact: boolean;
  chatOpen?: boolean;
  chatBusy?: boolean;
  /** Null until the design's card is known. */
  archived?: boolean | null;
  backLabel?: string;
  colors: ThemeColors;
  t: Translate;
  onBack: () => void;
  onChat?: () => void;
  onArchive?: () => void;
}) {
  const action = (label: string, icon: string, onPress: () => void, options: { on?: boolean; disabled?: boolean; dot?: boolean; testID?: string } = {}) => (
    <Pressable
      testID={options.testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: options.on, disabled: options.disabled }}
      disabled={options.disabled}
      onPress={onPress}
      style={(state) => ({
        width: compact ? 44 : 34,
        height: compact ? 44 : 34,
        borderRadius: 9,
        alignItems: "center",
        justifyContent: "center",
        opacity: options.disabled ? 0.4 : 1,
        backgroundColor: options.on
          ? colors.foreground
          : state.pressed || (state as { hovered?: boolean }).hovered
            ? colors.surface2
            : "transparent",
      })}
    >
      <Icon name={icon} size={18} color={options.on ? colors.surface0 : colors.foreground} />
      {options.dot ? (
        <View style={{ position: "absolute", top: 7, right: 6, width: 7, height: 7, borderRadius: 4, backgroundColor: colors.accent }} />
      ) : null}
    </Pressable>
  );
  return (
    <View
      style={{
        height: compact ? 54 : 52,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: compact ? 8 : 16,
        borderBottomWidth: 1,
        borderColor: colors.border,
      }}
    >
      {action(backLabel ?? t("allDesigns"), "ChevronLeft", onBack)}
      <Text accessibilityRole="header" numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: compact ? 16 : 15, fontWeight: "600" }}>
        {title}
      </Text>
      {onChat ? action(t(chatOpen ? "chatHide" : "chatShow"), "MessageSquare", onChat, { on: chatOpen, dot: chatBusy, testID: "design-canvas-chat" }) : null}
      {onArchive
        ? action(t(archived ? "homeUnarchive" : "homeArchive"), archived ? "ArchiveRestore" : "Archive", onArchive, {
            disabled: archived == null,
            testID: "design-canvas-archive",
          })
        : null}
    </View>
  );
}
