import {
  type PluginClientContext,
  type PluginScreenProps,
  type PluginSidebarItemProps,
  useHosts,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, ScrollView, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { focusManager } from "@tanstack/react-query";
import {
  type ComponentType,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ActivityIndicator, Animated, LayoutAnimation, Platform, Pressable, Text, View } from "react-native";
import {
  type AggregatedHomeDesign,
  type AggregatedHomeProject,
  compareAggregatedCards,
  isUnseen,
  titleInProject,
} from "../shared/home-aggregate";
import { formatClock } from "../shared/video";
import {
  archiveHomeDesign,
  canTriggerForegroundRefresh,
  getArchiveNotice,
  getCrossHostHomeState,
  mutateHomeDesignStateCrossHost,
  noteForegroundRefresh,
  refreshAllOnlineHosts,
  runManualRemoteRefresh,
  subscribeCrossHostHomeStore,
} from "./cross-host-home-store";
import { useDesignCover } from "./cover";
import {
  type ConnectedDesignHostBridge,
  hasRegisteredDesignHost,
  openDesignOnHost,
  subscribeHostBridgeChanges,
} from "./host-bridge";
import { messages } from "./i18n";
import { PLUGIN_ICON_SVG } from "./icons";
import { isRenderableComponent } from "./layout-helper";
import { livingStaleMeta, type Translate } from "./living";
import { useReducedMotion } from "./motion";
import { type ScreenMovement, useNearScreen, useScreenMovement } from "./near-screen";
import { Thumbnail } from "./thumbnail";
import { type CardMotion, hasHover, trackCards } from "./web/card-motion";

export const HOME_SCREEN_ID = "home";

/** Covers the moment between asking for a design and seeing it. */
const REVEAL_MS = 500;
const BRIDGE_CHANGE_DEBOUNCE_MS = 80;
const CARD_MIN = 262;
const COLUMN_GAP = 22;
const THUMB_RATIO = 10 / 16;
const LEAVING_MS = 190;
const isWeb = Platform.OS === "web";

type Colors = PluginScreenProps["theme"]["colors"];
type PressState = { pressed: boolean; hovered?: boolean };

export function HomeSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon={{ svg: PLUGIN_ICON_SVG }}
      active={currentScreen?.screenId === HOME_SCREEN_ID}
      onPress={() => openScreen({ screenId: HOME_SCREEN_ID })}
    />
  );
}

interface ProjectSection {
  key: string;
  label: string;
  cards: AggregatedHomeDesign[];
}

