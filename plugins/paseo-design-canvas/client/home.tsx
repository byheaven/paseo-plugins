import {
  type PluginClientContext,
  type PluginScreenProps,
  type PluginSidebarItemProps,
  useRpc,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { type ComponentType, useMemo, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { getCover, getCoverImage, type HomeDesign, type HomeProject, listHome } from "../shared/rpc";
import { designCanvasSettings, type PanelPlacement } from "../shared/settings";
import { messages } from "./i18n";
import { PLUGIN_ICON_SVG } from "./icons";
import {
  type ArchivedSessionPromptInfo,
  createSessionAndOpenDesign,
  openDesignFromHome,
  restoreAndOpenDesign,
} from "./open";
import { PREVIEW_SCREEN_ID } from "./preview";
import { Thumbnail } from "./thumbnail";

export const HOME_SCREEN_ID = "home";

const CARD_MIN = 260;
const GAP = 20;
const THUMB_RATIO = 10 / 16;
const MAX_NATIVE_COVER_FETCH = 16;

type Colors = PluginScreenProps["theme"]["colors"];

export function HomeSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon={{ svg: PLUGIN_ICON_SVG }}
      active={currentScreen?.screenId === HOME_SCREEN_ID}
      onPress={() => openScreen({ screenId: HOME_SCREEN_ID })}
    />
  );
}

interface Card extends HomeDesign {
  workspaceId: string | null;
  storageKey: string | null;
  directory: string;
  where: string;
  orphaned: boolean;
  projectKey: string;
}

function projectKey(project: HomeProject): string {
  return project.workspaceId ?? `orphan:${project.storageKey ?? project.storagePath}`;
}

