import {
  type PluginClientContext,
  type PluginScreenProps,
  useActionScope,
  useRpc,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { type ComponentType, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { buildStableMessageId, designChatPrompt } from "../shared/prompts";
import { type DesignView, listLaunchModels, type WorkspaceAgentSummary } from "../shared/rpc";
import { designCanvasSettings } from "../shared/settings";
import { type DesignTarget, listCatalog, storageCanvasApi, useCanvasCalls } from "./canvas-api";
import { homeDesignAt, markHomeDirty } from "./cross-host-home-store";
import { DesignHistory, type DesignOnCanvas } from "./design-history";
import { HOME_SCREEN_ID } from "./home";
import { messages } from "./i18n";
import { MobileCanvas } from "./mobile-canvas";
import { DESIGN_SCREEN_ID, openDesignFromHome, showWorkspaceCanvas } from "./open";
import { StartChat } from "./start-chat";
import { type CanvasApi, type CanvasHandle, type DesignList, mountCanvas, type PersistedCommentDraft, type Translate } from "./web/canvas";
import { pickImage, pickZip } from "./web/files";

export { DESIGN_SCREEN_ID };

/** Stands for the chat that the first message starts, wherever the canvas expects one to send to. */
const NEW_CHAT_ID = "new-chat";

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

export function designScreen(client: PluginClientContext): ComponentType<PluginScreenProps> {
  return function BoundDesignScreen(props) {
    const { storageKey, slug, serverId } = props.params;
    if (!storageKey || !slug) return null;
    const { id } = props.host;
    const place = placeOn(id, { serverId: serverId ?? id, storageKey, slug });
    if (!place) return <NotOnHost {...props} />;
    return (
      <DesignScreen
        key={`${id}/${place.storageKey}/${place.slug}`}
        {...props}
        client={client}
        storageKey={place.storageKey}
        initialSlug={place.slug}
      />
    );
  };
}

/**
 * The app's host picker keeps the page's address, while each computer stores the same design under its own key.
 * The same key on another computer can belong to another project, so only what Home matched up is followed.
 */
function placeOn(
  serverId: string,
  opened: { serverId: string; storageKey: string; slug: string },
): { storageKey: string; slug: string } | null {
  if (opened.serverId === serverId) return opened;
  const known = homeDesignAt(opened.serverId, opened.storageKey, opened.slug);
  const here = known?.versionSources.find((source) => source.serverId === serverId)?.design;
  return here?.storageKey ? { storageKey: here.storageKey, slug: here.slug } : null;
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

/** A design nobody is working on right now. It can be looked at and edited; a message turns it into a task. */
function DesignScreen({
  client,
  storageKey,
  initialSlug,
  host,
  theme,
  layout,
  navigation,
  openScreen,
}: PluginScreenProps & { client: PluginClientContext; storageKey: string; initialSlug: string }) {
  const { t: translate, locale } = useTranslation(messages);
  const t = translate as unknown as Translate;
  const toast = useToast();
  const settings = useSettings(designCanvasSettings);
  const livingEnabled = settings.status !== "ready" || settings.values.livingCatchupEnabled;
  const placement = settings.status === "ready" ? settings.values.defaultPlacement : "explorer";
  const useMobileStage = Platform.OS !== "web" || layout.compact;
  const target = useMemo<DesignTarget>(() => ({ storageKey }), [storageKey]);
  const draftKey = `${host.id}/${storageKey}/${initialSlug}`;

  const [slug, setSlug] = useState(initialSlug);
  const [draft, setDraft] = useState(() => drafts.get(draftKey) ?? emptyDraft());
  const [provider, setProvider] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [writing, setWriting] = useState(false);
  const [history, setHistory] = useState<DesignOnCanvas | null>(null);
  const [reloads, setReloads] = useState(0);
  const [missing, setMissing] = useState(false);
  const [commentDraftBySlug, setCommentDraftBySlug] = useState<Record<string, PersistedCommentDraft | null>>({});
  const commentDrafts = useRef(commentDraftBySlug);
  commentDrafts.current = commentDraftBySlug;
  const keepCommentDraft = useCallback((about: string, comment: PersistedCommentDraft | null) => {
    setCommentDraftBySlug((known) => ({ ...known, [about]: comment }));
  }, []);

  const callListLaunchModels = useRpc(listLaunchModels);
  const { data: models } = useQuery({
    queryKey: ["launch-models", "none", "none"],
    queryFn: () => callListLaunchModels({ workspaceId: null }),
    staleTime: 30_000,
  });

  const calls = useCanvasCalls();
  const latest = useRef({ calls, navigation, openScreen, placement, compact: layout.compact, provider, slug, t });
  latest.current = { calls, navigation, openScreen, placement, compact: layout.compact, provider, slug, t };
  const isStarting = useRef(false);
  // The app hides a page that was left rather than unmounting it, and a hidden one has no active scope.
  const scope = useActionScope("design");
  const isInFront = useRef(false);
  useEffect(() => {
    isInFront.current = scope !== null;
    return () => {
      isInFront.current = false;
    };
  }, [scope]);
  const listed = useRef<DesignList | null>(null);
  const shown = useRef<DesignView | null>(null);

  const writeText = (next: string) => {
    const changed = { ...draft, text: next };
    setDraft(changed);
    if (next) drafts.set(draftKey, changed);
    else drafts.delete(draftKey);
  };

  const startChat = useCallback(
    async (prompt: string, messageId: string, about: string): Promise<void> => {
      if (isStarting.current) throw new Error(latest.current.t("startingChat"));
      isStarting.current = true;
      setStarting(true);
      try {
        const chosen = latest.current.provider;
        const { workspaceId, agentId } = await latest.current.calls.startDesignChat({
          storageKey,
          slug: about,
          prompt,
          messageId,
          ...(chosen ? { provider: chosen } : {}),
        });
        markHomeDirty();
        const { navigation: go, compact, placement: place } = latest.current;
        // The canvas still has to note what it sent before this page is left.
        setTimeout(() => {
          if (!isInFront.current) return;
          if (compact) go?.openAgent({ agentId });
          else {
            showWorkspaceCanvas(client, go, { workspaceId, agentId, slug: about, placement: place }).catch(
              (error: unknown) => console.warn("[design-canvas] Could not show the design beside its new chat:", error),
            );
          }
        }, 300);
      } catch (error) {
        throw new Error(latest.current.t("startChatFailed", { reason: reasonOf(error) }));
      } finally {
        isStarting.current = false;
        setStarting(false);
      }
    },
    [client, storageKey],
  );

  const sendText = async () => {
    const design = shown.current;
    const words = draft.text.trim();
    if (!words) return;
    try {
      await startChat(
        designChatPrompt(slug, design?.manifest ?? null, words, design?.storagePath ?? listed.current?.storagePath),
        buildStableMessageId("chat", slug, [draft.id, words]),
        slug,
      );
      // Whoever left meanwhile may have come back and written on.
      if (drafts.get(draftKey)?.text === draft.text) drafts.delete(draftKey);
      setDraft(emptyDraft());
      setWriting(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  };

  /** The helper that is catching the design up with its code, when it asks for something. */
  const openAgent = useCallback((agentId: string) => latest.current.navigation?.openAgent({ agentId }), []);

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
        if (!listed.current) setMissing(!list.designs.some((design) => design.slug === initialSlug));
        listed.current = list;
        return { ...list, workspaceId: null, storageKey };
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
          navigation: latest.current.navigation,
          serverId: host.id,
          source: entry.source,
          repositoryId: entry.repositoryId,
          designId: entry.designId,
          remoteCommit: entry.remoteCommit,
          remoteContentDigest: entry.remoteContentDigest,
          workspaceId: entry.workspaceId,
          storageKey: entry.storageKey,
          slug: entry.slug,
          placement: latest.current.placement,
          compact: latest.current.compact,
        });
      },
      pickZip,
      pickImage,
      sendToAgent: (_agentId, prompt, messageId, about) => startChat(prompt, messageId, about),
    };
  }, [client, host.id, initialSlug, livingEnabled, startChat, storageKey, target]);

  const newChat = useMemo<WorkspaceAgentSummary[]>(
    () => [{ id: NEW_CHAT_ID, title: t("newChatName"), provider: "", model: null, status: "idle", updatedAt: null }],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [locale],
  );

  const hostRef = useRef<View>(null);
  const handleRef = useRef<CanvasHandle | null>(null);
  useEffect(() => {
    if (useMobileStage || missing) return;
    const element = hostRef.current as unknown as HTMLElement | null;
    if (!element) return;
    const handle = mountCanvas({
      host: element,
      t,
      api,
      theme: theme.colors,
      initialSlug,
      pinnedSlug: initialSlug,
      startsChat: true,
      initialAgents: newChat,
      initialActiveLeftAgentId: NEW_CHAT_ID,
      onOpenAgent: openAgent,
      onShowHistory: showHistory,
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
  }, [api, initialSlug, locale, keepCommentDraft, missing, newChat, openAgent, showHistory, useMobileStage]);

  useEffect(() => {
    handleRef.current?.setTheme(theme.colors);
  }, [theme]);

  const composer = (
    <StartChat
      text={draft.text}
      onText={writeText}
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

  if (missing) return <NotOnHost host={host} theme={theme} openScreen={openScreen} />;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {useMobileStage ? (
        <>
          <MobileCanvas
            api={api}
            t={t}
            theme={theme.colors}
            fontSize={theme.fontSize}
            selectedSlug={slug}
            onSlugChange={(next) => next && setSlug(next)}
            liveAgents={newChat}
            activeLeftAgentId={NEW_CHAT_ID}
            agentStatus={null}
            startsChat
            onOpenAgent={openAgent}
            commentDraftBySlug={commentDraftBySlug}
            onCommentDraftChange={keepCommentDraft}
            onBackToChat={() => setWriting(true)}
            onShowHistory={showHistory}
            reloads={reloads}
          />
          <Modal open={writing} onOpenChange={(open) => starting || setWriting(open)} title={t("startChat")}>
            <Modal.Content>{composer}</Modal.Content>
          </Modal>
        </>
      ) : (
        <>
          <View ref={hostRef} style={{ flex: 1, position: "relative", overflow: "hidden" }} />
          <View style={{ padding: 12, borderTopWidth: 1, borderColor: theme.colors.border }}>
            <View style={{ width: "100%", maxWidth: 760, alignSelf: "center" }}>{composer}</View>
          </View>
        </>
      )}
      <DesignHistory
        design={history}
        host={host}
        target={target}
        colors={theme.colors}
        locale={locale}
        t={t}
        navigation={navigation}
        compact={layout.compact}
        onClose={() => setHistory(null)}
        onRestored={() => {
          handleRef.current?.reload();
          setReloads((count) => count + 1);
        }}
      />
    </View>
  );
}