interface OpeningCard {
  identityKey: string;
  label: string;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function relativeTime(at: number, now: number, locale: string, t: Translate): string {
  if (!at || at <= 0) return "";
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return t("homeJustNow");
  if (minutes < 60) return t("homeMinutesAgo", { n: String(minutes) });
  if (minutes < 1_440) return t("homeHoursAgo", { n: String(Math.round(minutes / 60)) });
  if (minutes < 10_080) return t("homeDaysAgo", { n: String(Math.round(minutes / 1_440)) });
  const date = new Date(at);
  const year = date.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" as const };
  return date.toLocaleDateString(locale, { month: "short", day: "numeric", ...year });
}

export function homeScreen(
  _client: PluginClientContext,
  bridge: ConnectedDesignHostBridge,
): ComponentType<PluginScreenProps> {
  return function HomeScreen(props) {
    return <Home {...props} bridge={bridge} />;
  };
}

function Home({ theme, layout, navigation, host, bridge }: PluginScreenProps & { bridge: ConnectedDesignHostBridge }) {
  const colors = theme.colors;
  const compact = layout.compact;
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const hosts = useHosts();
  const reducedMotion = useReducedMotion();

  // Ensure this screen's own installation is registered synchronously before the first batch fetch.
  useLayoutEffect(() => {
    bridge.ensureHost(host.id, host.label);
  }, [bridge, host.id, host.label]);

  const storeView = useSyncExternalStore(
    subscribeCrossHostHomeStore,
    getCrossHostHomeState,
    getCrossHostHomeState,
  );

  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  const hostIdRef = useRef(host.id);
  hostIdRef.current = host.id;

  const hostStatusKey = hosts.map(({ serverId, status }) => `${serverId}:${status}`).sort().join("|");

  // The list from last time is already on screen; this brings it up to date without another step.
  useEffect(() => {
    void refreshAllOnlineHosts({
      hosts: hostsRef.current,
      preferredHostId: hostIdRef.current,
      waitForPending: true,
    });
  }, [hostStatusKey, host.id]);

  const [bridgeRevision, setBridgeRevision] = useState(0);

  // Computers that connect late, or whose designs changed, are asked again on their own.
  useEffect(() => {
    const waiting = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsub = subscribeHostBridgeChanges(({ type, serverId }) => {
      if (type !== "home-changed") setBridgeRevision((prev) => prev + 1);
      if (serverId) waiting.add(serverId);
      timer ??= setTimeout(() => {
        timer = null;
        const onlyServerIds = [...waiting];
        waiting.clear();
        void refreshAllOnlineHosts({
          hosts: hostsRef.current,
          preferredHostId: hostIdRef.current,
          onlyServerIds,
        });
      }, BRIDGE_CHANGE_DEBOUNCE_MS);
    });
    return () => {
      if (timer !== null) clearTimeout(timer);
      unsub();
    };
  }, []);

  // Returning to foreground refreshes silently (throttled + diff-checked; zero redraw if unchanged).
  useEffect(() => {
    return focusManager.subscribe((focused) => {
      if (!focused || !canTriggerForegroundRefresh()) return;
      noteForegroundRefresh();
      void refreshAllOnlineHosts({
        hosts: hostsRef.current,
        preferredHostId: hostIdRef.current,
      });
    });
  }, []);

  const aggregated = storeView.home;
  const unavailableHosts = aggregated?.unavailableHosts ?? [];
  const snapshotNow = storeView.committedAtMs || Date.now();
  const movement = useScreenMovement();

  const [opening, setOpening] = useState<OpeningCard | null>(null);
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set());
  const [refreshingRemote, setRefreshingRemote] = useState(false);
  const [selectedProjectKey, setSelectedProjectKey] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);

  const labelForProject = useCallback(
    (project: AggregatedHomeProject) => {
      if (project.unassigned || !project.project.trim()) return t("homeUnassignedProject");
      return project.hostDisambiguator ? `${project.project} · ${project.hostDisambiguator}` : project.project;
    },
    [t],
  );

  const { archivedCount, sections, hasAnySyncRepo } = useMemo(() => {
    let archivedTotal = 0;
    let syncRepoFound = Boolean(aggregated?.hasSyncRepos);
    const built: ProjectSection[] = [];
    for (const project of aggregated?.projects ?? []) {
      syncRepoFound ||=
        project.repositoryId !== null &&
        ["allowed_private", "allowed_public", "blocked_unknown"].includes(project.syncPolicy ?? "");
      archivedTotal += project.designs.filter(({ archived }) => archived).length;
      const cards = project.designs.filter(({ archived }) => archived === showArchived).sort(compareAggregatedCards);
      if (cards.length > 0) built.push({ key: project.projectKey, label: labelForProject(project), cards });
    }
    return { archivedCount: archivedTotal, sections: built, hasAnySyncRepo: syncRepoFound };
  }, [aggregated, labelForProject, showArchived]);

  const selected = sections.some(({ key }) => key === selectedProjectKey) ? selectedProjectKey : null;
  const shownSections = selected ? sections.filter(({ key }) => key === selected) : sections;
  const total = sections.reduce((sum, { cards }) => sum + cards.length, 0);

  const handleManualRefreshRemote = useCallback(async () => {
    if (refreshingRemote) return;
    setRefreshingRemote(true);
    try {
      const res = await runManualRemoteRefresh({
        hosts: hostsRef.current,
        preferredHostId: hostIdRef.current,
      });
      if (res.errors.length > 0) {
        toast.error(t("error", { error: `${res.errors[0]!.repositoryId}: ${res.errors[0]!.error}` }));
      } else if (res.refreshedRepos.length > 0) {
        toast.show(t("homeRefreshedToast", { count: res.refreshedRepos.length }), { variant: "success" });
      } else {
        toast.show(t("homeRefreshedUpToDate"));
      }
    } catch (failure) {
      toast.error(t("error", { error: describe(failure) }));
    } finally {
      setRefreshingRemote(false);
    }
  }, [refreshingRemote, t, toast]);

  /** On iOS the list closes up by itself once this is called; browsers have their own way in `Grid`. */
  const animateNextLayout = useCallback(() => {
    if (Platform.OS !== "ios" || reducedMotion) return;
    LayoutAnimation.configureNext(LayoutAnimation.create(240, "easeInEaseOut", "opacity"));
  }, [reducedMotion]);

  const setArchived = useCallback(
    (card: AggregatedHomeDesign) => {
      const { identityKey } = card;
      const move = () => {
        animateNextLayout();
        archiveHomeDesign(card, !card.archived);
        setLeaving((known) => new Set([...known].filter((key) => key !== identityKey)));
      };
      if (!isWeb || reducedMotion) {
        move();
        return;
      }
      setLeaving((known) => new Set(known).add(identityKey));
      setTimeout(move, LEAVING_MS);
    },
    [animateNextLayout, reducedMotion],
  );

  const togglePin = useCallback(
    (card: AggregatedHomeDesign) => {
      animateNextLayout();
      mutateHomeDesignStateCrossHost({
        card,
        patch: { pinned: !card.pinned },
        hosts: hostsRef.current,
        preferredHostId: hostIdRef.current,
      }).catch((failure: unknown) => toast.error(t("error", { error: describe(failure) })));
    },
    [animateNextLayout, t, toast],
  );

  const openCard = useCallback(
    async (card: AggregatedHomeDesign) => {
      if (opening) return;
      if (card.ownerServerId !== host.id && !navigation) {
        toast.error(t("homeNavigationUnavailable"));
        return;
      }
      if (card.unavailable) {
        toast.show(t(card.clips ? "homeClipsAway" : "homeHostUnavailable", { host: card.ownerHostLabel }));
        return;
      }
      setOpening({
        identityKey: card.identityKey,
        label: t(card.source === "remote" ? "homeOpeningFresh" : "homeOpening"),
      });
      try {
        const result = await openDesignOnHost(card.ownerServerId, {
          navigation,
          source: card.source,
          repositoryId: card.repositoryId,
          designId: card.primaryOpenDesignId,
          remoteCommit: card.remoteCommit,
          remoteContentDigest: card.remoteContentDigest ?? null,
          workspaceId: card.workspaceId,
          storageKey: card.storageKey,
          slug: card.slug,
          compact,
        });
        if (result.cancelled) {
          setOpening(null);
          return;
        }
        setTimeout(() => {
          setOpening(null);
          if (card.source === "remote") {
            void refreshAllOnlineHosts({
              hosts: hostsRef.current,
              preferredHostId: hostIdRef.current,
              onlyServerIds: [card.ownerServerId],
            });
          }
        }, REVEAL_MS);
      } catch (failure) {
        toast.error(t("homeOpenFailed", { title: card.title, error: describe(failure) }));
        setOpening(null);
      }
    },
    [compact, host.id, navigation, opening, t, toast],
  );

  const styles = useMemo(() => makeStyles(colors, compact), [colors, compact]);

  const describeCard = useCallback(
    (card: AggregatedHomeDesign): CardText => {
      const { clips = 0 } = card;
      const counts = [
        clips > 0 ? t("clipCount", { count: clips }) : "",
        card.artboards > clips ? t("artboards", { count: card.artboards - clips }) : "",
      ];
      const meta = card.error
        ? [card.error]
        : card.unavailable
          ? [t("homeCardAway", { host: card.ownerHostLabel }), ...counts]
          : [
              relativeTime(card.updatedAt, snapshotNow, locale, t as unknown as Translate),
              ...counts,
              card.newerOnHostLabel ? t("homeCardNewerElsewhere", { host: card.newerOnHostLabel }) : "",
            ];
      const isStale = card.livingStatus === "stale" || card.livingStatus === "failed";
      return {
        meta: meta.filter(Boolean).join(" · "),
        living: card.livingCandidateReady
          ? { text: t("homeLivingReadyShort"), tone: "ready" }
          : isStale
            ? { text: livingStaleMeta(card, t as unknown as Translate), tone: "stale" }
            : card.hasLiving
              ? { text: "Live", tone: "calm" }
              : null,
        unseen: !card.archived && !card.unavailable && isUnseen(card) ? t("homeUnseen") : null,
        madeWith: card.madeWith ? t("homeMadeWith", { engine: card.madeWith[0]!.toUpperCase() + card.madeWith.slice(1) }) : null,
        pin: t(card.pinned ? "homeUnpin" : "homePin"),
        archive: t(card.archived ? "homeUnarchive" : "homeArchive"),
        comments: card.openComments > 0 ? t("openComments", { count: card.openComments }) : null,
      };
    },
    [locale, snapshotNow, t],
  );

  const hasArchived = archivedCount > 0 || showArchived;
  const tools =
    hasAnySyncRepo || hasArchived ? (
      <View style={styles.tools}>
        {hasAnySyncRepo ? (
          <HeaderButton
            icon="RefreshCw"
            label={t("homeRefreshRemote")}
            busy={refreshingRemote}
            colors={colors}
            compact={compact}
            onPress={() => void handleManualRefreshRemote()}
          />
        ) : null}
        {hasArchived ? (
          <HeaderButton
            testID="home-archived"
            icon="Archive"
            label={t("homeArchivedToggle")}
            text={archivedCount > 0 ? String(archivedCount) : undefined}
            on={showArchived}
            colors={colors}
            compact={compact}
            onPress={() => {
              setShowArchived(!showArchived);
              setSelectedProjectKey(null);
            }}
          />
        ) : null}
      </View>
    ) : null;
  const filters = [
    { key: null, label: t("allProjects"), count: total },
    ...sections.map(({ key, label, cards }) => ({ key, label, count: cards.length })),
  ];

  return (
    <View style={styles.screen}>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={styles.listPane}
        scrollEventThrottle={100}
        onScroll={movement.notify}
        onLayout={movement.notify}
        onContentSizeChange={movement.notify}
      >
        <View style={styles.inner}>
          {sections.length !== 1 && (sections.length > 1 || tools) ? (
            <View style={styles.header}>
              <View style={{ flex: 1, minWidth: 0 }}>
                {sections.length > 1 ? (
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filters}>
                    {filters.map(({ key, label, count }) => {
                      const on = selected === key;
                      return (
                        <Pressable
                          key={key ?? "all"}
                          accessibilityRole="button"
                          accessibilityState={{ selected: on }}
                          onPress={() => setSelectedProjectKey(key)}
                          style={(state) => [
                            styles.filter,
                            on && styles.filterOn,
                            !on && (state as PressState).hovered && styles.hover,
                          ]}
                        >
                          <Text style={[styles.filterText, on && styles.filterTextOn]} numberOfLines={1}>
                            {label} · {count}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </ScrollView>
                ) : null}
              </View>
              {tools}
            </View>
          ) : null}

          {storeView.error ? <Text style={styles.error}>{t("error", { error: storeView.error })}</Text> : null}

          {storeView.isLoading ? (
            <View style={styles.emptyBox}>
              <ActivityIndicator size="small" color={colors.foregroundMuted} />
            </View>
          ) : null}

          {aggregated && !storeView.error && sections.length === 0 ? (
            <View style={styles.emptyBox}>
              <View style={styles.emptyIcon}>
                {showArchived ? (
                  <Icon name="Archive" size={24} color={colors.foregroundMuted} />
                ) : (
                  <Icon icon={{ svg: PLUGIN_ICON_SVG }} size={24} color={colors.accent} />
                )}
              </View>
              <Text style={styles.emptyHeading}>{showArchived ? t("homeArchivedEmptyTitle") : t("emptyTitle")}</Text>
              {showArchived ? null : <Text style={styles.emptyBody}>{t("emptyGuide")}</Text>}
            </View>
          ) : null}

          {shownSections.map(({ key, label, cards }) => (
            <View key={key} style={styles.projectSection}>
              <View style={styles.projectHeader}>
                <Text accessibilityRole="header" style={styles.projectHeading} numberOfLines={1}>
                  {showArchived && sections.length === 1 ? `${t("homeArchivedToggle")} · ${label}` : label}
                </Text>
                <Text style={styles.projectCount}>{cards.length}</Text>
                {sections.length === 1 ? <View style={styles.toolsInHeading}>{tools}</View> : null}
              </View>
              <Grid
                cards={cards}
                project={label}
                view={`${showArchived}|${selected}`}
                movement={movement}
                bridgeRevision={bridgeRevision}
                reducedMotion={reducedMotion}
                colors={colors}
                styles={styles}
                compact={compact}
                opening={opening}
                leaving={leaving}
                describeCard={describeCard}
                onOpen={openCard}
                onPin={togglePin}
                onArchive={setArchived}
              />
            </View>
          ))}

          {/* Last, because it is known only seconds after the cards are shown and must not move them. */}
          {(["offline", "failed"] as const).map((reason) => {
            const labels = unavailableHosts.filter((other) => other.reason === reason).map((other) => other.hostLabel);
            if (labels.length === 0) return null;
            const names = labels.map((label) => label ?? t("homeUnknownHost")).join(", ");
            return (
              <View key={reason} style={styles.unavailableRow}>
                <Icon name="CloudOff" size={14} color={colors.foregroundMuted} />
                <Text style={styles.unavailableText}>
                  {t(reason === "offline" ? "homeHostsUnavailable" : "homeHostsSilent", { hosts: names })}
                </Text>
              </View>
            );
          })}
        </View>
      </ScrollView>
      <ArchiveToast compact={compact} reducedMotion={reducedMotion} onAct={animateNextLayout} />
    </View>
  );
}

function HeaderButton({
  icon,
  label,
  text,
  on = false,
  busy = false,
  colors,
  compact,
  onPress,
  testID,
}: {
  icon: string;
  label: string;
  text?: string;
  on?: boolean;
  busy?: boolean;
  colors: Colors;
  compact: boolean;
  onPress: () => void;
  testID?: string;
}) {
  const color = on ? colors.surface0 : colors.foreground;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={text ? `${label} ${text}` : label}
      accessibilityState={{ selected: on, busy }}
      disabled={busy}
      onPress={onPress}
      style={(state) => ({
        height: compact ? 44 : 34,
        minWidth: compact ? 44 : 34,
        paddingHorizontal: 9,
        borderRadius: 9,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 7,
        backgroundColor: on ? colors.foreground : state.pressed || (state as PressState).hovered ? colors.surface2 : "transparent",
      })}
    >
      {busy ? <ActivityIndicator size="small" color={color} /> : <Icon name={icon} size={17} color={color} />}
      {text ? <Text style={{ color, fontSize: 14 }}>{text}</Text> : null}
    </Pressable>
  );
}

interface CardText {
  meta: string;
  living: { text: string; tone: "ready" | "stale" | "calm" } | null;
  unseen: string | null;
  madeWith: string | null;
  pin: string;
  archive: string;
  comments: string | null;
}

function Grid({
  cards,
  project,
  view,
  movement,
  bridgeRevision,
  reducedMotion,
  colors,
  styles,
  compact,
  opening,
  leaving,
  describeCard,
  onOpen,
  onPin,
  onArchive,
}: {
  cards: AggregatedHomeDesign[];
  project: string;
  /** Which part of the list is shown. Cards only move while it stays the same. */
  view: string;
  movement: ScreenMovement;
  bridgeRevision: number;
  reducedMotion: boolean;
  colors: Colors;
  styles: Styles;
  compact: boolean;
  opening: OpeningCard | null;
  leaving: ReadonlySet<string>;
  describeCard: (card: AggregatedHomeDesign) => CardText;
  onOpen: (card: AggregatedHomeDesign) => void;
  onPin: (card: AggregatedHomeDesign) => void;
  onArchive: (card: AggregatedHomeDesign) => void;
}) {
  const [width, setWidth] = useState(0);
  const columns = compact && width < 520 ? 1 : Math.max(1, Math.floor((width + COLUMN_GAP) / (CARD_MIN + COLUMN_GAP)));
  const cardWidth = width > 0 ? Math.floor((width - COLUMN_GAP * (columns - 1)) / columns) : 0;

  const grid = useRef<View>(null);
  const motion = useRef<CardMotion | null>(null);
  const settledAs = useRef("");
  const order = cards.map(({ identityKey }) => identityKey).join("\n");
  useLayoutEffect(() => {
    if (!isWeb || cardWidth === 0) return;
    motion.current ??= trackCards(grid.current as unknown as HTMLElement);
    const now = `${view}|${cardWidth}`;
    motion.current.settle({ animate: !reducedMotion && settledAs.current === now });
    settledAs.current = now;
  }, [cardWidth, order, reducedMotion, view]);

  return (
    <View
      ref={grid}
      style={styles.grid}
      onLayout={({ nativeEvent }) => {
        const next = Math.round(nativeEvent.layout.width);
        if (next > 0) setWidth(next);
      }}
    >
      {cardWidth > 0
        ? cards.map((card) => (
            <DesignCard
              key={card.identityKey}
              card={card}
              title={titleInProject(card.title, project)}
              text={describeCard(card)}
              movement={movement}
              bridgeRevision={bridgeRevision}
              width={cardWidth}
              compact={compact}
              colors={colors}
              styles={styles}
              openingLabel={opening?.identityKey === card.identityKey ? opening.label : null}
              isLeaving={leaving.has(card.identityKey)}
              onOpen={onOpen}
              onPin={onPin}
              onArchive={onArchive}
            />
          ))
        : null}
    </View>
  );
}

const DesignCard = memo(function DesignCard({
  card,
  title,
  text,
  movement,
  bridgeRevision,
  width,
  compact,
  colors,
  styles,
  openingLabel,
  isLeaving,
  onOpen,
  onPin,
  onArchive,
}: {
  card: AggregatedHomeDesign;
  title: string;
  text: CardText;
  movement: ScreenMovement;
  bridgeRevision: number;
  width: number;
  compact: boolean;
  colors: Colors;
  styles: Styles;
  openingLabel: string | null;
  isLeaving: boolean;
  onOpen: (card: AggregatedHomeDesign) => void;
  onPin: (card: AggregatedHomeDesign) => void;
  onArchive: (card: AggregatedHomeDesign) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);

  const cardRef = useRef<View>(null);
  const near = useNearScreen(cardRef, movement);
  const [wasNear, setWasNear] = useState(false);
  if (near && !wasNear) setWasNear(true);

  // Asking before the computer has connected would leave the card without a cover.
  void bridgeRevision;
  const cover = useDesignCover({
    identityKey: card.identityKey,
    coverToken: card.contentDigest ?? card.coverVersion ?? String(card.updatedAt),
    sources: card.coverSources,
    staticOnly: card.source === "remote" || Boolean(card.unopened),
    enabled:
      wasNear && card.error === null && card.coverSources.some(({ serverId }) => hasRegisteredDesignHost(serverId)),
  });

  const thumbHeight = Math.round(width * THUMB_RATIO);
  const actionsBelow = compact || !isWeb || !hasHover();
  const showsActions = hovered || focused;
  const { living } = text;
  const livingColor = { ready: colors.accent, stale: colors.statusWarning, calm: colors.foregroundMuted }[living?.tone ?? "calm"];

  const action = (label: string, icon: string, on: boolean, onPress: () => void, testID: string) => (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: on }}
      onPress={onPress}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={(state) => [
        actionsBelow ? styles.actionBelow : styles.actionOnCover,
        actionsBelow && state.pressed && styles.hover,
        !actionsBelow && (state as PressState).hovered && { transform: [{ scale: 1.06 }] },
      ]}
    >
      <Icon name={icon} size={actionsBelow ? 19 : 17} color={on ? colors.accent : actionsBelow ? colors.foregroundMuted : colors.foreground} />
    </Pressable>
  );
  const actions = (
    <>
      {action(text.pin, "Pin", card.pinned, () => onPin(card), "home-card-pin")}
      {action(text.archive, card.archived ? "ArchiveRestore" : "Archive", false, () => onArchive(card), "home-card-archive")}
    </>
  );

  return (
    <View
      ref={cardRef}
      collapsable={false}
      testID="home-card"
      {...({ dataSet: { card: card.identityKey } } as object)}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      pointerEvents={isLeaving ? "none" : "auto"}
      style={[
        { width },
        isWeb && (styles.moves as object),
        isLeaving && { opacity: 0, transform: [{ scale: 0.9 }, { translateY: -10 }] },
      ]}
    >
      <View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={[title, text.unseen, text.madeWith, text.meta].filter(Boolean).join(", ")}
          onPress={() => onOpen(card)}
          style={[styles.thumb, card.unavailable ? styles.away : null]}
        >
          <Thumbnail
            cover={cover}
            live={near}
            width={width}
            height={thumbHeight}
            background={colors.surface2}
            muted={colors.foregroundMuted}
          />
          <View pointerEvents="none" style={styles.thumbLine} />
          {openingLabel ? (
            <View testID="home-card-opening" style={styles.openingVeil}>
              <View style={styles.openingVeilTint} />
              <ActivityIndicator size="small" color={colors.foreground} />
            </View>
          ) : null}
          {text.comments ? (
            <View accessible accessibilityLabel={text.comments} style={styles.commentBadge}>
              <Icon name="MessageSquare" size={12} color={colors.accentForeground} />
              <Text style={styles.commentBadgeText}>{card.openComments}</Text>
            </View>
          ) : null}
          {card.clipSeconds ? (
            <View style={styles.lengthBadge}>
              <Icon name="Play" size={10} color="#fff" />
              <Text style={styles.lengthBadgeText}>{formatClock(card.clipSeconds)}</Text>
            </View>
          ) : null}
        </Pressable>
        {actionsBelow ? null : (
          <View style={[styles.actionsOnCover, isWeb && (styles.appears as object), showsActions ? styles.shown : styles.hidden]}>{actions}</View>
        )}
      </View>

      <View style={styles.cardFooter}>
        <Pressable accessible={false} tabIndex={-1} onPress={() => onOpen(card)} style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.cardTitle} numberOfLines={2}>
            {text.unseen ? <Text style={styles.unseen}>{"●  "}</Text> : null}
            {title}
          </Text>
          <View style={styles.metaRow}>
            {card.madeWith && isRenderableComponent(ProviderIcon) ? (
              <View testID="home-card-engine">
                <ProviderIcon provider={card.madeWith} hostId={card.ownerServerId} size={compact ? 15 : 14} color={colors.foregroundMuted} />
              </View>
            ) : null}
            {card.pinned && !actionsBelow ? <Icon name="Pin" size={12} color={colors.accent} /> : null}
            <Text accessibilityLiveRegion={openingLabel ? "polite" : "none"} style={styles.cardMeta} numberOfLines={1}>
              {openingLabel ?? text.meta}
            </Text>
            {living && !openingLabel && !card.unavailable ? (
              <View style={styles.living}>
                <Icon name="Radio" size={12} color={livingColor} />
                <Text style={{ color: livingColor, fontSize: 12.5 }}>{living.text}</Text>
              </View>
            ) : null}
          </View>
        </Pressable>
        {actionsBelow ? <View style={styles.actionsBelow}>{actions}</View> : null}
      </View>
    </View>
  );
});