function projectLabel(project: HomeProject): string {
  return project.workspace && project.workspace !== project.project
    ? `${project.project} · ${project.workspace}`
    : project.project;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function relativeTime(at: number, now: number, locale: string): string {
  const seconds = Math.round((at - now) / 1000);
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [
    ["year", 31_536_000],
    ["month", 2_592_000],
    ["week", 604_800],
    ["day", 86_400],
    ["hour", 3_600],
    ["minute", 60],
  ];
  try {
    const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    for (const [unit, size] of steps) {
      if (Math.abs(seconds) >= size) return format.format(Math.round(seconds / size), unit);
    }
    return format.format(0, "minute");
  } catch {
    return new Date(at).toLocaleDateString();
  }
}

type PressState = { pressed: boolean; hovered?: boolean };

export function homeScreen(client: PluginClientContext): ComponentType<PluginScreenProps> {
  return function HomeScreen(props) {
    return <Home {...props} client={client} />;
  };
}

type SessionPrompt =
  | { kind: "archived"; info: ArchivedSessionPromptInfo }
  | { kind: "orphaned"; storageKey: string; directory: string; slug: string };

function Home({ theme, layout, navigation, openScreen, client }: PluginScreenProps & { client: PluginClientContext }) {
  const colors = theme.colors;
  const compact = layout.compact;
  const { t, locale } = useTranslation(messages);
  const callListHome = useRpc(listHome);
  const settings = useSettings(designCanvasSettings);
  const placement: PanelPlacement = settings.status === "ready" ? settings.values.defaultPlacement : "explorer";

  const home = useQuery({
    queryKey: ["home"],
    queryFn: () => callListHome({}),
    refetchInterval: 8000,
  });
  const projects = home.data?.projects ?? [];

  const cards = useMemo<Card[]>(
    () =>
      projects
        .flatMap((project) => {
          const pKey = projectKey(project);
          return project.designs.map((design) => ({
            ...design,
            workspaceId: project.workspaceId,
            storageKey: project.storageKey,
            directory: project.directory,
            where: projectLabel(project),
            orphaned: project.orphaned,
            projectKey: pKey,
          }));
        })
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [projects],
  );

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<string | null>(null);
  const [sessionPrompt, setSessionPrompt] = useState<SessionPrompt | null>(null);
  const [modalAction, setModalAction] = useState<"restore" | "new" | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);

  const designed = projects.filter((project) => project.designs.length > 0);
  const activeFilter = filter && designed.some((p) => projectKey(p) === filter) ? filter : null;
  const shown = activeFilter ? cards.filter((card) => card.projectKey === activeFilter) : cards;

  async function run(key: string, task: () => Promise<void>) {
    if (busy) return;
    setBusy(key);
    setError(null);
    try {
      await task();
    } catch (failure) {
      setError(t("error", { error: describe(failure) }));
    } finally {
      setBusy(null);
    }
  }

  function open(card: Card) {
    void run(`${card.projectKey}/${card.slug}`, async () => {
      const result = await openDesignFromHome({
        client,
        navigation,
        workspaceId: card.workspaceId,
        storageKey: card.storageKey,
        directory: card.directory,
        slug: card.slug,
        placement,
        compact,
      });
      if (result.kind === "archived") {
        setModalError(null);
        setSessionPrompt({ kind: "archived", info: result.info });
      } else if (result.kind === "orphaned") {
        setModalError(null);
        setSessionPrompt({
          kind: "orphaned",
          storageKey: result.storageKey,
          directory: result.directory,
          slug: result.slug,
        });
      }
    });
  }

  async function handleRestoreOriginal() {
    if (sessionPrompt?.kind !== "archived" || modalAction) return;
    setModalAction("restore");
    setModalError(null);
    try {
      await restoreAndOpenDesign({
        client,
        navigation,
        info: sessionPrompt.info,
        placement,
        compact,
      });
      setSessionPrompt(null);
      void home.refetch();
    } catch (failure) {
      setModalError(describe(failure));
    } finally {
      setModalAction(null);
    }
  }

  async function handleStartNewSession() {
    if (!sessionPrompt || modalAction) return;
    setModalAction("new");
    setModalError(null);
    try {
      const input =
        sessionPrompt.kind === "archived"
          ? {
              workspaceId: sessionPrompt.info.workspaceArchived ? null : sessionPrompt.info.workspaceId,
              storageKey: sessionPrompt.info.storageKey,
              slug: sessionPrompt.info.slug,
            }
          : {
              workspaceId: null,
              storageKey: sessionPrompt.storageKey,
              slug: sessionPrompt.slug,
            };
      await createSessionAndOpenDesign({
        client,
        navigation,
        ...input,
        placement,
        compact,
      });
      setSessionPrompt(null);
      void home.refetch();
    } catch (failure) {
      setModalError(describe(failure));
    } finally {
      setModalAction(null);
    }
  }

  function handleReadOnlyPreview() {
    if (!sessionPrompt) return;
    const storageKey = sessionPrompt.kind === "archived" ? sessionPrompt.info.storageKey : sessionPrompt.storageKey;
    const slug = sessionPrompt.kind === "archived" ? sessionPrompt.info.slug : sessionPrompt.slug;
    setSessionPrompt(null);
    if (storageKey) {
      openScreen({ screenId: PREVIEW_SCREEN_ID, params: { storageKey, slug } });
    }
  }

  const styles = useMemo(() => makeStyles(colors, compact), [colors, compact]);
  const now = Date.now();

  const modalStorageKey =
    sessionPrompt?.kind === "archived"
      ? sessionPrompt.info.storageKey
      : sessionPrompt?.kind === "orphaned"
        ? sessionPrompt.storageKey
        : null;

  return (
    <View style={styles.screen}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.listPane}>
        <View style={styles.inner}>
          {!compact || designed.length > 1 ? (
            <View style={styles.listHeader}>
              {!compact ? (
                <View style={styles.titleRow}>
                  <Text style={styles.heading}>{t("homeTitle")}</Text>
                  {cards.length > 0 ? (
                    <View style={styles.countPill}>
                      <Text style={styles.countPillText}>{shown.length}</Text>
                    </View>
                  ) : null}
                </View>
              ) : null}
              {designed.length > 1 ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.filters}
                >
                  {[null, ...designed.map((project) => projectKey(project))].map((id) => {
                    const on = activeFilter === id;
                    const project = designed.find((candidate) => projectKey(candidate) === id);
                    return (
                      <Pressable
                        key={id ?? "all"}
                        accessibilityRole="button"
                        accessibilityState={{ selected: on }}
                        onPress={() => setFilter(id)}
                        style={(state) => [
                          styles.filter,
                          on && styles.filterOn,
                          !on && (state as PressState).hovered && styles.hover,
                        ]}
                      >
                        <Text style={[styles.filterText, on && styles.filterTextOn]} numberOfLines={1}>
                          {project ? projectLabel(project) : t("allProjects")}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
              ) : null}
            </View>
          ) : null}

          {error ? <Text style={styles.error}>{error}</Text> : null}
          {home.error ? <Text style={styles.error}>{t("error", { error: describe(home.error) })}</Text> : null}

          {home.data && shown.length === 0 ? (
            <View style={styles.emptyBox}>
              <View style={styles.emptyIcon}>
                <Icon icon={{ svg: PLUGIN_ICON_SVG }} size={24} color={colors.accent} />
              </View>
              <Text style={styles.emptyHeading}>{t("emptyTitle")}</Text>
              <Text style={styles.emptyBody}>{t("emptyGuide")}</Text>
            </View>
          ) : null}

          <Grid
            cards={shown}
            colors={colors}
            styles={styles}
            compact={compact}
            busy={busy}
            kindLabelFor={(card) => {
              if (!card.kind) return null;
              if (card.kind === "prototype") return t("kind_prototype");
              if (card.kind === "wireframe") return t("kind_wireframe");
              if (card.kind === "slides") return t("kind_slides");
              return t("kind_other");
            }}
            artboardsLabelFor={(card) =>
              card.artboards > 0 ? t("artboards", { count: card.artboards }) : null
            }
            badgeFor={(card) =>
              card.orphaned ? t("orphanedBadge") : card.agentArchived ? t("agentArchivedBadge") : null
            }
            meta={(card) => [card.where, relativeTime(card.updatedAt, now, locale)].join(" · ")}
            commentsLabel={(card) =>
              card.openComments > 0 ? t("openComments", { count: card.openComments }) : null
            }
            onOpen={open}
          />
        </View>
      </ScrollView>

      <Modal
        open={sessionPrompt !== null}
        onOpenChange={(openNow) => {
          if (!openNow && !modalAction) setSessionPrompt(null);
        }}
        title={t("archivedModalTitle")}
      >
        <Modal.Content>
          {sessionPrompt?.kind === "archived" ? (
            <View style={{ gap: 12 }}>
              <Text style={{ color: colors.foreground, fontSize: 14, lineHeight: 20 }}>
                {t("archivedModalBody", {
                  title: sessionPrompt.info.title,
                  provider: sessionPrompt.info.model
                    ? `${sessionPrompt.info.provider}/${sessionPrompt.info.model}`
                    : sessionPrompt.info.provider,
                })}
              </Text>
              {sessionPrompt.info.workspaceArchived ? (
                <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>
                  {t("archivedModalWorkspaceNote")}
                </Text>
              ) : null}
              {!sessionPrompt.info.canRestore ? (
                <Text style={{ color: colors.statusWarning, fontSize: 13 }}>
                  {t("archivedModalCannotRestore", {
                    reason: sessionPrompt.info.restoreReason ?? "",
                  })}
                </Text>
              ) : null}
            </View>
          ) : sessionPrompt?.kind === "orphaned" ? (
            <Text style={{ color: colors.foreground, fontSize: 14, lineHeight: 20 }}>
              {t("readOnlyBanner")}
            </Text>
          ) : null}

          {modalError ? <Text style={styles.error}>{modalError}</Text> : null}

          <View style={styles.modalActions}>
            {sessionPrompt?.kind === "archived" && sessionPrompt.info.canRestore ? (
              <Pressable
                accessibilityRole="button"
                disabled={modalAction !== null}
                onPress={() => void handleRestoreOriginal()}
                style={(state) => [
                  styles.modalPrimary,
                  modalAction !== null && styles.disabled,
                  (state as PressState).hovered && styles.primaryHover,
                ]}
              >
                <Text style={styles.modalPrimaryText}>
                  {modalAction === "restore" ? t("archivedRestoring") : t("archivedRestore")}
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              accessibilityRole="button"
              disabled={modalAction !== null}
              onPress={() => void handleStartNewSession()}
              style={(state) => [
                sessionPrompt?.kind === "archived" && sessionPrompt.info.canRestore
                  ? styles.modalSecondary
                  : styles.modalPrimary,
                modalAction !== null && styles.disabled,
                (state as PressState).hovered && styles.hover,
              ]}
            >
              <Text
                style={
                  sessionPrompt?.kind === "archived" && sessionPrompt.info.canRestore
                    ? styles.modalSecondaryText
                    : styles.modalPrimaryText
                }
              >
                {modalAction === "new" ? t("archivedCreating") : t("archivedNewSession")}
              </Text>
            </Pressable>

            {modalStorageKey ? (
              <Pressable
                accessibilityRole="button"
                disabled={modalAction !== null}
                onPress={handleReadOnlyPreview}
                style={(state) => [styles.modalSecondary, (state as PressState).hovered && styles.hover]}
              >
                <Text style={styles.modalSecondaryText}>{t("archivedReadOnly")}</Text>
              </Pressable>
            ) : null}

            <Pressable
              accessibilityRole="button"
              disabled={modalAction !== null}
              onPress={() => setSessionPrompt(null)}
              style={(state) => [styles.modalGhost, (state as PressState).hovered && styles.hover]}
            >
              <Text style={styles.modalGhostText}>{t("cancel")}</Text>
            </Pressable>
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}

function Grid({
  cards,
  colors,
  styles,
  compact,
  busy,
  kindLabelFor,
  artboardsLabelFor,
  badgeFor,
  meta,
  commentsLabel,
  onOpen,
}: {
  cards: Card[];
  colors: Colors;
  styles: Styles;
  compact: boolean;
  busy: string | null;
  kindLabelFor: (card: Card) => string | null;
  artboardsLabelFor: (card: Card) => string | null;
  badgeFor: (card: Card) => string | null;
  meta: (card: Card) => string;
  commentsLabel: (card: Card) => string | null;
  onOpen: (card: Card) => void;
}) {
  const [width, setWidth] = useState(0);
  const columns = compact && width < 520 ? 1 : Math.max(1, Math.floor((width + GAP) / (CARD_MIN + GAP)));
  const cardWidth = width > 0 ? Math.floor((width - GAP * (columns - 1)) / columns) : 0;
  return (
    <View style={styles.grid} onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
      {cardWidth > 0
        ? cards.map((card, index) => (
            <DesignCard
              key={`${card.projectKey}/${card.slug}`}
              card={card}
              index={index}
              width={cardWidth}
              colors={colors}
              styles={styles}
              opening={busy === `${card.projectKey}/${card.slug}`}
              kindLabel={kindLabelFor(card)}
              artboardsLabel={artboardsLabelFor(card)}
              badge={badgeFor(card)}
              meta={meta(card)}
              commentsBadge={commentsLabel(card)}
              onOpen={() => onOpen(card)}
            />
          ))
        : null}
    </View>
  );
}

function DesignCard({
  card,
  index,
  width,
  colors,
  styles,
  opening,
  kindLabel,
  artboardsLabel,
  badge,
  meta,
  commentsBadge,
  onOpen,
}: {
  card: Card;
  index: number;
  width: number;
  colors: Colors;
  styles: Styles;
  opening: boolean;
  kindLabel: string | null;
  artboardsLabel: string | null;
  badge: string | null;
  meta: string;
  commentsBadge: string | null;
  onOpen: () => void;
}) {
  const callGetCover = useRpc(getCover);
  const callGetCoverImage = useRpc(getCoverImage);
  const coverKey = card.coverVersion ?? String(card.updatedAt);
  const hasLocation = Boolean(card.workspaceId || card.storageKey);

  const webCover = useQuery({
    queryKey: ["cover", card.projectKey, card.slug, coverKey],
    queryFn: () =>
      callGetCover(
        card.workspaceId
          ? { workspaceId: card.workspaceId, slug: card.slug }
          : { storageKey: card.storageKey!, slug: card.slug },
      ),
    enabled: Platform.OS === "web" && card.error === null && hasLocation,
    staleTime: 5 * 60_000,
    placeholderData: (previous) => previous,
  });

  const nativeCover = useQuery({
    queryKey: ["cover-image", card.projectKey, card.slug, coverKey],
    queryFn: () =>
      callGetCoverImage(
        card.workspaceId
          ? { workspaceId: card.workspaceId, slug: card.slug }
          : { storageKey: card.storageKey!, slug: card.slug },
      ),
    enabled: Platform.OS !== "web" && card.error === null && hasLocation && index < MAX_NATIVE_COVER_FETCH,
    staleTime: 5 * 60_000,
    placeholderData: (previous) => previous,
  });

  const thumbHeight = Math.round(width * THUMB_RATIO);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={card.title}
      onPress={onOpen}
      style={() => [{ width, opacity: opening ? 0.6 : 1 }]}
    >
      {(state) => (
        <>
          <View style={[styles.thumb, (state as PressState).hovered && styles.thumbHover]}>
            <Thumbnail
              cover={webCover.data?.cover ?? null}
              coverImageUrl={nativeCover.data?.dataUrl ?? null}
              width={width - 2}
              height={thumbHeight}
              background={colors.surface2}
              foreground={colors.foreground}
              muted={colors.foregroundMuted}
              border={colors.border}
              kindLabel={kindLabel}
              artboardsLabel={artboardsLabel}
            />
            {badge ? (
              <View style={styles.cardBadge}>
                <Text style={styles.cardBadgeText} numberOfLines={1}>
                  {badge}
                </Text>
              </View>
            ) : null}
            {commentsBadge ? (
              <View style={styles.commentPill}>
                <Text style={styles.commentPillText} numberOfLines={1}>
                  {commentsBadge}
                </Text>
              </View>
            ) : null}
          </View>
          <Text style={styles.cardTitle} numberOfLines={1}>
            {card.title}
          </Text>
          <Text style={styles.cardMeta} numberOfLines={1}>
            {card.error ?? meta}
          </Text>
        </>
      )}
    </Pressable>
  );
}

type Styles = ReturnType<typeof makeStyles>;

function makeStyles(colors: Colors, compact: boolean) {
  return {
    screen: { flex: 1, backgroundColor: colors.surface0 },
    listPane: { padding: compact ? 16 : 28, paddingBottom: compact ? 32 : 40 },
    inner: { width: "100%" as const, maxWidth: 1360, alignSelf: "center" as const, gap: compact ? 16 : 20 },
    listHeader: { gap: 12 },
    titleRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
    heading: { color: colors.foreground, fontSize: compact ? 20 : 22, fontWeight: "700" as const },
    countPill: {
      minWidth: 24,
      height: 22,
      paddingHorizontal: 7,
      borderRadius: 11,
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
    countPillText: { color: colors.foregroundMuted, fontSize: 12, fontWeight: "600" as const },
    filters: { flexDirection: "row" as const, gap: 8, paddingVertical: 2 },
    filter: {
      paddingHorizontal: 12,
      minHeight: 32,
      justifyContent: "center" as const,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      maxWidth: 260,
    },
    filterOn: { backgroundColor: colors.foreground, borderColor: colors.foreground },
    filterText: { color: colors.foreground, fontSize: 13, fontWeight: "500" as const },
    filterTextOn: { color: colors.surface0, fontWeight: "600" as const },
    hover: { backgroundColor: colors.surface2 },
    primaryHover: { opacity: 0.9 },
    disabled: { opacity: 0.45 },
    error: { color: colors.statusDanger, fontSize: 13 },
    emptyBox: {
      marginTop: compact ? 48 : 72,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      paddingHorizontal: 24,
      gap: 10,
    },
    emptyIcon: {
      width: 56,
      height: 56,
      borderRadius: 16,
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      marginBottom: 4,
    },
    emptyHeading: { color: colors.foreground, fontSize: 16, fontWeight: "600" as const, textAlign: "center" as const },
    emptyBody: {
      color: colors.foregroundMuted,
      fontSize: 13,
      lineHeight: 20,
      textAlign: "center" as const,
      maxWidth: 360,
    },
    grid: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: GAP },
    thumb: {
      position: "relative" as const,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: "hidden" as const,
      backgroundColor: colors.surface2,
    },
    thumbHover: { borderColor: colors.foregroundMuted },
    cardBadge: {
      position: "absolute" as const,
      right: 8,
      top: 8,
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 6,
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
    },
    cardBadgeText: { color: colors.foregroundMuted, fontSize: 11, fontWeight: "500" as const },
    commentPill: {
      position: "absolute" as const,
      left: 8,
      bottom: 8,
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 10,
      backgroundColor: colors.accent,
    },
    commentPillText: { color: colors.accentForeground, fontSize: 11, fontWeight: "600" as const },
    cardTitle: { color: colors.foreground, fontSize: 15, fontWeight: "600" as const, marginTop: 9 },
    cardMeta: { color: colors.foregroundMuted, fontSize: 12, marginTop: 3 },
    modalActions: { gap: 8, marginTop: 8 },
    modalPrimary: {
      height: 40,
      borderRadius: 9,
      backgroundColor: colors.accent,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      paddingHorizontal: 14,
    },
    modalPrimaryText: { color: colors.accentForeground, fontSize: 14, fontWeight: "600" as const },
    modalSecondary: {
      height: 40,
      borderRadius: 9,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      paddingHorizontal: 14,
    },
    modalSecondaryText: { color: colors.foreground, fontSize: 14, fontWeight: "500" as const },
    modalGhost: {
      height: 36,
      borderRadius: 9,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      paddingHorizontal: 14,
    },
    modalGhostText: { color: colors.foregroundMuted, fontSize: 13 },
  };
}