/** Says what was just archived and takes it back, also after the user came here from a canvas. */
function ArchiveToast({ compact, reducedMotion, onAct }: { compact: boolean; reducedMotion: boolean; onAct: () => void }) {
  const { t } = useTranslation(messages);
  const notice = useSyncExternalStore(subscribeCrossHostHomeStore, getArchiveNotice, getArchiveNotice);
  const shown = useRef(new Animated.Value(0)).current;
  const isShown = notice !== null;
  useEffect(() => {
    if (!isShown) {
      shown.setValue(0);
      return;
    }
    Animated.timing(shown, { toValue: 1, duration: reducedMotion ? 0 : 240, useNativeDriver: !isWeb }).start();
  }, [isShown, reducedMotion, shown]);
  if (!notice) return null;
  const { title, archived, failure } = notice;
  const words = failure
    ? t(archived ? "homeArchiveFailed" : "homeUnarchiveFailed", { title, reason: failure })
    : t(archived ? "homeArchivedToast" : "homeUnarchivedToast", { title });
  return (
    <View pointerEvents="box-none" style={{ position: "absolute", left: 16, right: 16, bottom: compact ? 20 : 26, alignItems: "center" }}>
      <Animated.View
        testID="home-archive-toast"
        accessibilityLiveRegion="polite"
        style={{
          maxWidth: "100%",
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingVertical: 5,
          paddingLeft: 16,
          paddingRight: 6,
          borderRadius: 13,
          backgroundColor: "#1d1e1d",
          shadowColor: "#000",
          shadowOpacity: 0.24,
          shadowRadius: 15,
          shadowOffset: { width: 0, height: 8 },
          elevation: 8,
          opacity: shown,
          transform: [{ translateY: shown.interpolate({ inputRange: [0, 1], outputRange: [20, 0] }) }],
        }}
      >
        <Text numberOfLines={failure ? 2 : 1} style={{ color: "#fff", fontSize: 14, flexShrink: 1 }}>
          {words}
        </Text>
        <Pressable
          testID="home-archive-undo"
          accessibilityRole="button"
          onPress={() => {
            onAct();
            notice.act();
          }}
          style={(state) => ({
            minHeight: compact ? 44 : 36,
            paddingHorizontal: 13,
            borderRadius: 9,
            justifyContent: "center",
            backgroundColor: state.pressed || (state as PressState).hovered ? "#333" : "transparent",
          })}
        >
          <Text style={{ color: "#9fe0b6", fontSize: 14, fontWeight: "600" }}>{t(failure ? "clipRetry" : "undo")}</Text>
        </Pressable>
      </Animated.View>
    </View>
  );
}

type Styles = ReturnType<typeof makeStyles>;

function makeStyles(colors: Colors, compact: boolean) {
  const fill = { position: "absolute" as const, top: 0, right: 0, bottom: 0, left: 0 };
  return {
    screen: { flex: 1, backgroundColor: colors.surface0 },
    listPane: { padding: compact ? 16 : 28, paddingTop: compact ? 6 : 14, paddingBottom: compact ? 100 : 90 },
    inner: { width: "100%" as const, maxWidth: 1480, alignSelf: "center" as const, gap: compact ? 22 : 26 },
    header: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 },
    filters: { flexDirection: "row" as const, gap: 8, paddingRight: 12 },
    filter: {
      paddingHorizontal: 13,
      minHeight: compact ? 38 : 32,
      justifyContent: "center" as const,
      borderRadius: 19,
      borderWidth: 1,
      borderColor: colors.border,
      maxWidth: 260,
    },
    filterOn: { backgroundColor: colors.foreground, borderColor: colors.foreground },
    filterText: { color: colors.foreground, fontSize: 13, fontWeight: "500" as const },
    filterTextOn: { color: colors.surface0, fontWeight: "600" as const },
    unavailableRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
    unavailableText: { color: colors.foregroundMuted, fontSize: 12.5, flex: 1, lineHeight: 18 },
    projectSection: { gap: 12, marginBottom: 14 },
    tools: { flexDirection: "row" as const, gap: 4 },
    toolsInHeading: { flex: 1, alignItems: "flex-end" as const },
    projectHeader: { minHeight: compact ? 44 : 34, flexDirection: "row" as const, alignItems: "center" as const, gap: 9 },
    projectHeading: { color: colors.foreground, fontSize: 17, fontWeight: "700" as const, flexShrink: 1 },
    projectCount: { color: colors.foregroundMuted, fontSize: 13 },
    hover: { backgroundColor: colors.surface2 },
    error: { color: colors.statusDanger, fontSize: 13 },
    emptyBox: { marginTop: compact ? 64 : 100, alignItems: "center" as const, paddingHorizontal: 24, gap: 10 },
    emptyIcon: {
      width: 56,
      height: 56,
      borderRadius: 16,
      backgroundColor: colors.surface1,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      marginBottom: 4,
    },
    emptyHeading: { color: colors.foreground, fontSize: 16, fontWeight: "600" as const, textAlign: "center" as const },
    emptyBody: { color: colors.foregroundMuted, fontSize: 13, lineHeight: 20, textAlign: "center" as const, maxWidth: 360 },
    grid: { flexDirection: "row" as const, flexWrap: "wrap" as const, columnGap: COLUMN_GAP, rowGap: compact ? 24 : 28 },
    moves: { transitionProperty: "opacity, transform", transitionDuration: `${LEAVING_MS}ms`, transitionTimingFunction: "ease-out" },
    thumb: { borderRadius: 13, overflow: "hidden" as const, backgroundColor: colors.surface2 },
    away: { opacity: 0.5, ...(isWeb ? ({ filter: "grayscale(.7)" } as object) : {}) },
    thumbLine: { ...fill, borderRadius: 13, borderWidth: 1, borderColor: "rgba(128,128,128,0.22)" },
    openingVeil: { ...fill, alignItems: "center" as const, justifyContent: "center" as const },
    openingVeilTint: { ...fill, backgroundColor: colors.surface0, opacity: 0.7 },
    commentBadge: {
      position: "absolute" as const,
      left: 9,
      bottom: 9,
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 4,
      paddingHorizontal: 7,
      paddingVertical: 2,
      borderRadius: 7,
      backgroundColor: colors.accent,
    },
    commentBadgeText: { color: colors.accentForeground, fontSize: 12, fontVariant: ["tabular-nums" as const] },
    lengthBadge: {
      position: "absolute" as const,
      right: 9,
      bottom: 9,
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 4,
      paddingHorizontal: 7,
      paddingVertical: 2,
      borderRadius: 7,
      backgroundColor: "rgba(10,12,14,0.62)",
    },
    lengthBadgeText: { color: "#fff", fontSize: 12, fontVariant: ["tabular-nums" as const] },
    actionsOnCover: { position: "absolute" as const, right: 9, top: 9, flexDirection: "row" as const, gap: 6 },
    appears: { transitionProperty: "opacity, transform", transitionDuration: "160ms" },
    shown: { opacity: 1 },
    hidden: { opacity: 0, transform: [{ translateY: -3 }] },
    actionOnCover: {
      width: 34,
      height: 34,
      borderRadius: 10,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      backgroundColor: colors.surface0,
      shadowColor: "#000",
      shadowOpacity: 0.24,
      shadowRadius: 3,
      shadowOffset: { width: 0, height: 1 },
    },
    actionsBelow: { flexDirection: "row" as const, marginTop: -8, marginRight: -10 },
    actionBelow: { width: 44, height: 44, borderRadius: 12, alignItems: "center" as const, justifyContent: "center" as const },
    cardFooter: { flexDirection: "row" as const, alignItems: "flex-start" as const, gap: 6, paddingTop: 10 },
    cardTitle: {
      color: colors.foreground,
      fontSize: compact ? 16 : 14.5,
      lineHeight: compact ? 22 : 20,
      fontWeight: "600" as const,
    },
    unseen: { color: colors.accent, fontSize: 11 },
    metaRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6, marginTop: 3 },
    cardMeta: { color: colors.foregroundMuted, fontSize: compact ? 13 : 12.5, lineHeight: 18, flexShrink: 1 },
    living: { flexDirection: "row" as const, alignItems: "center" as const, gap: 4, flexShrink: 0 },
  };
}
